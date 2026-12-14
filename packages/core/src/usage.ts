import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { raceWithAbortSignal } from "@earendil-works/pi-ai/utils/abort";
import type { Usage } from "@earendil-works/pi-ai";
import type { calendarTime } from "./calendar-time.ts";
import { dataDirectory, loadRepoEnv } from "./config.ts";

export type UsageLine = {
  at: string;
  conversation?: "main" | "task" | "triage" | "judge" | "feedback";
  source?: "node";
  role?: string;
  thinking?: string;
  pluginId?: string;
  taskId?: string;
  wakeId?: string;
  wakeSource?: string;
  watchWakeId?: string;
  wakeAt?: number;
  fallback?: boolean;
  retry?: number;
  costUsd?: number | null;
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  tools?: string[];
  statsOnly?: true; // Regular non-gateway providers were outside the legacy usage report.
  proactive?: true;
  model: string;
  attempt: number;
  fallbackFrom?: string;
  outcome: "ok" | "error" | "skipped";
  skipped?: "cooldown";
  errorKind?: string;
  latencyMs: number;
  firstTokenMs?: number;
  inputTokens?: number;
  outputTokens?: number;
};
export type UsageStart = Omit<UsageLine, "outcome" | "latencyMs">;
export const historyDays = 90;
const day = 86_400_000;

export function splitUsage({ input, output, cacheRead, cacheWrite }: Usage) {
  return { input, cacheRead, cacheWrite, inputTokens: input + cacheRead + cacheWrite, outputTokens: output };
}

export const usageRole = (line: UsageLine) => line.role ?? (line.proactive && line.conversation === "task" ? "goal" : line.conversation) ?? "unknown";
export const totalInput = (line: Pick<UsageLine, "input" | "cacheRead" | "cacheWrite" | "inputTokens">) => line.input === undefined ? line.inputTokens ?? 0
  : line.input + (line.cacheRead ?? 0) + (line.cacheWrite ?? 0);

function estimateCost(dir: string, line: UsageLine) {
  if (line.input === undefined || line.outputTokens === undefined) return null;
  try {
    const prices = JSON.parse(readFileSync(join(dir, "prices.json"), "utf8"))?.[line.model];
    const counts = { input: line.input, cacheRead: line.cacheRead, cacheWrite: line.cacheWrite, output: line.outputTokens };
    let cost = 0;
    for (const [key, count] of Object.entries(counts)) {
      const price = prices?.[key];
      if (count === undefined || typeof price !== "number" || !Number.isFinite(price) || price < 0) return null;
      cost += count * price;
    }
    return cost / 1_000_000;
  } catch { return null; }
}

function normalize(line: UsageLine) {
  return { ...line, role: usageRole(line), fallback: line.fallback ?? line.fallbackFrom !== undefined,
    retry: line.retry ?? 0, costUsd: line.costUsd ?? null };
}

export async function appendUsage(dir: string, line: UsageLine) {
  const row = priced(dir, line);
  withUsageDb(dir, db => db.prepare("INSERT INTO usage(at,record,pending) VALUES(?,?,0)").run(Date.parse(row.at), JSON.stringify(row)));
}

function priced(dir: string, line: UsageLine) {
  const row = normalize(line);
  if (line.costUsd === undefined) row.costUsd = estimateCost(dir, line);
  return row;
}

