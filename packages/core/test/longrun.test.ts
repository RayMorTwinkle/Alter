import "../../task-workspace/test/fixtures/mock-home.ts";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { createMailPlugin } from "../../../plugins/mail/src/index.ts";
import { config, fakeMail } from "../../../plugins/mail/test/fake.ts";
import { Audit, Reviews } from "../src/broker.ts";
import { archiveHistory, findTask, readApprovalHistory, readLedger } from "../src/history.ts";
import { LeaseHistory } from "../src/leases.ts";
import { Events, openAlter } from "../src/main.ts";
import { openMemoryStore } from "../src/memory-store.ts";
import { observeSurface, readSurfaceHistory } from "../src/observe.ts";
import { context, openNodeSqliteStorage, type TaskId } from "../src/runtime.ts";
import { Ledger, Tasks, type TaskRecord } from "../src/state.ts";
import { stats } from "../src/stats.ts";
import { appendUsage, maintainUsage, readUsage, startUsage } from "../src/usage.ts";
import { Wakes } from "../src/wake.ts";
import { fakeGateway, httpError } from "./fixtures/gateway.ts";

const day = 86_400_000;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "alter-longrun-"));
  const db = join(dir, "main.sqlite");
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  async function open(options: NonNullable<Parameters<typeof openAlter>[5]> = {}) {
    const app = await openAlter(await openNodeSqliteStorage(db), createModels(), { provider: "unused", modelId: "unused" },
      undefined, {}, options);
    cleanups.push(app.close);
    return app;
  }
  return { dir, db, open };
}

it("archives terminal tasks, ledger rows and audit with stable history offsets across reopen", async () => {
  const { open, dir } = await setup();
  const day0 = Date.UTC(2026, 3, 1);
  let now = day0;
  const app = await open({ now: () => now });
  const root = app.main.id;
  const base: TaskRecord = { conversationId: root, worker: 9999 as TaskId, brief: "brief", thinking: "off",
    context: "fresh", permission: "auto", createdAt: day0, endedAt: day0, status: "completed" };
  await app.main.commit(async tx => {
    const { byId } = await tx.doc(Tasks, root);
    byId.old = base;
    byId.running = { ...base, status: "running" };
    byId.recent = { ...base, createdAt: day0 + 95 * day, endedAt: day0 + 95 * day };
    const ledger = await tx.doc(Ledger, root);
    ledger.entries.push({ taskId: "running", at: day0, summary: "approval record", refs: [] },
      { taskId: "old", at: day0, summary: "historic result", refs: [] },
      { taskId: "recent", at: day0 + 95 * day, summary: "recent result", refs: [] });
    (await tx.doc(Audit, root)).entries.push({ taskId: "old", at: day0, tool: "send", capability: "mail",
      action: "send", effect: "write", audience: "user", decision: "park" });
    (await tx.doc(Reviews, root)).byId.legacy = { taskId: "old", user: "once", userAt: day0 };
    const wakes = await tx.doc(Wakes, root);
    wakes.byId["wake-old"] = { wakeId: "wake-old", wakeAt: day0, wakeSource: "schedule" };
    wakes.silent = { "wake-old": true };
    (await tx.doc(LeaseHistory, root)).byId["lease-old"] = { at: day0, capability: "mail", tools: ["mail_search"], reason: "fixture",
      approved: true, useWakeIds: [], calls: 0, succeeded: 0, failed: 0, dispatched: false };
  }, context);
  const oldUsage = { at: new Date(day0).toISOString(), model: "fixture", attempt: 1, latencyMs: 8, outcome: "ok" } as const;
  await writeFile(join(dir, "usage.jsonl"), JSON.stringify(oldUsage) + "\n");
  await appendUsage(dir, { ...oldUsage, at: new Date(day0 + 95 * day).toISOString() });
  await app.close();
  now += 100 * day;
  const reopened = await open({ now: () => now });
  expect(Object.keys((await reopened.harness.snapshot(Tasks, root, context))!.byId)).toEqual(["running", "recent"]);
  expect(await reopened.harness.snapshot(Ledger, root, context)).toMatchObject({ archived: 2, entries: [{ taskId: "recent" }] });
  expect(await reopened.harness.snapshot(Audit, root, context)).toMatchObject({ archived: 1, entries: [] });
  await archiveHistory(reopened.main, now);
  maintainUsage(dir, now, true);
  const [task, ledger, audit] = await reopened.main.commit(async tx => [
    (await findTask(tx, root, "old"))?.brief, await readLedger(tx, root), await readApprovalHistory(tx, root),
  ], context);
  expect(task).toBe("brief");
  expect(ledger).toMatchObject({ length: 3, entries: [{ taskId: "running" }, { taskId: "old" }, { taskId: "recent" }] });
  expect(audit).toMatchObject({ entries: [{ taskId: "old" }], reviews: { legacy: { user: "once" } } });
  const surface = await observeSurface(reopened, () => {}, { timelineHistory: true });
  try {
    expect(surface.fullTimeline()).toContainEqual(expect.objectContaining({ id: "approval-0", taskId: "old" }));
    expect((await readSurfaceHistory(reopened, surface.snapshot())).tasks.map(task => task.taskId)).toContain("old");
  } finally { surface.detach(); }
  expect(await stats("all", "UTC", { app: reopened, dir })).toMatchObject({
    total: { calls: 2 }, silent: 1, leases: { items: [{ id: "lease-old" }] },
  });
  const sqlite = new DatabaseSync(join(dir, "usage.sqlite"), { readOnly: true });
  try {
    expect(sqlite.prepare("SELECT count(*) AS n FROM usage_archive").get()).toMatchObject({ n: 1 });
    expect(sqlite.prepare("SELECT count(*) AS n FROM usage").get()).toMatchObject({ n: 1 });
  } finally { sqlite.close(); }
});

