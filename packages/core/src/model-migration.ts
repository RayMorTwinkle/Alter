import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { maintainUsage } from "./usage.ts";

// Legacy entries have no provider identity. Keep conversations and accounting totals,
// but don't guess which historical IDs and error strings are safe to expose.
export function migrateModelHistory(dir: string) {
  // Overrides for the old environment provider are keyed by private IDs.
  rmSync(join(dir, "model-capabilities.json"), { force: true });
  if (existsSync(join(dir, "usage.sqlite")) || existsSync(join(dir, "usage.jsonl"))) {
    maintainUsage(dir, Date.now(), true);
    using db = new DatabaseSync(join(dir, "usage.sqlite"));
    db.exec("PRAGMA secure_delete=ON; BEGIN IMMEDIATE");
    for (const table of ["usage", "usage_archive"]) {
      db.exec(`UPDATE ${table} SET record=json_remove(json_set(record,'$.model','hub/other'),'$.fallbackFrom')`);
    }
    db.exec("COMMIT");
  }
  const main = join(dir, "main.sqlite");
  if (existsSync(main)) {
    using db = new DatabaseSync(main);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='entries'").get()) {
      db.exec("PRAGMA secure_delete=ON; BEGIN IMMEDIATE");
      // Update only assistant metadata. SQL JSON operations preserve large numeric literals.
      const paths = db.prepare(`SELECT DISTINCT m.key AS idx FROM entries e, json_each(e.record,'$.model') m
        WHERE json_extract(m.value,'$.role')='assistant'`).all();
      for (const { idx } of paths) {
        const path = `$.model[${Number(idx)}]`;
        db.prepare(`UPDATE entries SET record=json_set(
          CASE WHEN json_type(record,?) IS NULL THEN record ELSE json_set(record,?,'历史模型错误') END,
          ?,'hub/other') WHERE json_extract(record,?)='assistant'`)
          .run(path + ".errorMessage", path + ".errorMessage", path + ".model", path + ".role");
      }
      db.exec("COMMIT");
    }
  }
  const debug = join(dir, "debug.sqlite");
  if (existsSync(debug)) {
    using db = new DatabaseSync(debug);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='traces'").get()) {
      // These short-lived caches include raw provider payloads and content-addressed prompts.
      db.exec("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; BEGIN IMMEDIATE; DELETE FROM traces; DELETE FROM content; COMMIT");
    }
  }
}
