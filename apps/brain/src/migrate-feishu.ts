// One release only. Delete this importer and its call after the channel rollout.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PluginConfigError, context, conversationDoc, defineDocFamily, type AlterApp } from "@alter/core";

function family(kind:string) {
  return defineDocFamily<{receipt?:{chatId:string};attempt?:{uuid:string;at:number;connection:string}},null>({kind,scope:"session",version:1,family:true,
    initial:()=>({}),checkpointWhen:()=>false});
}
const cards = conversationDoc<{byId:Record<string,{messageId:string}>}>("feishu-cards",()=>({byId:{}}));

export async function migrateFeishu(id:string, dir:string, app:AlterApp) {
  if (id !== "feishu") return;
  const root = join(dir,"plugins","state",id);
  const apps = readdirSync(dir,{withFileTypes:true}).filter(f => f.isDirectory() && /^feishu-[0-9a-f]{64}$/.test(f.name));
  if (apps.length > 1) throw new PluginConfigError("发现多个历史飞书应用目录，无法安全归属消息和审批回执。旧数据已保留。");
  if (!apps.length) return;
  const source = join(dir,apps[0]!.name);
  const target = join(root,apps[0]!.name.slice(7));
  if (existsSync(join(target,"channel.sqlite"))) return;
  mkdirSync(root,{recursive:true,mode:0o700});
  const temp = mkdtempSync(join(root,".import-"));
  try {
    for (const file of ["feishu.json","feishu-user.json"]) {
      if (existsSync(join(source,file))) copyFileSync(join(source,file),join(temp,file));
    }
    const db = new DatabaseSync(join(temp,"channel.sqlite"));
    try {
      db.exec("CREATE TABLE state(kind TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(kind,key))");
      const put = db.prepare("INSERT INTO state VALUES(?,?,?)");
      const old = new DatabaseSync(join(dir,"main.sqlite"),{readOnly:true});
      try {
        const rows = old.prepare("SELECT kind,key_value FROM documents WHERE retired_at IS NULL AND kind IN (?,?)")
          .all(JSON.stringify("alter.feishu-send"),JSON.stringify("alter.feishu-message"));
        await app.main.commit(async tx => {
          for (const row of rows) {
            const kind = JSON.parse(String(row.kind)), key = JSON.parse(String(row.key_value));
            if (typeof key !== "string") throw Error("Invalid receipt key");
            const doc = await tx.doc(family(kind),key,null);
            if (kind === "alter.feishu-message") {
              if (!doc.receipt) continue;
              if (typeof doc.receipt.chatId !== "string") throw Error("Invalid message receipt");
              put.run("message",key,JSON.stringify(doc.receipt));
            } else if (doc.attempt) {
              if (typeof doc.attempt.uuid !== "string" || typeof doc.attempt.connection !== "string" ||
                !Number.isFinite(doc.attempt.at)) throw Error("Invalid send intent");
              const task = old.prepare("SELECT conversation_id FROM tasks WHERE id=?").get(key);
              put.run("send",JSON.stringify([id,String(task?.conversation_id ?? "retired"),key]),JSON.stringify(doc.attempt));
            }
          }
          for (const [key,receipt] of Object.entries((await tx.doc(cards,app.main.id)).byId)) {
            if (!receipt.messageId) throw Error("Invalid approval receipt");
            put.run("card",key,JSON.stringify(receipt));
          }
        },context);
      } finally { old.close(); }
    } finally { db.close(); }
    renameSync(temp,target);
  } finally { rmSync(temp,{recursive:true,force:true}); }
}
