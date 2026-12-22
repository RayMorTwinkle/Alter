import { mkdtempSync, mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openAttachments } from "@alter/core/attachments";
import { defaultClients } from "@alter/plugin-mail/client";
import { fakeMail, outgoing } from "@alter/plugin-mail/test/fake";
import { openRuntime, type Invoke } from "@alter/plugin-runtime";
import { repository } from "../src/ext-plugins.ts";

const auth = "fake-mail-auth-429";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { while (cleanup.length) await cleanup.pop()!(); }
  finally { vi.restoreAllMocks(); }
});

// Only the network clients are replaced. Load the same manifest and entry as Brain.
function fixture() {
  const fake = fakeMail();
  vi.spyOn(defaultClients,"imap").mockImplementation(fake.clients.imap);
  vi.spyOn(defaultClients,"smtp").mockImplementation(fake.clients.smtp);
  const dir = mkdtempSync(join(tmpdir(),"mail-runtime-"));
  const root = join(dir,"workspace");
  mkdirSync(root);
  const attachments = openAttachments({root:()=>root,dataDir:dir,timeZone:"UTC",now:Date.now});
  const watching = vi.fn(async () => true);
  const receivedAttachments = vi.fn(async () => {});
  const emit = vi.fn(async () => {});
  const runtime = openRuntime(dir,{
    settings: () => ({ALTER_MAIL_ADDRESS:"local@example.invalid",ALTER_MAIL_AUTH_CODE:auth,
      ALTER_MAIL_IMAP:"imap.invalid:993",ALTER_MAIL_SMTP:"smtp.invalid:465"}),
    secrets:()=>({}),changed(){},async notify(){},emit,attachments,
    events:{emit,watching,receivedAttachments},
  });
  const spec = structuredClone(repository.plugins.find(p=>p.manifest.id==="mail")!);
  expect(spec.manifest.resources.timeoutMs).toBe(300000);
  const local = runtime.builtin(spec);
  cleanup.push(async () => {
    await local.close();
    await runtime.close();
    attachments.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const invoke = (call: Invoke,signal = new AbortController().signal) => local.invoke(call,signal,{callId:"test-call"});
  const init = () => invoke({kind:"init",name:"init",args:null});
  const send = (paths:string[] = [],signal?:AbortSignal) =>
    invoke({kind:"tools",name:"send",args:{...outgoing,attachments:paths}},signal);
  return {...fake,root,init,invoke,send,emit,watching,receivedAttachments,resources:spec.manifest.resources};
}

it("reports actionable path and size errors through the host before SMTP claim",async () => {
  const f = fixture();
  await f.init();
  const large = join(f.root,"large.bin");
  writeFileSync(large,"");
  truncateSync(large,25*1024*1024+1);
  await expect(f.send([join(f.root,"missing")])).rejects.toMatchObject({
    message:"附件不存在或不在当前工作区。",code:"invalid",retryable:false,
  });
  await expect(f.send([large])).rejects.toThrow("文件超过 25 MB");
  expect(f.clients.smtp).not.toHaveBeenCalled();
});

it.each(["timeout","abort"])("does not allow a second SMTP attempt after %s during delivery",async mode => {
  const f = fixture();
  await f.init();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  f.clients.smtp.mockImplementationOnce(async () => { started.resolve(); await pending.promise; });
  if (mode === "timeout") f.resources.timeoutMs = 300;
  const result = expect(f.send([],controller.signal)).rejects.toMatchObject({
    message:expect.stringMatching(/Delivery uncertain.*先核实/),retryable:false,
    code:mode === "timeout" ? "timeout" : "revoked",
  });
  await started.promise;
  if (mode === "abort") controller.abort();
  await result;
  pending.resolve();
  await expect(f.send()).rejects.toThrow("Delivery uncertain");
  expect(f.clients.smtp).toHaveBeenCalledTimes(1);
  expect(f.sessions.every(s => !s.append.mock.calls.length)).toBe(true);
});

it("finishes init while IMAP is stuck, logs a safe reason and reconnects",async () => {
  const f = fixture();
  const create = f.clients.imap.getMockImplementation()!;
  const offline = Promise.withResolvers<void>();
  f.clients.imap.mockImplementationOnce(opts => {
    const client = create(opts);
    client.connect.mockImplementationOnce(()=>offline.promise);
    return client;
  });
  const warn = vi.spyOn(console,"warn").mockImplementation(()=>{});
  f.resources.timeoutMs = 300;
  await f.init();
  offline.reject(new Error("ECONNRESET " + auth));
  await expect.poll(()=>f.sessions.at(-1)?.selected,{timeout:3500}).toBe("INBOX");
  expect(JSON.stringify(warn.mock.calls)).toContain("ECONNRESET");
  expect(JSON.stringify(warn.mock.calls)).not.toContain(auth);
});

it("redacts credentials before watching, attachment registration, emit and poll without blocking later UIDs",async () => {
  const f = fixture();
  await f.init();
  await expect.poll(()=>f.sessions[0]?.selected).toBe("INBOX");
  f.parts.set("1",Buffer.from("secret " + auth));
  f.parts.set("2",Buffer.from("attachment"));
  f.inbox.set(1,{uid:1,seq:1,internalDate:new Date(),
    envelope:{messageId:"<first>",subject:"test " + auth,from:[{name:auth,address:"local@example.invalid"}]},
    bodyStructure:{type:"multipart/mixed",childNodes:[{type:"text/plain",part:"1"},
      {type:"text/plain",part:"2",disposition:"attachment",dispositionParameters:{filename:auth+".txt"}}]}});
  f.parts.set("3",Buffer.from("next body"));
  f.inbox.set(2,{uid:2,seq:2,internalDate:new Date(),envelope:{messageId:"<second>",subject:"next"},bodyStructure:{type:"text/plain",part:"3"}});
  f.sessions[0]!.emit("exists");
  await expect.poll(()=>f.emit.mock.calls.length).toBe(2);
  expect(f.emit.mock.calls).toMatchObject([[{ref:"INBOX/11/1",text:expect.stringContaining("secret ＊＊＊")}],[{ref:"INBOX/11/2"}]]);
  expect(f.receivedAttachments).toHaveBeenCalledTimes(1);
  const poll = await f.invoke({kind:"watchSource",name:"poll",args:{where:{channel:"mail"},since:0,until:Date.now()+1000}});
  expect(poll).toHaveLength(2);
  expect(JSON.stringify([poll,f.emit.mock.calls,f.watching.mock.calls,f.receivedAttachments.mock.calls])).not.toContain(auth);
});

it("never starts SMTP if an IMAP lookup finishes after cancellation", async () => {
  const f = fixture();
  await f.init();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<number[]>();
  const create = f.clients.imap.getMockImplementation()!;
  f.clients.imap.mockImplementationOnce(opts => {
    const client = create(opts);
    client.search.mockImplementationOnce(async () => { started.resolve();return pending.promise; });
    return client;
  });
  const result = expect(f.send([],controller.signal)).rejects.toMatchObject({retryable:false});
  await started.promise;
  controller.abort();
  await result;
  pending.resolve([]);
  await expect.poll(()=>f.sessions[1]?.close.mock.calls.length).toBe(1);
  expect(f.clients.smtp).not.toHaveBeenCalled();
});
