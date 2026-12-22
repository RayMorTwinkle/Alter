import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { context, Notifications, submitMessage } from "@alter/core";
import { transport, WSClient, scopes, type FeishuHandlers } from "@alter/plugin-feishu/test/fixture";
import { say, toolCall } from "../../../packages/core/test/fixtures/gateway.ts";
import { installedPlugins } from "../src/plugins.ts";
import { setup } from "./web-fixture.ts";

afterEach(() => vi.restoreAllMocks());
const hash = createHash("sha256").update("feishu/app").digest("hex");
const env = { ALTER_BROWSER:"off",ALTER_FEISHU_APP_ID:"app",ALTER_FEISHU_APP_SECRET:"offline-secret" };
async function fixture(multiple = false) {
  let plugins!: ReturnType<typeof installedPlugins>;
  let handlers!: FeishuHandlers;
  let now = Date.now();
  const real = globalThis.fetch;
  vi.spyOn(globalThis,"fetch").mockImplementation((input,init) => {
    if (String(input).startsWith("http://127.0.0.1:")) return real(input,init);
    if (String(input).endsWith("/tenant_access_token/internal")) return Promise.resolve(Response.json({code:0,tenant_access_token:"offline"}));
    throw Error("Unexpected remote request");
  });
  vi.spyOn(WSClient.prototype,"start").mockRejectedValue(Error("Real socket forbidden"));
  const sendCard = vi.fn(async (_chat:string,_card:object,uuid:string) => "msg-"+uuid);
  const updateCard = vi.fn(async (_id:string,_card:object) => {});
  const sendText = vi.fn(async () => "text");
  const sendMarkdown = vi.fn(async () => "post");
  vi.spyOn(transport,"sdkTransport").mockReturnValue({
    async download(){return {stream:Readable.from([Buffer.from("fixture")]),disposition:"",mime:"text/plain"};},
    connection:()=>"connected",async start(h){handlers=h;},sendCard,updateCard,sendText,sendMarkdown,async react(){},async close(){},
  });
  let seed = true;
  const web = await setup(({messages},res) => {
    if (messages.at(-1)?.content?.endsWith("\ncommand")) return toolCall(res,"brain_bash",{command:"echo test"});
    say(res,"ack");
  },false,undefined,()=>now,(app,dir)=>{
    if (seed) {
      seed = false;
      const old = join(dir,"feishu-"+hash);
      mkdirSync(old);
      if (multiple) mkdirSync(join(dir,"feishu-"+"a".repeat(64)));
      writeFileSync(join(old,"feishu.json"),JSON.stringify({owner:{openId:"me",chatId:"private"},recent:["old"],notifications:["legacy"]}));
      writeFileSync(join(old,"feishu-user.json"),JSON.stringify({accessToken:"fixture",refreshToken:"fixture",scopes,
        refreshAt:now+86400000,expiresAt:now+86400000}));
    }
    return plugins=installedPlugins(app,dir,env);
  });
  const view = () => plugins.get("feishu").check();
  if (!multiple) expect((await view()).status.state).toBe("ok");
  const push = (id:string) => web.app.main.commit(async tx => {
    (await tx.doc(Notifications,web.app.main.id)).entries.unshift({id,at:now,source:"alter",status:"unread",level:"now",kind:"message",title:id});
  },context);
  return {web,view,push,active:()=>plugins.active("feishu")!.plugin,sendCard,sendText,sendMarkdown,updateCard,handlers:()=>handlers,
    switchApp:()=>plugins.get("feishu").patch({settings:{ALTER_FEISHU_APP_ID:"other"}}),
    advance:()=>{now+=3600000;}};
}
it("fails closed with ambiguous historical identities",async()=>{
  const f=await fixture(true);
  expect((await f.view()).status.state).toBe("error");
  expect(f.handlers()).toBeUndefined();
});
it.each([false,true])("replays a lost acknowledgement with the same UUID only within the window (expired=%s)",async expired=>{
  const f=await fixture();
  const dbFile=join(f.web.dir,"plugins/state/feishu",hash,"channel.sqlite");
  await f.push("legacy");
  await expect.poll(async()=> (await f.web.app.harness.snapshot(Notifications,f.web.app.main.id,context))?.entries[0]?.pushedAt).toBeDefined();
  expect(f.sendCard).not.toHaveBeenCalled();
  f.sendCard.mockRejectedValueOnce(Error("response lost"));
  await f.push("notice");
  await expect.poll(()=>f.sendCard.mock.calls.length).toBe(1);
  await f.web.close();
  const db=new DatabaseSync(dbFile,{readOnly:true});
  const stored=JSON.parse(String(db.prepare("SELECT value FROM state WHERE kind='notice' AND key='notice'").get()?.value));
  db.close();
  expect(stored.uuid).toBe(f.sendCard.mock.calls[0]![2]);
  if(expired) f.advance();
  const next=await f.web.reopen();
  const notice=async()=> (await next.app.harness.snapshot(Notifications,next.app.main.id,context))?.entries.find(n=>n.id==="notice");
  if(expired) {
    await expect.poll(async()=> (await notice())?.delivery).toEqual({channel:"feishu",status:"unconfirmed"});
    expect((await notice())?.pushedAt).toBeUndefined();
    expect(f.sendCard).toHaveBeenCalledTimes(1);
  } else {
    await expect.poll(async()=> (await notice())?.pushedAt).toBeDefined();
    expect(f.sendCard.mock.calls.map(c=>c[2])).toEqual([stored.uuid,stored.uuid]);
  }
  expect(f.sendText).not.toHaveBeenCalled();
  expect(f.sendMarkdown).not.toHaveBeenCalled();
  await f.switchApp();
  const checks=(await f.view()).status.checks!;
  expect(checks.find(c=>c.id==="pairing")?.code?.value).toMatch(/^\d{6}$/);
  expect(checks.find(c=>c.id==="account")?.ok).toBe(false);
});
it("recovers approval sends and applied decisions and rejects another operator",async()=>{
  const f=await fixture();
  f.sendCard.mockRejectedValueOnce(Error("lost response"));
  await submitMessage(f.web.app.main,"command");
  await expect.poll(()=>f.sendCard.mock.calls.length).toBe(1);
  const uuid=f.sendCard.mock.calls[0]![2];
  await f.web.close();
  const second=await f.web.reopen();
  await second.login();
  await expect.poll(()=>f.sendCard.mock.calls.length).toBe(2);
  expect(f.sendCard.mock.calls[1]![2]).toBe(uuid);
  const requestId=(await second.state()).pending[0]!.id;
  const op={messageId:"msg-"+uuid,requestId,decision:"deny" as const};
  expect((await f.handlers().action({...op,openId:"other"})).toast.type).toBe("error");
  f.updateCard.mockRejectedValue(Error("offline"));
  expect((await f.handlers().action({...op,openId:"me"})).toast.type).toBe("success");
  await expect.poll(()=>f.updateCard.mock.calls.length).toBeGreaterThan(0);
  await second.close();
  f.updateCard.mockClear().mockResolvedValue(undefined);
  await f.web.reopen();
  await expect.poll(()=>JSON.stringify(f.updateCard.mock.calls)).toContain("已拒绝");
});

