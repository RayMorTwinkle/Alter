import { DatabaseSync } from "node:sqlite";
import { monoPcm16Header, segmentLength, speechWav } from "./audio.ts";
import { HostError } from "./host-ai.ts";

type Row = {
  pluginId: string; id: string; kind: string; at: number; nodeId: string | null; thread?: string;
  status: string; meta: object; raw: object; actions: object[];
  bytes: number; chunks: number; complete: boolean; expired: boolean; format?: "binary" | "pcm48";
};
type Filter = { pluginId?: string; nodeId?: string; kind?: string; thread?: string; status?: string; from?: number; before?: number; offset?: number };
type Job = { plugin: string; name: string; key: string; due: number; period: number; seq: number };
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new HostError("Invalid record operation", "invalid");
}
function name(v: unknown): v is string { return typeof v === "string" && /^[\w-]{1,128}$/.test(v); }
function object(v: unknown): v is Record<string, unknown> { return !!v && typeof v === "object" && !Array.isArray(v); }

export function openRecords(path: string, now: () => number, retention: () => 14 | 30 | "forever") {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS outputs (plugin TEXT,id TEXT,at INTEGER,json TEXT,PRIMARY KEY(plugin,id));
    CREATE INDEX IF NOT EXISTS chronological ON outputs(at);
    CREATE TABLE IF NOT EXISTS chunks (plugin TEXT,id TEXT,i INTEGER,data BLOB,PRIMARY KEY(plugin,id,i));
    CREATE TABLE IF NOT EXISTS jobs (seq INTEGER PRIMARY KEY AUTOINCREMENT,plugin TEXT,name TEXT,key TEXT,due INTEGER,
      period INTEGER,UNIQUE(plugin,name,key));`);
  function atomic<T>(fn: () => T) {
    db.exec("BEGIN");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function get(plugin: string, id: string): Row | null {
    const json = db.prepare("SELECT json FROM outputs WHERE plugin=? AND id=?").get(plugin, id)?.json;
    return json ? JSON.parse(String(json)) : null;
  }
  function save(row: Row) {
    const json = JSON.stringify(row);
    requireValid(Buffer.byteLength(json) <= 2_000_000);
    requireValid(db.prepare("UPDATE outputs SET json=? WHERE plugin=? AND id=? AND json IS NOT NULL")
      .run(json, row.pluginId, row.id).changes);
    return row;
  }
  function remove(plugin: string, id: string) {
    return atomic(() => {
      db.prepare("DELETE FROM chunks WHERE plugin=? AND id=?").run(plugin, id);
      return !!db.prepare("UPDATE outputs SET json=NULL WHERE plugin=? AND id=? AND json IS NOT NULL").run(plugin, id).changes;
    });
  }
  function sweep() {
    const days = retention();
    if (days === "forever") return;
    atomic(() => {
      const cutoff = now() - days * 86400000;
      db.prepare("DELETE FROM chunks WHERE (plugin,id) IN (SELECT plugin,id FROM outputs WHERE at<=?)").run(cutoff);
      db.prepare(`UPDATE outputs SET json=json_set(json,'$.raw',json('{}'),'$.expired',json('true'),'$.actions',json('[]'))
        WHERE at<=? AND json_extract(json,'$.expired')=0`).run(cutoff);
    });
  }
  sweep();
  const timer = setInterval(sweep, 3600000).unref();
  function list(q: Filter) {
    const args: (number | string)[] = [];
    const where = ["json IS NOT NULL"];
    for (const key of ["pluginId", "kind", "thread", "status", "nodeId"] as const) if (q[key] !== undefined) {
      requireValid(typeof q[key] === "string");
      where.push("json_extract(json,'$." + key + "')=?"); args.push(q[key]);
    }
    if (q.from !== undefined) { where.push("at>=?"); args.push(q.from); }
    if (q.before !== undefined) { where.push("at<?"); args.push(q.before); }
    requireValid(Number.isSafeInteger(q.offset ?? 0) && (q.offset ?? 0) >= 0 && args.every(x => typeof x === "string" || Number.isSafeInteger(x)));
    return db.prepare("SELECT json_remove(json,'$.raw') AS value FROM outputs WHERE " + where.join(" AND ") +
      " ORDER BY at DESC,plugin,id LIMIT 100 OFFSET ?").all(...args, q.offset ?? 0).map(r => JSON.parse(String(r.value)) as Omit<Row, "raw">);
  }
  function chunk(row: Row, i: number) {
    const data = db.prepare("SELECT data FROM chunks WHERE plugin=? AND id=? AND i=?").get(row.pluginId, row.id, i)?.data;
    requireValid(data instanceof Uint8Array);
    return Buffer.from(data);
  }
  function owned(plugin: string, node: string | null, id: unknown) {
    requireValid(name(id));
    const row = get(plugin, id);
    if (node && row && row.nodeId !== node) throw new HostError("Record belongs to another device", "revoked");
    return row;
  }
  function patch(row: Row, p: Record<string, unknown>) {
    if (p.status !== undefined) { requireValid(name(p.status)); row.status = p.status; }
    for (const k of ["raw", "meta"] as const) if (p[k] !== undefined) {
      requireValid(object(p[k])); row[k] = { ...row[k], ...p[k] };
    }
    if (p.actions !== undefined) {
      requireValid(Array.isArray(p.actions) && p.actions.length <= 16 && p.actions.every(a =>
        object(a) && name(a.name) && typeof a.label === "string" && a.label.length <= 80 &&
        typeof a.route === "string" && /^\/[\w-]+(?:\/[\w-]+)*$/.test(a.route)));
      row.actions = p.actions;
    }
    return save(row);
  }
  function request(plugin: string, node: string | null, op: string, p: Record<string, unknown>) {
    if (op === "records.list") return list({ ...p, pluginId: plugin, nodeId: node ?? undefined });
    const row = owned(plugin, node, p.id);
    if (op === "records.get") return row;
    if (op === "records.create") {
      const { id, kind, status, thread, at = now() } = p;
      requireValid(!row && name(id) && name(kind) && name(status) && typeof at === "number" && Number.isSafeInteger(at) &&
        at <= now() + 300000 && (thread === undefined || typeof thread === "string" && /^[\w.:-]{1,128}$/.test(thread)));
      return atomic(() => {
        requireValid(db.prepare("INSERT OR IGNORE INTO outputs VALUES(?,?,?,'{}')").run(plugin, id, at).changes);
        return patch({ pluginId: plugin, nodeId: node, id, kind, status, thread, at, meta: {}, raw: {}, actions: [],
          bytes: 0, chunks: 0, complete: false, expired: false }, p);
      });
    }
    requireValid(row);
    if (op === "records.delete") { remove(plugin, row.id); return; }
    requireValid(!row.expired);
    if (op === "records.bind") { requireValid(row.nodeId); return row.nodeId; }
    if (op === "records.update") { requireValid(object(p.patch)); return patch(row, p.patch); }
    const { index, last, data, format } = p;
    requireValid(op === "records.append" && typeof index === "number" && Number.isInteger(index) && index >= 0 && index <= row.chunks &&
      typeof last === "boolean" && typeof data === "string" && data.length <= 1400000 &&
      (format === "pcm48" || format === "binary") && (!row.format || row.format === format));
    const bytes = Buffer.from(data, "base64");
    requireValid(bytes.length && bytes.toString("base64") === data &&
      (format !== "pcm48" || bytes.length <= 576000 && bytes.length % 2 === 0));
    if (index < row.chunks) {
      requireValid(chunk(row, index).equals(bytes) && last === (row.complete && index === row.chunks - 1));
      return row;
    }
    requireValid(!row.complete && row.bytes + bytes.length < 2 ** 32 - 44);
    return atomic(() => {
      db.prepare("INSERT INTO chunks VALUES(?,?,?,?)").run(plugin, row.id, index, bytes);
      row.format = format; row.bytes += bytes.length; row.chunks++; row.complete = last;
      return save(row);
    });
  }
  function segment(plugin: string, node: string | null, id: unknown, from: unknown) {
    const row = owned(plugin, node, id);
    requireValid(row?.complete && !row.expired && row.format === "pcm48" && typeof from === "number" &&
      Number.isInteger(from) && from >= 0 && from < row.chunks);
    const frames = Array.from({ length: Math.min(31, row.chunks - from) }, (_, i) => chunk(row, from + i));
    requireValid(frames.every(b => b.length <= 576000));
    if (frames.length > 30) frames.length = segmentLength(frames);
    return { wav: speechWav(frames), next: from + frames.length };
  }
  function* attachment(row: Row) {
    if (row.format === "pcm48") yield monoPcm16Header(row.bytes, 48000);
    for (let i = 0; i < row.chunks; i++) yield chunk(row, i);
  }
  function schedule(plugin: string, task: string, key: string, due: number, period = 0) {
    requireValid((period || name(key)) && Number.isSafeInteger(due));
    db.prepare("INSERT OR " + (period ? "IGNORE" : "REPLACE") + " INTO jobs(plugin,name,key,due,period) VALUES(?,?,?,?,?)")
      .run(plugin, task, key, due, period);
  }
  function due(plugin: string, name?: string) {
    return db.prepare("SELECT * FROM jobs WHERE plugin=? AND due<=? AND (? IS NULL OR name=?) ORDER BY due LIMIT 1").get(plugin, now(), name ?? null, name ?? null) as Job | undefined;
  }
  function settle(job: Job, ok: boolean) {
    if (ok && !job.period) db.prepare("DELETE FROM jobs WHERE seq=?").run(job.seq);
    else db.prepare("UPDATE jobs SET due=? WHERE seq=?").run(now() + (ok ? job.period : 60000), job.seq);
  }
  return { get, list, remove, attachment, request, segment, sweep, schedule, due, settle, retention,
    close() { clearInterval(timer); db.close(); } };
}
