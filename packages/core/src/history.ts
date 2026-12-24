import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { defineDocFamily } from "@earendil-works/pi-durable";
import { Audit, Requests, Reviews, type AuditEntry, type MainUsage, type Review } from "./broker.ts";
import { pruneProcessedEvents } from "./events.ts";
import { LeaseHistory, Leases, type LeaseRecord } from "./leases.ts";
import { context, conversationDoc, type Conversation, type ConversationId, type TaskId, type Tx } from "./runtime.ts";
import { Ledger, TaskIdentity, Tasks, type LedgerEntry, type TaskRecord } from "./state.ts";
import { SessionManagement } from "./session-management.ts";
import { nativeSessionForTask, nativeSessionKey, taskReplyPrefix } from "./task-messages.ts";
import { historyDays, maintainUsage } from "./usage.ts";
import { Wakes, type Wake } from "./wake.ts";

const day = 86_400_000;
const Months = conversationDoc<{ months: string[] }>("history-months", () => ({ months: [] }));
const Month = defineDocFamily<{ gzip?: string }, null>({ kind: "alter.history-month", version: 1,
  scope: "conversation", family: true, initial: () => ({}), history: "latest", fork: "initial", checkpointWhen: () => false });
const TaskMonths = defineDocFamily<{ byId: Record<string, string> }, null>({ kind: "alter.history-task-months", version: 1,
  scope: "conversation", family: true, initial: () => ({ byId: {} }), history: "latest", fork: "initial", checkpointWhen: () => false });
const shard = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 2);
type Archive = {
  tasks: Record<string, TaskRecord>;
  ledger: [number, LedgerEntry][];
  audit: [number, AuditEntry][];
  mainUsage: Record<string, MainUsage>;
  reviews: Record<string, Review>;
  wakes?: Record<string, Wake>;
  silent?: Record<string, true>;
  leases?: Record<string, LeaseRecord>;
};
const empty = (): Archive => ({ tasks: {}, ledger: [], audit: [], mainUsage: {}, reviews: {} });
const decode = (gzip?: string): Archive => gzip ? JSON.parse(gunzipSync(Buffer.from(gzip, "base64")).toString("utf8")) : empty();
const monthAt = (at: number) => new Date(at).toISOString().slice(0, 7);
const ordered = <T>(entries: [number, T][]) => entries.sort(([a], [b]) => a - b).map(([, row]) => row);