it("routes only authenticated private messages through the live channel and keeps old receipts", async () => {
  const f = await fixture();
  await f.web.login();
  const message = {chatType:"p2p",chatId:"private",openId:"me",type:"text",text:"ignored",at:Date.now()};
  await f.handlers().message({...message,id:"old"});
  await f.handlers().message({...message,id:"stranger",openId:"other"});
  await f.handlers().message({...message,id:"file",type:"file",text:"",content:JSON.stringify({file_name:"note.txt",file_key:"key"})});
  await f.web.app.main.waitForIdle(context);
  const inputs = (await f.web.state()).timeline.filter(row=>row.kind==="user");
  expect(inputs).toHaveLength(1);
  expect(JSON.stringify(inputs)).toContain("note.txt");
  expect(f.sendText).not.toHaveBeenCalled();
  const start = await fetch(f.web.base+"/api/plugins/feishu/oauth/start",{redirect:"manual",headers:{cookie:f.web.sessionCookie()}});
  expect(start.status).toBe(302);
  expect(new URL(start.headers.get("location")!).searchParams.get("redirect_uri")).toBe(f.web.base+"/api/feishu/oauth/callback");
  expect((await fetch(f.web.base+"/api/feishu/oauth/callback?state=wrong&code=fake")).status).toBe(400);
});

it("does not replay another application's send intent or reveal its receipt",async()=>{
  const f=await fixture();
  const db=new DatabaseSync(join(f.web.dir,"plugins/state/feishu",hash,"channel.sqlite"));
  try {
    db.prepare("INSERT INTO state VALUES('send',?,?)").run(JSON.stringify(["feishu","1","23"]),
      JSON.stringify({uuid:"uuid",at:Date.now(),connection:"old",messageId:"private-receipt"}));
  } finally { db.close(); }
  await f.switchApp();
  const send=f.active().tools.find(t=>t.name==="feishu_send")!;
  const result=await send.execute({chat_id:"oc_fixture",text:"hello"},
    {conversationId:1,taskId:23} as unknown as Parameters<typeof send.execute>[1],context);
  expect(result).toMatchObject({isError:true,output:[{text:expect.stringContaining("应用已更换")}]});
  expect(JSON.stringify(result)).not.toContain("private-receipt");
});
