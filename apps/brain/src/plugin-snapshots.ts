import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostError, agendaIndex, type AlterApp } from "@alter/core";
import type { AgendaEvent, DynamicSource } from "@alter/plugin-sdk";
import { record } from "@alter/plugin-runtime";

function check(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new HostError(reason,"invalid");
}

export function openSnapshots(dir: string, app: AlterApp) {
  const db = new DatabaseSync(join(dir, "plugin-index.sqlite"));
  db.exec("CREATE TABLE IF NOT EXISTS snapshots(owner TEXT, kind TEXT, body TEXT NOT NULL, PRIMARY KEY(owner,kind))");
  const indexes = new Map<string, ReturnType<typeof agendaIndex>>();
  const feeds = new Map<string, DynamicSource[]>();
  const listeners = new Set<(owner: string) => void>();
  const read = (id: string, kind: string) => db.prepare("SELECT body FROM snapshots WHERE owner=? AND kind=?").get(id, kind)?.body;
  function agenda(id: string) {
    if (!indexes.has(id)) {
      const index = agendaIndex(app.timeZone, app.now);
      const saved = read(id, "agenda");
      if (saved) index.replace(JSON.parse(String(saved)));
      indexes.set(id,index);
    }
    return indexes.get(id)!;
  }
  function sources(id: string) {
    if (!feeds.has(id)) feeds.set(id, JSON.parse(String(read(id, "sources") ?? "[]")));
    return feeds.get(id)!;
  }
  // init may publish and then throw. Hold its validated replacement until the handler succeeds.
  const staging = new Map<string, Map<string, () => void>>();
  return { agenda, sources,
    async initialize(id: string, load: () => Promise<unknown>) {
      const updates = new Map<string, () => void>();
      staging.set(id, updates);
      try {
        await load();
        for (const apply of updates.values()) apply();
      } finally { staging.delete(id); }
    },
    subscribe(fn: (owner: string) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    publish(id: string, kind: "agenda" | "sources", items: unknown[]) {
      const body = JSON.stringify(items);
      check(items.length <= 10000 && Buffer.byteLength(body) <= 3 * 1024 * 1024, "Snapshot too large: maximum 10000 items and 3 MiB");
      const seen = new Set<string>();
      for (const row of items) {
        check(record(row) && typeof row.id === "string" && row.id && !seen.has(row.id), "Invalid or duplicate id");
        seen.add(row.id);
        if (kind === "agenda") check(typeof row.title === "string" && !!row.title.trim() && typeof row.allDay === "boolean" &&
          typeof row.start === "number" && typeof row.end === "number" && Number.isSafeInteger(row.start) &&
          Number.isSafeInteger(row.end) && row.start < row.end && Math.max(Math.abs(row.start),Math.abs(row.end)) <= 8.64e15 &&
          [row.location,row.notes].every(v => v === undefined || typeof v === "string"), "Invalid agenda event");
        else check(typeof row.name === "string" && row.name && typeof row.enabled === "boolean" && record(row.status) &&
          (row.status.error == null || typeof row.status.error === "string"), "Invalid source");
      }
      const index = kind === "agenda" ? agenda(id) : undefined;
      function replace() {
        db.prepare("INSERT OR REPLACE INTO snapshots VALUES(?,?,?)").run(id,kind,body);
        if (index) index.replace(items as AgendaEvent[]);
        else {
          feeds.set(id, items as DynamicSource[]);
          for (const fn of listeners) fn(id);
        }
      }
      const pending = staging.get(id);
      if (pending) pending.set(kind, replace);
      else replace();
    },
    remove(id: string) {
      db.prepare("DELETE FROM snapshots WHERE owner=?").run(id);
      indexes.delete(id);
      feeds.delete(id);
    },
    close() { db.close(); },
  };
}