export async function archiveHistory(main: Pick<Conversation, "id" | "commit">, now: number) {
  await main.commit(async tx => {
    const cutoff = now - historyDays * day;
    await pruneProcessedEvents(tx, main, cutoff);
    const id = main.id;
    const index = await tx.doc(Months, id);
    const tasks = (await tx.doc(Tasks, id)).byId;
    const pending = (await tx.doc(Requests, id)).pending;
    const pendingTasks = new Set(Object.values(pending).map(row => row.taskId));
    const ledger = await tx.doc(Ledger, id);
    const audit = await tx.doc(Audit, id);
    const reviews = (await tx.doc(Reviews, id)).byId;
    const { overrides } = await tx.doc(SessionManagement, id);
    const wakes = await tx.doc(Wakes, id);
    const leases = await tx.doc(LeaseHistory, id);
    const activeLeases = new Set([...Object.values((await tx.doc(Leases, id)).records ?? {}), ...Object.values(leases.inFlight),
      ...Object.values(pending).flatMap(row => row.leaseId ? [row.leaseId] : [])]);
    const changed = new Map<string, Archive>();
    async function bucket(at: number) {
      const month = monthAt(at);
      let value = changed.get(month);
      if (!value) {
        value = decode((await tx.doc(Month, id, month, null)).gzip);
        changed.set(month, value);
      }
      return value;
    }
    const archivedTasks = new Set<string>();
    for (const [key, task] of Object.entries(tasks)) {
      const at = task.endedAt ?? task.createdAt;
      if (task.status === "running" || task.status === "queued" || at >= cutoff || pendingTasks.has(key)) continue;
      const worker = await tx.task(task.worker);
      if (worker && worker.state.status !== "terminal") continue;
      if (task.heartbeatReview !== undefined && (await tx.task(task.heartbeatReview))?.state.status !== "terminal") continue;
      if (task.status === "cancelled" && worker && (worker.endedAt ?? now) >= cutoff) continue;
      const identity = await tx.doc(TaskIdentity, task.conversationId);
      if (identity.taskId === key) {
        const last = await tx.latestEntryId(task.conversationId);
        if (last !== undefined) task.lastEntry = last;
      }
      (await bucket(at)).tasks[key] = task;
      (await tx.doc(TaskMonths, id, shard(key), null)).byId[key] = monthAt(at);
      const native = nativeSessionForTask(task);
      if (native && !key.startsWith(taskReplyPrefix)) overrides[nativeSessionKey(native)] ??= true;
      archivedTasks.add(key);
    }
    // Preserve stable external offsets and the report cursor. Cancellation cleanup
    // and the heartbeat reviewer still need the original result in the hot ledger.
    let prefix = 0;
    for (const row of ledger.entries) {
      const task = tasks[row.taskId];
      if (row.at >= cutoff || (task && !archivedTasks.has(row.taskId) &&
          (task.status === "cancelled" || task.heartbeatReview !== undefined))) break;
      (await bucket(row.at)).ledger.push([(ledger.archived ?? 0) + prefix++, row]);
    }
    if (prefix) { ledger.entries.splice(0, prefix); ledger.archived = (ledger.archived ?? 0) + prefix; }
    for (const key of archivedTasks) delete tasks[key];

    prefix = 0;
    for (const row of audit.entries) {
      if (row.at >= cutoff) break;
      (await bucket(row.at)).audit.push([(audit.archived ?? 0) + prefix++, row]);
    }
    if (prefix) { audit.entries.splice(0, prefix); audit.archived = (audit.archived ?? 0) + prefix; }
    for (const [key, row] of Object.entries(audit.mainUsage ?? {})) {
      if (row.at >= cutoff) continue;
      (await bucket(row.at)).mainUsage[key] = row;
      delete audit.mainUsage![key];
    }
    for (const [key, row] of Object.entries(reviews)) {
      const at = Math.max(row.userAt ?? 0, row.judgedAt ?? 0, row.judgeAllowedAt ?? 0, row.timeoutAt ?? 0, row.expiredAt ?? 0);
      if (at >= cutoff || Object.hasOwn(pending, key)) continue;
      const worker = /^permission-(\d+)$/.exec(key);
      const task = worker ? await tx.task(Number(worker[1]) as TaskId) : undefined;
      if (task && task.state.status !== "terminal") continue;
      (await bucket(at)).reviews[key] = row;
      delete reviews[key];
    }
    for (const key of Object.keys(audit.last)) {
      const worker = /^permission-(\d+)(?:-usage)?$/.exec(key);
      if (!worker || Object.hasOwn(pending, key)) continue;
      const task = await tx.task(Number(worker[1]) as TaskId);
      if (task?.state.status === "terminal" && (task.endedAt ?? now) < cutoff) delete audit.last[key];
    }
    for (const key of Object.keys(audit.refused ?? {})) {
      if (archivedTasks.has(key.split(" ", 1)[0]!)) delete audit.refused![key];
    }
    const activeWakes = new Set([wakes.current?.wakeId, ...Object.values(tasks).flatMap(task =>
      task.status === "running" || task.status === "queued" ? [task.wakeId] : [])]);
    for (const [key, row] of Object.entries(wakes.byId)) {
      if (row.wakeAt >= cutoff || activeWakes.has(key)) continue;
      const archive = await bucket(row.wakeAt);
      (archive.wakes ??= {})[key] = row;
      delete wakes.byId[key];
      if (wakes.silent?.[key]) {
        (archive.silent ??= {})[key] = true;
        delete wakes.silent[key];
      }
    }
    for (const [key, row] of Object.entries(leases.byId)) {
      if (row.at >= cutoff || activeLeases.has(key)) continue;
      const archive = await bucket(row.at);
      (archive.leases ??= {})[key] = row;
      delete leases.byId[key];
    }
    for (const [month, value] of changed) {
      (await tx.doc(Month, id, month, null)).gzip = gzipSync(JSON.stringify(value)).toString("base64");
      if (!index.months.includes(month)) index.months.push(month);
    }
    if (changed.size) index.months.sort();
  }, context);
}

