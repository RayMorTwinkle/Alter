import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Rows = {
  message: { chatId:string; taskId?:string; notificationId?:string; heartbeatId?:string; feedbackCard?:"full"|"compact" };
  card: { messageId?:string; status?:string; at?:number; uuid?:string };
  send: { uuid:string; at:number; connection:string; messageId?:string };
  notice: { uuid:string; at:number; mode:"card"|"markdown"|"text"|"compact"; pushedAt?:number; done?:true };
};

// Feishu IM v1 create deduplicates a UUID for one hour. Leave five minutes for transit.
// https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create
export function retryable(at:number, now:number) { return now >= at && now - at < 55 * 60_000; }

export function receipts(dir:string, applications?:string) {
  const db = new DatabaseSync(join(dir,"channel.sqlite"));
  db.exec("CREATE TABLE IF NOT EXISTS state(kind TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(kind,key))");
  return {
    get<K extends keyof Rows>(kind:K,key:string): Rows[K] | undefined {
      const row = db.prepare("SELECT value FROM state WHERE kind=? AND key=?").get(kind,key);
      if (row) return JSON.parse(String(row.value));
    },
    put<K extends keyof Rows>(kind:K,key:string,value:Rows[K]) {
      db.prepare("INSERT OR REPLACE INTO state VALUES(?,?,?)").run(kind,key,JSON.stringify(value));
      return value;
    },
    // A replay can follow a settings change. Only test existence, never return
    // the other application's message ID, UUID or account to the new caller.
    claimedElsewhere(key:string) {
      if (!applications) return false;
      for (const entry of readdirSync(applications,{withFileTypes:true})) {
        if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
        const other = join(applications,entry.name);
        const path = join(other,"channel.sqlite");
        if (other === dir || !existsSync(path)) continue;
        const previous = new DatabaseSync(path,{readOnly:true});
        try {
          if (previous.prepare("SELECT 1 FROM state WHERE kind='send' AND key=?").get(key)) return true;
        } finally { previous.close(); }
      }
      return false;
    },
    cards(): [string,Rows["card"]][] {
      return db.prepare("SELECT key,value FROM state WHERE kind='card'").all().map(r => [String(r.key),JSON.parse(String(r.value))]);
    },
    removeCard(id:string) { db.prepare("DELETE FROM state WHERE kind='card'").run(id); },
    close: () => db.close(),
  };
}
export type Receipts = ReturnType<typeof receipts>;
