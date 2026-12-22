import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { check, record } from "./manifest.ts";

export function openKV(root: string) {
  const db = new DatabaseSync(join(root, "kv.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS kv(
    owner TEXT, version TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY(owner,version,key));
    CREATE TABLE IF NOT EXISTS imported(owner TEXT,version TEXT,PRIMARY KEY(owner,version))`);
  function transaction(work: () => void) {
    db.exec("BEGIN IMMEDIATE");
    try { work(); db.exec("COMMIT"); }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function scope(owner: string, version = "") {
    const keys = [owner, version];
    function size() {
      return Number(db.prepare(`SELECT coalesce(sum(length(cast(json_quote(key) AS BLOB)) +
        length(cast(value AS BLOB)) + 2),0)+1 AS bytes FROM kv WHERE owner=? AND version=?`).get(...keys)!.bytes);
    }
    function put(key: string, value: unknown) {
      db.prepare("INSERT OR REPLACE INTO kv VALUES(?,?,?,?)").run(...keys, key, JSON.stringify(value));
    }
    function migrate(values: unknown) {
      check(record(values), "Invalid legacy KV");
      transaction(() => {
        if (!db.prepare("INSERT OR IGNORE INTO imported VALUES(?,?)").run(...keys).changes) return;
        for (const [key,value] of Object.entries(values)) put(key, value);
      });
    }
    return {
      migrate,
      importFile() {
        const path = join(root, owner + ".kv.json");
        if (!existsSync(path)) return;
        migrate(JSON.parse(readFileSync(path, "utf8")));
        unlinkSync(path);
      },
      inherit(previous: string, limit: number) {
        transaction(() => {
          db.prepare("DELETE FROM kv WHERE owner=? AND version=?").run(...keys);
          db.prepare("INSERT INTO kv SELECT owner,?,key,value FROM kv WHERE owner=? AND version=?").run(version, owner, previous);
          check(size() <= Math.max(1, limit), "New storage quota is below current usage");
        });
      },
      get(key: string) {
        const row = db.prepare("SELECT value FROM kv WHERE owner=? AND version=? AND key=?").get(...keys,key);
        return row ? JSON.parse(String(row.value)) as unknown : null;
      },
      list() { return db.prepare("SELECT key FROM kv WHERE owner=? AND version=? ORDER BY rowid").all(...keys).map(r => String(r.key)); },
      delete(key: string) { db.prepare("DELETE FROM kv WHERE owner=? AND version=? AND key=?").run(...keys,key); },
      set(key: string, value: unknown, limit: number) {
        transaction(() => { put(key,value); check(size() <= limit, "KV quota exceeded"); });
      },
    };
  }
  return { scope, close: () => db.close(), remove(owner: string) {
    transaction(() => {
      db.prepare("DELETE FROM kv WHERE owner=? AND version<>''").run(owner);
      db.prepare("DELETE FROM imported WHERE owner=? AND version<>''").run(owner);
    });
  } };
}