export async function readActivityHistory(tx: Tx, id: ConversationId) {
  const wakes: Record<string, Wake> = {};
  const leases: Record<string, LeaseRecord> = {};
  const silent: Record<string, true> = {};
  for await (const month of archiveMonths(tx, id)) {
    Object.assign(wakes, month.wakes);
    Object.assign(leases, month.leases);
    Object.assign(silent, month.silent);
  }
  const current = await tx.doc(Wakes, id);
  Object.assign(wakes, JSON.parse(JSON.stringify(current.byId)));
  Object.assign(silent, current.silent);
  Object.assign(leases, JSON.parse(JSON.stringify((await tx.doc(LeaseHistory, id)).byId)));
  return { wakes, leases, silent };
}

async function* archiveMonths(tx: Tx, id: ConversationId) {
  const { months } = await tx.doc(Months, id);
  for (const month of months) yield decode((await tx.doc(Month, id, month, null)).gzip);
}

export async function findTask(tx: Tx, id: ConversationId, key: string) {
  const { byId } = await tx.doc(Tasks, id);
  if (Object.hasOwn(byId, key)) return byId[key];
  const { byId: index } = await tx.doc(TaskMonths, id, shard(key), null);
  if (Object.hasOwn(index, key)) return decode((await tx.doc(Month, id, index[key]!, null)).gzip).tasks[key];
}

export async function readTaskHistory(tx: Tx, id: ConversationId) {
  const tasks: Record<string, TaskRecord> = {};
  for await (const month of archiveMonths(tx, id)) Object.assign(tasks, month.tasks);
  return Object.assign(tasks, JSON.parse(JSON.stringify((await tx.doc(Tasks, id)).byId)) as Record<string, TaskRecord>);
}

export async function readLedger(tx: Tx, id: ConversationId, from = 0) {
  const ledger = await tx.doc(Ledger, id);
  const offset = ledger.archived ?? 0;
  const entries: [number, LedgerEntry][] = [];
  if (from < offset) for await (const month of archiveMonths(tx, id)) entries.push(...month.ledger.filter(([seq]) => seq >= from));
  const recent: LedgerEntry[] = JSON.parse(JSON.stringify(ledger.entries.slice(Math.max(0, from - offset))));
  return { length: offset + ledger.entries.length, entries: [...ordered(entries), ...recent] };
}

export async function readApprovalHistory(tx: Tx, id: ConversationId) {
  const audit = await tx.doc(Audit, id);
  const entries: [number, AuditEntry][] = [];
  const mainUsage: Record<string, MainUsage> = {};
  const reviews: Record<string, Review> = {};
  for await (const month of archiveMonths(tx, id)) {
    entries.push(...month.audit);
    Object.assign(mainUsage, month.mainUsage);
    Object.assign(reviews, month.reviews);
  }
  const archived = ordered(entries);
  const recent: AuditEntry[] = JSON.parse(JSON.stringify(audit.entries));
  Object.assign(mainUsage, JSON.parse(JSON.stringify(audit.mainUsage ?? {})));
  Object.assign(reviews, JSON.parse(JSON.stringify((await tx.doc(Reviews, id)).byId)));
  return { archived, entries: [...archived, ...recent], mainUsage, reviews };
}

export async function startRetention(main: Conversation, now: () => number, dir?: string) {
  async function run() {
    const at = now();
    await archiveHistory(main, at);
    if (dir) maintainUsage(dir, at);
  }
  await run();
  let running = Promise.resolve();
  const timer = setInterval(() => {
    running = running.then(run).catch(() => console.warn("Alter history maintenance will retry"));
  }, day).unref();
  return async () => { clearInterval(timer); await running; };
}
