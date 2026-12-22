import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { expect, it } from "vitest";
import { context, conversationDoc, defineDocFamily, Events } from "@alter/core";
import { config, fakeMail } from "@alter/plugin-mail/test/fake";
import { openMailState, watchInbox } from "@alter/plugin-mail/test/fixture";
import { migrateMail } from "../src/migrate-mail.ts";
import { setup } from "./web-fixture.ts";

const account = JSON.stringify([config.imap.host,config.imap.port,config.address]);
const Cursor = defineDocFamily<{ validity:string; lastUid:number; seen:Record<string,number> },null>({
  kind:"alter.mail-inbox-cursor",family:true,version:1,scope:"session",checkpointWhen:()=>false,
  initial:()=>({validity:"",lastUid:0,seen:{}}),
});

it("rolls back interrupted imports, reconstructs old revisions and never overwrites new progress", async () => {
  const {app,dir} = await setup();
  const Sends = conversationDoc<{receipts:Record<string,{messageId:string;phase:string}>}>("mail-sends",()=>({receipts:{}}));
  await app.main.commit(async tx => {
    Object.assign(await tx.doc(Cursor,account,null),{validity:"11",lastUid:40});
    (await tx.doc(Sends,app.main.id)).receipts["55"] = {messageId:"<pending>",phase:"sending"};
  },context);
  await app.main.commit(async tx => { (await tx.doc(Cursor,account,null)).lastUid++; },context);
  const target = join(dir,"plugins/state/mail");
  const state = openMailState(target);
  const db = new DatabaseSync(join(target,"mail.sqlite"));
  try {
    db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON state WHEN (SELECT count(*) FROM state)>0
      BEGIN SELECT RAISE(ABORT,'simulated crash'); END;`);
    await expect(migrateMail("mail",dir,app)).rejects.toThrow("simulated crash");
    expect(db.prepare("SELECT * FROM state").all()).toEqual([]);
    db.exec("DROP TRIGGER interrupt");
    await migrateMail("mail",dir,app);
    expect(state.get("inbox",account)?.lastUid).toBe(41);
    expect(state.get("send",JSON.stringify(["mail",String(app.main.id),"55"]))?.phase).toBe("sending");
    state.put("inbox",account,{validity:"11",lastUid:42,seen:{}});
    await migrateMail("mail",dir,app);
    expect(state.get("inbox",account)?.lastUid).toBe(42);
    expect(await app.main.commit(async tx => (await tx.doc(Cursor,account,null)).lastUid,context)).toBe(41);
  } finally { db.close();state.close(); }
});

it.each(["attachment","emit"])("reopens after %s before cursor commit, including mail arriving during upgrade", async fault => {
  const first = await setup();
  await first.app.main.commit(async tx => {
    Object.assign(await tx.doc(Cursor,account,null),{validity:"11",lastUid:41});
  },context);
  await first.close();
  const fake = fakeMail();
  const now = new Date();
  fake.inbox.set(41,{uid:41,seq:1,internalDate:now,envelope:{messageId:"<old>"}});
  fake.inbox.set(42,{uid:42,seq:2,internalDate:now,envelope:{messageId:"<new>",subject:"验证码"},
    bodyStructure:{type:"multipart/mixed",childNodes:[{type:"text/plain",part:"2",disposition:"attachment",
      dispositionParameters:{filename:"file.txt"}}]}});
  fake.parts.set("2",Buffer.from("content"));
  for (const interrupt of [true,false]) {
    const { app,dir,close } = await first.reopen();
    await migrateMail("mail",dir,app);
    const state = openMailState(join(dir,"plugins/state/mail"));
    let stopped = false;
    const stop = await watchInbox(config,fake.clients,{...app.events,async emit(event) {
      if (!interrupt || fault === "emit") await app.events.emit({...event,kind:"new-message",untrusted:true});
      if (interrupt) { stopped=true;throw Error("simulated interruption"); }
    }},undefined,undefined,state);
    try {
      await expect.poll(() => interrupt ? stopped : state.get("inbox",account)?.lastUid === 42).toBe(true);
      if (interrupt) expect(state.get("inbox",account)?.lastUid).toBe(41);
      else {
        const entries = async () => (await app.harness.snapshot(Events,app.main.id,context))!.entries;
        expect((await entries()).map(e=>e.ref)).toEqual(["INBOX/11/42"]);
        const other = {...config,address:"second@example.test"};
        const otherAccount = JSON.stringify([other.imap.host,other.imap.port,other.address]);
        state.put("inbox",otherAccount,{validity:"11",lastUid:41,seen:{}});
        const stopOther = await watchInbox(other,fake.clients,{emit:app.events.emit},undefined,undefined,state);
        try { await expect.poll(async () => (await entries()).length).toBe(2); }
        finally { await stopOther(); }
        expect(new Set((await entries()).map(e=>e.deliveryKey)).size).toBe(2);
        const inbox = join(dir,"workspace","inbox");
        expect(await readdir(join(inbox,(await readdir(inbox))[0]!))).toEqual(["file.txt"]);
      }
    } finally { await stop();state.close();await close(); }
  }
});
