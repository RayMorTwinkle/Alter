// One release only. Remove this file and the pre-init hook in the next batch.
// Enumerate keys in the old storage, but always reconstruct document revisions through pi.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { context, conversationDoc, defineDocFamily, type AlterApp, type ConversationId } from "@alter/core";

type Value = string | number | boolean | null | Value[] | { [key:string]:Value };
type Row = Record<string, Value>;
const Sends = conversationDoc<{ receipts: Record<string,Row> }>("mail-sends", () => ({ receipts:{} }));
function family(kind: string) {
  return defineDocFamily<Row,null>({ kind, scope:"session", version:1, family:true, initial:() => ({}), checkpointWhen:() => false });
}
function object(value: unknown): asserts value is Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid mail state");
}
const callId = (conversation: unknown, key: string) => JSON.stringify(["mail",String(conversation),key]);

export async function migrateMail(id: string, dir: string, app: AlterApp) {
  if (id !== "mail" || !existsSync(join(dir,"main.sqlite"))) return;
  const target = join(dir,"plugins","state",id);
  mkdirSync(target,{recursive:true,mode:0o700});
  const db = new DatabaseSync(join(target,"mail.sqlite"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS migrations(name TEXT PRIMARY KEY)");
    if (db.prepare("SELECT 1 FROM migrations WHERE name='pi'").get()) return;
    const old = new DatabaseSync(join(dir,"main.sqlite"),{readOnly:true});
    try {
      const rows = old.prepare(`SELECT kind,key_value,owner_id FROM documents WHERE retired_at IS NULL
        AND kind IN (?,?,?,?)`).all(...["inbox-cursor","sends","sent-checks","draft"].map(s => JSON.stringify("alter.mail-"+s)));
      db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS state(kind TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(kind,key))");
      const insert = db.prepare("INSERT INTO state VALUES(?,?,?)");
      const put = (kind:string,key:string,value:unknown) => insert.run(kind,key,JSON.stringify(value));
      await app.main.commit(async tx => {
        for (const row of rows) {
          const kind = JSON.parse(String(row.kind)), key = JSON.parse(String(row.key_value));
          if (typeof key !== "string") throw new Error("Invalid mail key");
          if (kind === "alter.mail-sends") {
            const { receipts } = await tx.doc(Sends,row.owner_id as ConversationId);
            object(receipts);
            for (const [task,receipt] of Object.entries(receipts)) {
              object(receipt);
              if (typeof receipt.messageId !== "string" || !["ready","sending","accepted","filed"].includes(String(receipt.phase)))
                throw new Error("Invalid send receipt");
              put("send",callId(row.owner_id,task),receipt);
            }
            continue;
          }
          const doc = await tx.doc(family(kind),key,null);
          if (kind === "alter.mail-inbox-cursor") {
            object(doc.seen);
            if (typeof doc.validity !== "string" || !Number.isSafeInteger(doc.lastUid)) throw new Error("Invalid inbox cursor");
            put("inbox",key,doc);
          } else if (kind === "alter.mail-sent-checks") {
            object(doc.checks);
            for (const [messageId,item] of Object.entries(doc.checks)) {
              object(item);
              if (!Number.isSafeInteger(item.conversation) || typeof item.key !== "string") throw new Error("Invalid sent check");
              put("check",JSON.stringify([key,messageId]),{account:key,messageId,key:callId(item.conversation,item.key)});
            }
          } else if (doc.intent !== undefined) {
            object(doc.intent);
            const task = old.prepare("SELECT conversation_id FROM tasks WHERE id=?").get(key);
            // A retired task cannot replay. Keep its intent under an unreachable key.
            put("draft",callId(task?.conversation_id ?? "retired",key),doc.intent);
          }
        }
      },context);
      db.exec("INSERT INTO migrations VALUES('pi'); COMMIT");
    } finally { old.close(); }
  } finally { db.close(); } // Closing rolls back any interrupted import. Never edit the old documents.
}
