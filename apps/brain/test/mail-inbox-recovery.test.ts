import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { expect, it } from "vitest";
import { context, Events } from "@alter/core";
import { config, fakeMail } from "@alter/plugin-mail/test/fake";
import { openMailState, watchInbox } from "@alter/plugin-mail/test/fixture";
import { setup } from "./web-fixture.ts";

const account = JSON.stringify([config.imap.host,config.imap.port,config.address]);

it.each(["attachment","emit"])("delivers once after a crash between %s and the cursor", async fault => {
  const first = await setup();
  await first.close();
  const fake = fakeMail();
  const now = new Date();
  fake.inbox.set(42,{uid:42,seq:1,internalDate:now,envelope:{messageId:"<new>",subject:"hello"},
    bodyStructure:{type:"multipart/mixed",childNodes:[{type:"text/plain",part:"2",disposition:"attachment",
      dispositionParameters:{filename:"file.txt"}}]}});
  fake.parts.set("2",Buffer.from("content"));
  for (const interrupt of [true,false]) {
    const { app,dir,close } = await first.reopen();
    const state = openMailState(join(dir,"plugins/state/mail"));
    if (interrupt) state.put("inbox",account,{validity:"11",lastUid:41,seen:{}});
    let stopped = false;
    const { stop } = watchInbox(config,fake.clients,{...app.events,async emit(event) {
      if (!interrupt || fault === "emit") await app.events.emit({...event,kind:"new-message",untrusted:true});
      if (interrupt) { stopped = true; throw Error("simulated interruption"); }
    }},undefined,undefined,state);
    try {
      await expect.poll(() => interrupt ? stopped : state.get("inbox",account)?.lastUid === 42).toBe(true);
      if (interrupt) expect(state.get("inbox",account)?.lastUid).toBe(41);
      else {
        const events = (await app.harness.snapshot(Events,app.main.id,context))!.entries;
        expect(events.map(e => e.ref)).toEqual(["INBOX/11/42"]);
        const inbox = join(dir,"workspace","inbox");
        expect(await readdir(join(inbox,(await readdir(inbox))[0]!))).toEqual(["file.txt"]);
      }
    } finally { await stop(); state.close(); await close(); }
  }
});
