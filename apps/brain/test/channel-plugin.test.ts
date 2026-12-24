import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { context, Notifications, submitMessage } from "@alter/core";
import { say, toolCall } from "../../../packages/core/test/fixtures/gateway.ts";
import { installedPlugins } from "../src/plugins.ts";
import { setup } from "./web-fixture.ts";

it("uses a public worker for owner messages, retryable snapshots, feedback and human approval", async () => {
  let plugins!: ReturnType<typeof installedPlugins>;
  const web = await setup(({messages},res) => {
    if (messages.at(-1)?.content?.endsWith("\ncommand")) return toolCall(res,"brain_bash",{command:"echo test"});
    say(res,"ack");
  },false,undefined,Date.now,(app,dir) => plugins = installedPlugins(app,dir,{ALTER_BROWSER:"off"}));
  await web.login();
  const path = join(web.dir,"channel");
  mkdirSync(path);
  writeFileSync(join(path,"index.mjs"),`
    import { definePlugin } from "@alter/plugin-sdk";
    export default definePlugin(() => {
      let pending=[], answered={}, attempts=0;
      return {
        channel:{
          async approvals(snapshot) { ({pending,answered}=snapshot); },
          async notifications(rows,ctx) {
            if (!rows.some(n=>n.id==="feedback")) return;
            if (rows.find(n=>n.id==="feedback").body.length !== 4200000) throw Error("truncated");
            if (++attempts===1) throw Error("lost snapshot");
            await ctx.channel.delivery("feedback","delivered");
          },
        },
        web:{
          async action({body},ctx) {
            if (body.text) await ctx.channel.submit({id:body.id,text:body.text});
            if (body.vote) await ctx.channel.feedback("feedback","useful");
            if (body.answer) await ctx.channel.answer(body.answer,"deny");
            return {status:200,body:{pending,answered,attempts}};
          },
          async callback(input) { return {status:200,body:Object.keys(input)}; }
        }
      };
    });`);
  writeFileSync(join(path,"alter-plugin.json"),JSON.stringify({
    apiVersion:1,id:"chat",name:"Chat",version:"1",description:"Fixture",brain:{entry:"./index.mjs"},channel:true,
    web:[{name:"action",method:"POST",path:"/action"},{name:"callback",method:"GET",path:"/callback",publicCallback:true}],
    resources:{memoryMB:128,timeoutMs:5000,storageKB:8},
  }));
  const ext = plugins.ext!;
  const proposal = await ext.install({path});
  expect(JSON.stringify(proposal)).toContain("代表主人");
  expect(JSON.stringify(proposal)).toContain("/api/ext-chat/callback");
  await ext.action("chat","approve",{sha:proposal.sha});
  expect(await (await fetch(web.base+"/api/ext-chat/callback")).json()).toEqual(["body","query","params"]);
  const action = async (body:object={}) => (await web.post("/api/plugins/ext-chat/action",body)).json();
  await action({text:"command",id:"msg"});
  await action({text:"command",id:"msg"});
  await expect.poll(async () => (await action()).pending?.length).toBe(1);
  const req = (await action()).pending[0];
  await action({answer:req.id});
  await expect.poll(async () => (await action()).answered[req.id]).toBe("deny");
  await web.app.main.commit(async tx=>{
    (await tx.doc(Notifications,web.app.main.id)).entries.unshift({id:"feedback",kind:"message",title:"vote",body:"x".repeat(4200000),
      at:Date.now(),source:"alter",level:"now",status:"unread",askFeedback:true});
  },context);
  const notice = async () => (await web.app.harness.snapshot(Notifications,web.app.main.id,context))?.entries.find(n=>n.id==="feedback");
  await expect.poll(async () => (await notice())?.pushedAt,{timeout:9000}).toBeDefined();
  await action({vote:true});
  expect((await notice())?.feedback).toBe("useful");
  await submitMessage(web.app.main,"command");
  await expect.poll(async () => (await action()).pending.length).toBe(1);
  const other = (await action()).pending[0];
  await ext.action("chat","disable",{});
  expect((await web.post("/api/plugins/ext-chat/action",{})).status).toBe(404);
  expect((await web.post("/api/permissions/"+other.id,{decision:"deny"})).status).toBe(204);
});
