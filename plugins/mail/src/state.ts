import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type Receipt = { messageId: string; address: string; account?: string; to?: string; source?: string;
  created: number; phase: "ready" | "sending" | "accepted" | "filed"; mimeHash?: string };
type Rows = {
  send: Receipt;
  draft: { account: string; messageId: string; at: number; filed?: true };
  inbox: { validity: string; lastUid: number; backfill?: { since: number; through: number }; seen: Record<string, number> };
  check: { account: string; messageId: string; key: string };
};

export function openMailState(dir?: string) {
  if (dir) mkdirSync(dir,{ recursive:true, mode:0o700 });
  const db = new DatabaseSync(dir ? join(dir,"mail.sqlite") : ":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS state(kind TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY(kind,key))");
  return {
    get<K extends keyof Rows>(kind: K,key: string): Rows[K] | undefined {
      const row = db.prepare("SELECT value FROM state WHERE kind=? AND key=?").get(kind,key);
      return row && JSON.parse(String(row.value));
    },
    all<K extends keyof Rows>(kind: K): Rows[K][] {
      return db.prepare("SELECT value FROM state WHERE kind=?").all(kind).map(r => JSON.parse(String(r.value)));
    },
    put<K extends keyof Rows>(kind: K,key: string,value: Rows[K]) {
      db.prepare("INSERT OR REPLACE INTO state VALUES(?,?,?)").run(kind,key,JSON.stringify(value));
    },
    removeCheck(account: string,id: string) {
      db.prepare("DELETE FROM state WHERE kind='check' AND key=?").run(JSON.stringify([account,id]));
    },
    transaction<T>(fn: () => T) {
      db.exec("BEGIN IMMEDIATE");
      try { const result = fn(); db.exec("COMMIT"); return result; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    close: () => db.close(),
  };
}
export type MailState = ReturnType<typeof openMailState>;