function withUsageDb<T>(dir: string, work: (db: DatabaseSync) => T) {
  const path = join(dir, "usage.sqlite");
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true });
    closeSync(openSync(path, "a", 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, record TEXT NOT NULL, pending INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_pending ON usage(pending,at);
      CREATE TABLE IF NOT EXISTS usage_archive (id INTEGER PRIMARY KEY, at INTEGER, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_archive_at ON usage_archive(at);
      CREATE TABLE IF NOT EXISTS usage_migrations (name TEXT PRIMARY KEY);`);
    return work(db);
  } finally { db.close(); }
}

// Commit the attempt before opening the provider stream. Checkpoints contain only usage metadata.
export function startUsage(dir: string, start: UsageStart) {
  const row: UsageLine = { ...start, outcome: "error", latencyMs: 0, costUsd: null };
  const id = withUsageDb(dir, db => db.prepare("INSERT INTO usage(at,record,pending) VALUES(?,?,1)")
    .run(Date.parse(row.at), JSON.stringify(row)).lastInsertRowid);
  return {
    progress(update: Partial<Pick<UsageLine, "model" | "firstTokenMs" | "input" | "outputTokens" | "inputTokens" | "cacheRead" | "cacheWrite">>) {
      Object.assign(row, update);
      withUsageDb(dir, db => db.prepare("UPDATE usage SET record=? WHERE id=? AND pending=1").run(JSON.stringify(row), id));
    },
    async finish(line: UsageLine) {
      const final = priced(dir, line);
      withUsageDb(dir, db => db.prepare("UPDATE usage SET at=?,record=?,pending=0 WHERE id=? AND pending=1")
        .run(Date.parse(final.at), JSON.stringify(final), id));
    },
  };
}

export function maintainUsage(dir: string, now: number, recover = false) {
  const path = join(dir, "usage.jsonl");
  let imported = false;
  let partial = false;
  withUsageDb(dir, db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (recover && existsSync(path)) {
        if (!db.prepare("SELECT 1 FROM usage_migrations WHERE name='jsonl'").get()) {
          const insert = db.prepare("INSERT INTO usage(at,record,pending) VALUES(?,?,0)");
          const lines = readFileSync(path, "utf8").split("\n");
          for (const [index, raw] of lines.entries()) {
            if (!raw.trim()) continue;
            let row: UsageLine;
            try { row = normalize(JSON.parse(raw)); }
            catch {
              partial = true;
              if (index === lines.length - 1) break;
              continue;
            }
            insert.run(Date.parse(row.at), JSON.stringify(row));
          }
          db.exec("INSERT INTO usage_migrations VALUES('jsonl')");
          if (partial) db.exec("INSERT INTO usage_migrations VALUES('jsonl-partial')");
        }
        partial = !!db.prepare("SELECT 1 FROM usage_migrations WHERE name='jsonl-partial'").get();
        imported = true;
      }
      if (recover) db.exec(`UPDATE usage SET pending=0,
        record=json_set(record,'$.errorKind','interrupted') WHERE pending=1`);
      const cutoff = now - historyDays * day;
      db.prepare("INSERT INTO usage_archive SELECT id,at,record FROM usage WHERE pending=0 AND at < ?").run(cutoff);
      db.prepare("DELETE FROM usage WHERE pending=0 AND at < ?").run(cutoff);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  });
  if (imported) {
    try {
      if (partial) {
        renameSync(path, join(dir, "usage-legacy.partial.jsonl"));
        console.warn("Alter preserved the legacy usage log with unreadable rows");
      } else unlinkSync(path);
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

async function* legacyUsageLines(dir: string): AsyncGenerator<UsageLine> {
  let file;
  try { file = await open(join(dir, "usage.jsonl")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const { size } = await file.stat();
    if (!size) return;
    let tail = "";
    for await (const chunk of file.createReadStream({ end: size - 1, encoding: "utf8", autoClose: false })) {
      const rows = (tail + chunk).split("\n");
      tail = rows.pop()!;
      for (const row of rows) if (row.trim()) yield normalize(JSON.parse(row));
    }
    if (tail.trim()) {
      // A concurrent append can straddle the size snapshot. Its complete row appears on the next read.
      let row: UsageLine;
      try { row = JSON.parse(tail); } catch { return; }
      yield normalize(row);
    }
  } finally { await file.close(); }
}

export async function* usageLines(dir: string, since = -Infinity, until = Infinity): AsyncGenerator<UsageLine> {
  const path = join(dir, "usage.sqlite");
  const lower = Number.isFinite(since) ? since : Number.MIN_SAFE_INTEGER;
  const upper = Number.isFinite(until) ? until : Number.MAX_SAFE_INTEGER;
  if (!existsSync(path)) {
    for await (const row of legacyUsageLines(dir)) if (Date.parse(row.at) >= lower && Date.parse(row.at) < upper) yield row;
    return;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const imported = db.prepare("SELECT 1 FROM usage_migrations WHERE name='jsonl'").get();
    if (!imported) for await (const row of legacyUsageLines(dir)) if (Date.parse(row.at) >= lower && Date.parse(row.at) < upper) yield row;
    const last = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='usage'").get()?.seq ?? 0);
    const rows = db.prepare(`SELECT id,record FROM (
      SELECT id,record FROM usage_archive WHERE id > ? AND id <= ? AND at >= ? AND at < ?
      UNION ALL SELECT id,record FROM usage WHERE id > ? AND id <= ? AND at >= ? AND at < ? AND pending=0
    ) ORDER BY id LIMIT 512`);
    let cursor = 0;
    while (cursor < last) {
      const page = rows.all(cursor, last, lower, upper, cursor, last, lower, upper);
      if (!page.length) break;
      for (const row of page) yield normalize(JSON.parse(String(row.record)));
      cursor = Number(page.at(-1)!.id);
    }
  } finally { db.close(); }
}

export async function readUsage(dir: string) {
  const rows: UsageLine[] = [];
  for await (const line of usageLines(dir)) rows.push(line);
  return rows;
}

export const budgetExhausted = "今日主动预算已用完";
export type ProactiveBudget = ReturnType<typeof createProactiveBudget>;
const tokens = (line: UsageLine) => totalInput(line) + (line.outputTokens ?? 0);

export function createProactiveBudget(time: ReturnType<typeof calendarTime>, limit: number, now: () => number, dir?: string) {
  const memoryWakes = new Map<string, string>();
  let cached: { day: number; balance: Promise<{ used: number; watchWakes: Map<string, string> }> } | undefined;
  function wakeCharge(line: UsageLine, wakes: Map<string, string>) {
    if (!line.watchWakeId || !line.taskId || wakes.get(line.taskId) === line.watchWakeId) return 0;
    wakes.set(line.taskId, line.watchWakeId);
    return 1;
  }
  let pending = Promise.resolve();

  async function restore(day: number, end: number) {
    let used = 0;
    const watchWakes = dir ? new Map<string, string>() : memoryWakes;
    for await (const line of dir ? usageLines(dir) : []) {
      if (line.outcome === "skipped") continue;
      if (!line.proactive && !["triage", "goal", "heartbeat", "schedule"].includes(usageRole(line))) continue;
      const at = Date.parse(line.at);
      const charge = wakeCharge(line, watchWakes);
      if (at >= day && at < end) used += tokens(line) + charge;
    }
    return { used, watchWakes };
  }
  function today(at: number) {
    const day = time.midnight(at);
    if (cached?.day !== day) {
      const balance = restore(day, time.midnight(at, 1));
      cached = { day, balance };
      balance.catch(() => { if (cached?.balance === balance) cached = undefined; });
    }
    return cached.balance;
  }
  return {
    available: async (at: number) => (await today(at)).used < limit,
    // Serialize model calls so concurrent goals and triage see the preceding call's actual cost.
    async acquire(signal?: AbortSignal) {
      const previous = pending;
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      pending = previous.then(() => done);
      try {
        await (signal ? raceWithAbortSignal(previous, signal) : previous);
        const at = now();
        const state = await today(at);
        if (state.used >= limit) { release(); return; }
        return { at, release, start: (line: UsageStart) => dir ? startUsage(dir, line) : undefined,
          async record(line: UsageLine, attempt?: ReturnType<typeof startUsage>) {
          if (line.outcome !== "skipped") state.used += tokens(line) + wakeCharge(line, state.watchWakes);
          if (attempt) await attempt.finish(line);
          else if (dir) await appendUsage(dir, line);
        } };
      } catch (error) { release(); throw error; }
    },
  };
}

export function usageTotals(lines: UsageLine[]) {
  const empty = () => ({ input: 0, output: 0, tokens: 0, calls: 0, aborted: 0, interrupted: 0 });
  const totals = { main: empty(), task: empty(), triage: empty(), watch: empty(), heartbeat: empty(), judge: empty(), feedback: empty(), total: empty() };
  for (const line of lines) {
    if (line.statsOnly || line.outcome === "skipped") continue;
    const role = line.conversation ?? usageRole(line);
    const groups = [totals.total];
    if (role === "task" || role === "main" || role === "triage" || role === "judge" || role === "feedback") groups.push(totals[role]);
    else if (role === "goal") groups.push(totals.task);
    if (usageRole(line) === "watch") groups.push(totals.watch);
    if (usageRole(line) === "heartbeat") groups.push(totals.heartbeat);
    for (const group of groups) {
      group.input += totalInput(line);
      group.output += line.outputTokens ?? 0;
      group.tokens = group.input + group.output;
      group.calls++;
      if (line.errorKind === "aborted") group.aborted++;
      if (line.errorKind === "interrupted") group.interrupted++;
    }
  }
  return totals;
}

export async function usageSummary(dir: string, conversation?: UsageLine["conversation"]) {
  const models = new Map<string, { latencies: number[]; failures: number; aborted: number; interrupted: number; fallbacks: number;
    inputTokens: number; outputTokens: number; skipped: number }>();
  for await (const line of usageLines(dir)) {
    if (line.statsOnly) continue;
    if (conversation && (line.conversation ?? usageRole(line)) !== conversation) continue;
    const group = models.get(line.model) ?? { latencies: [], failures: 0, aborted: 0, interrupted: 0, fallbacks: 0, inputTokens: 0, outputTokens: 0, skipped: 0 };
    models.set(line.model, group);
    if (line.outcome === "skipped") { group.skipped++; continue; }
    if (line.errorKind !== "interrupted") group.latencies.push(line.latencyMs);
    if (line.errorKind === "aborted") group.aborted++;
    else if (line.errorKind === "interrupted") group.interrupted++;
    else if (line.outcome === "error") group.failures++;
    if (line.fallbackFrom !== undefined || line.fallback) group.fallbacks++;
    group.inputTokens += totalInput(line);
    group.outputTokens += line.outputTokens ?? 0;
  }
  return Array.from(models, ([model, { latencies, failures, skipped, ...totals }]) => {
    latencies.sort((a, b) => a - b);
    const calls = latencies.length + totals.interrupted;
    const percentile = (fraction: number) => latencies[Math.ceil(fraction * latencies.length) - 1] ?? null;
    return { model, calls, failureRate: `${(latencies.length ? 100 * failures / latencies.length : 0).toFixed(1)}%`, ...totals, ...(skipped && { skipped }),
      p50Ms: percentile(0.50), p95Ms: percentile(0.95) };
  });
}

if (import.meta.main) {
  loadRepoEnv();
  const rows = await usageSummary(dataDirectory());
  if (rows.length) console.table(rows);
  else console.log("暂无模型调用记录。");
}
