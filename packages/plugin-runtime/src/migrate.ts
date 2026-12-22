import { join } from "node:path";
import { mkdirSync, existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { check } from "./manifest.ts";

// One-time move before opening the plugin. Checkpoint a possible WAL before renaming the database.
export function migrateLegacyData(dir: string, owner: string) {
  if (owner !== "calendar") return;
  const from = join(dir, "calendar.sqlite");
  if (!existsSync(from)) return;
  const target = join(dir, "plugins", "state", "calendar");
  mkdirSync(target, { recursive: true });
  const to = join(target, "calendar.sqlite");
  check(!existsSync(to), "Two calendar databases exist");
  const db = new DatabaseSync(from);
  try {
    db.prepare("SELECT id FROM events LIMIT 1").get();
    // The former create handler wrote one immutable reservation per durable task.
    // Read the old session without touching any other document family.
    const main = join(dir,"main.sqlite");
    if (existsSync(main)) {
      const session = new DatabaseSync(main,{ readOnly: true });
      try {
        const intents = session.prepare(`SELECT json_extract(d.record,'$.key') task, t.conversation_id conversation,
          r.kind, json_extract(r.content,'$.id') id FROM documents d
          JOIN document_revisions r ON r.document_id=d.id
          LEFT JOIN tasks t ON t.id=json_extract(d.record,'$.key')
          WHERE d.kind=? AND d.retired_at IS NULL`).all(JSON.stringify("alter.calendar-create"));
        db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS creations(callId TEXT PRIMARY KEY,id TEXT NOT NULL)");
        const save = db.prepare("INSERT OR IGNORE INTO creations VALUES(?,?)");
        for (const row of intents) {
          check(row.kind === "base" && typeof row.id === "string" && row.id.startsWith("evt_"), "Invalid calendar creation intent");
          if (row.conversation !== null) save.run(JSON.stringify(["calendar",String(row.conversation),String(row.task)]),row.id);
        }
        db.exec("COMMIT");
      } finally { session.close(); }
    }
    check(!db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, "Calendar database is busy");
  } finally { db.close(); }
  renameSync(from, to);
}