it("records the in-flight fallback once when SIGKILL follows upstream acceptance", async () => {
  const { dir, db, open } = await setup();
  let seen!: () => void;
  const accepted = new Promise<void>(resolve => { seen = resolve; });
  const upstream = await fakeGateway((request, response) => {
    if (request.model === "offline/primary") return httpError(response, 500);
    seen();
  });
  cleanups.push(upstream.close);
  const worker = fork(new URL("./fixtures/usage-crash-worker.ts", import.meta.url), [db, upstream.baseUrl], {
    execArgv: [], env: { ...process.env, HOME: dir },
  });
  const exited = once(worker, "exit");
  cleanups.push(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL"); await exited; });
  await Promise.race([accepted, exited.then(() => { throw new Error("Worker exited before upstream acceptance"); })]);
  expect(await readUsage(dir)).toMatchObject([{ model: "offline/primary", errorKind: "server" }]);
  worker.kill("SIGKILL");
  expect(await exited).toEqual([null, "SIGKILL"]);
  const app = await open();
  await app.close();
  await open();
  const rows = await readUsage(dir);
  expect(rows).toMatchObject([{ model: "offline/primary", errorKind: "server", attempt: 1 },
    { model: "offline/backup", errorKind: "interrupted", attempt: 2, fallback: true, costUsd: null }]);
  expect(rows[1]).not.toHaveProperty("outputTokens");
}, 12_000);

it("catches up from an IMAP cursor across restarts and deduplicates the UIDVALIDITY backfill", async () => {
  const { db, dir, open } = await setup();
  const worker = fork(new URL("./fixtures/mail-idle-crash-worker.ts", import.meta.url), [db], {
    execArgv: [], env: { ...process.env, HOME: dir },
  });
  const exited = once(worker, "exit");
  cleanups.push(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL"); await exited; });
  const [committed] = await Promise.race([once(worker, "message"), exited.then(() => { throw new Error("Worker exited before IMAP commit"); })]);
  expect(committed).toBe("INBOX/11/3");
  worker.kill("SIGKILL");
  expect(await exited).toEqual([null, "SIGKILL"]);
  const mail = fakeMail();
  let epoch = 11n;
  const create = mail.clients.imap.getMockImplementation()!;
  mail.clients.imap.mockImplementation(() => {
    const session = create();
    const select = session.mailboxOpen.getMockImplementation()!;
    session.mailboxOpen.mockImplementation(async (path, options) => ({ ...await select(path, options), uidValidity: epoch }));
    return session;
  });
  function arrive(uid: number, id: string, age = 0) {
    mail.inbox.set(uid, { uid, seq: uid, internalDate: new Date(Date.now() - age), envelope: { messageId: `<${id}>`, subject: id } });
  }
  const restart = () => open({ plugins: [createMailPlugin(config, mail.clients)] });
  const events = async (app: Awaited<ReturnType<typeof restart>>) =>
    (await app.harness.snapshot(Events, app.main.id, context))?.entries.map(row => row.ref);
  arrive(1, "old", 3 * day);
  arrive(3, "first");
  arrive(4, "missed");
  let app = await restart();
  await expect.poll(() => events(app)).toEqual(["INBOX/11/3", "INBOX/11/4"]);
  await app.close();
  epoch = 12n;
  mail.inbox.clear();
  arrive(10, "old", 3 * day);
  arrive(11, "first");
  arrive(12, "missed");
  arrive(13, "new-during-reset");
  app = await restart();
  await expect.poll(() => events(app)).toEqual(["INBOX/11/3", "INBOX/11/4", "INBOX/12/13"]);
  await app.close();
  arrive(15, "next");
  app = await restart();
  await expect.poll(() => events(app)).toEqual(["INBOX/11/3", "INBOX/11/4", "INBOX/12/13", "INBOX/12/15"]);
}, 12_000);

it("recovers known usage metadata and preserves unreadable legacy lines", async () => {
  const { dir, open } = await setup();
  const at = new Date().toISOString();
  const attempt = startUsage(dir, { at, model: "fixture", attempt: 1, role: "main" });
  attempt.progress({ firstTokenMs: 40, input: 20, cacheRead: 3, cacheWrite: 0, outputTokens: 2 });
  await writeFile(join(dir, "usage.jsonl"), JSON.stringify({ at, model: "legacy", attempt: 1, outcome: "ok", latencyMs: 30 }) + "\n{");
  await open();
  expect(await readUsage(dir)).toMatchObject([{ model: "fixture", errorKind: "interrupted", firstTokenMs: 40,
    input: 20, cacheRead: 3, outputTokens: 2, costUsd: null }, { model: "legacy", outcome: "ok" }]);
});

it("archives superseded memory and retains old undo and search semantics", async () => {
  const { dir } = await setup();
  const path = join(dir, "memory.sqlite");
  const at = Date.UTC(2026, 3, 1);
  let store = openMemoryStore(path, () => at, "UTC");
  store.apply([{ op: "add", entry: { title: "original reference", type: "reference", body: "original" } }]);
  store.apply([{ op: "supersede", ids: ["1"], entry: { title: "updated reference", type: "reference", body: "updated" } }]);
  store.close();
  store = openMemoryStore(path, () => at + 100 * day, "UTC");
  try {
    expect(store.read("1")?.supersededBy).toBe("2");
    expect(store.search("original")).toEqual([]);
    expect(store.revision()).toBe(2);
    expect(store.undo("2")).toBe(true);
    expect(store.search("original")).toMatchObject([{ id: "1" }]);
    expect(store.changes("id=?", "2")).toMatchObject([{ undoneBy: "3" }]);
  } finally { store.close(); }
});
