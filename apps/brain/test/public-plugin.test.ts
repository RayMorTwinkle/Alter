import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { context, Events } from "@alter/core";
import { installedPlugins } from "../src/plugins.ts";
import { setup } from "./web-fixture.ts";

it("keeps a distant reminder across restarts, failed initialization and disable until an actual deletion", async () => {
  let plugins!: ReturnType<typeof installedPlugins>;
  const first = await setup(undefined,false,undefined,Date.now,(app,dir) =>
    plugins = installedPlugins(app,dir,{ ALTER_BROWSER: "off" }));
  const start = new Date(Date.now() + 365 * 86400000).toISOString();
  async function invoke(name: string, args: object) {
    const tool = plugins.active("calendar")!.plugin.tools.find(t => t.name === "calendar_" + name)!;
    const result = await tool.execute(args,{ conversationId: 1, taskId: 42 } as unknown as Parameters<typeof tool.execute>[1],context);
    if (!("output" in result) || result.output?.[0]?.type !== "text") throw Error("Missing tool result");
    return JSON.parse(result.output[0].text);
  }
  const args = { title: "一年以后", start };
  const { event } = await invoke("create",args);
  const id = await first.app.schedules.create({ type: "wake", brief: "提醒", trigger: { kind: "event", eventId: event.id, anchor: "start", offsetMinutes: 0 } });
  await first.close();
  const second = await first.reopen();
  const next = async (web: typeof second) => (await web.app.schedules.list()).find(e => e.id === id)?.nextAt;
  expect(await next(second)).toBe(Date.parse(start));
  expect((await invoke("create",args)).event.id).toBe(event.id);
  expect(await invoke("list",{ from: start })).toHaveLength(1);
  await plugins.get("calendar").patch({ enabled: false });
  expect(await next(second)).toBe(Date.parse(start));
  await second.close();
  const db = join(first.dir,"plugins/state/calendar/calendar.sqlite");
  renameSync(db,db + ".saved");
  mkdirSync(db);
  const third = await first.reopen();
  expect(await next(third)).toBe(Date.parse(start));
  expect((await plugins.get("calendar").patch({ enabled: true })).status.state).toBe("error");
  expect(await next(third)).toBe(Date.parse(start));
  await third.close();
  renameSync(db,db + ".invalid");
  renameSync(db + ".saved",db);
  const fourth = await first.reopen();
  expect(await next(fourth)).toBe(Date.parse(start));
  await invoke("delete",{ id: event.id });
  await expect.poll(() => next(fourth)).toBeUndefined();
});

it("runs settings, status, sources, agenda, approval metadata and a command in a public SDK worker", async () => {
  let plugins!: ReturnType<typeof installedPlugins>;
  const web = await setup(undefined,false,undefined,Date.now,(app,dir) =>
    plugins = installedPlugins(app,dir,{ ALTER_BROWSER: "off" }));
  await web.login();
  const path = join(web.dir,"worker");
  mkdirSync(path);
  mkdirSync(join(path,"skills","planner"),{ recursive: true });
  writeFileSync(join(path,"skills","planner","SKILL.md"),"---\nname: planner\ndescription: Plan the day\n---\n# Plan\n");
  const start = Date.now() + 3600000;
  writeFileSync(join(path,"index.mjs"),`
    import { definePlugin } from "@alter/plugin-sdk";
    import { calendarTime } from "@alter/plugin-sdk/calendar-time";
    import { localDay } from "@alter/plugin-sdk/poller";
    export default definePlugin(() => ({
      async init(ctx) {
        if (!ctx.dataDir || !calendarTime(ctx.timeZone) || !localDay(ctx.now(),ctx.timeZone)) throw Error("Bad context");
        const name = ctx.settings.LABEL;
        await ctx.publishSources([{id:"daily", name, enabled:true, status:{}}]);
        await ctx.publishAgenda([{id:"session", title:name, start:${start}, end:${start+60000}, allDay:false}]);
      },
      check(ctx) { return { state:"ok", detail:ctx.settings.LABEL }; },
      describe(input,ctx) { return { title:ctx.settings.LABEL }; },
      tools:{ read(args,ctx) { return ctx.settings.LABEL; } }
    }));`);
  writeFileSync(join(path,"alter-plugin.json"),JSON.stringify({
    apiVersion:1, id:"planner", name:"Planner", version:"1", description:"Fixture", brain:{entry:"./index.mjs"},
    skills:["planner"], command:{name:"plan",description:"Plan"}, describe:true, agenda:true, dynamicSources:true,
    settings:[{key:"LABEL",label:"Name",help:"Display name",required:true,type:"text",default:"First"},
      {key:"KEY",label:"Key",help:"Test value",required:false,type:"secret"}],
    tools:[{name:"read",effect:"read",description:"Read",inputSchema:{type:"object"}}],
    resources:{memoryMB:128,timeoutMs:3000,storageKB:8},
  }));
  const ext = plugins.ext!;
  const {sha} = await ext.install({path});
  await ext.action("planner","approve",{sha});
  expect((await web.read("/api/skills/planner")).status).toBe(200);
  const view = plugins.get("ext-planner");
  expect((await view.check()).status).toMatchObject({state:"ok",detail:"First"});
  const updated = await view.patch({settings:{LABEL:"Second",KEY:"offline-private-test"}});
  expect(updated.status.detail).toBe("Second");
  expect(updated.values.KEY).toEqual({set:true});
  expect(JSON.stringify(updated)).not.toContain("offline-private-test");
  expect(await (await web.read("/api/sources")).json()).toContainEqual(expect.objectContaining({name:"Second"}));
  expect(await (await web.read("/api/calendar")).json()).toMatchObject({events:[{title:"Second"}]});
  const caps = web.app.capabilities;
  expect(caps.toolActions.has("ext-planner_read")).toBe(true);
  expect((await web.app.main.commit(tx => caps.commands.get("plan")!.subcommands(tx),context)).map(s => s.tool)).toEqual(["ext-planner_read"]);
  expect(await caps.describe({tool:"ext-planner_read",arguments:{}},{} as Parameters<typeof caps.describe>[1])).toEqual({title:"Second"});
  const reminder = await web.app.schedules.create({type:"wake",brief:"Start",trigger:{kind:"event",eventId:"session",anchor:"start",offsetMinutes:0}});
  const index = ext.snapshots.agenda("ext-planner");
  const old = index.scheduleEvents.get("session");
  const publish = (items: unknown[]) => ext.snapshots.publish("ext-planner","agenda",items);
  expect(() => publish([old,old])).toThrow();
  expect(() => publish(Array(10001).fill(old))).toThrow();
  expect(() => publish([{ ...old, title:"x".repeat(3 * 1024 * 1024) }])).toThrow();
  await expect(ext.snapshots.initialize("ext-planner",async () => {
    publish([]);
    throw Error("startup failed");
  })).rejects.toThrow("startup failed");
  expect(index.scheduleEvents.get("session")).toEqual(old);
  expect((await web.app.schedules.list()).find(e => e.id === reminder)?.nextAt).toBe(start);
  await ext.action("planner","disable",{});
  expect((await web.read("/api/skills/planner")).status).toBe(404);
  expect((await web.app.schedules.list()).find(e => e.id === reminder)?.nextAt).toBe(start);
});

it("runs watch, own messages, delivery and declared events through the worker transport", async () => {
  let plugins!: ReturnType<typeof installedPlugins>;
  const web = await setup(undefined,false,undefined,Date.now,(app,dir) =>
    plugins = installedPlugins(app,dir,{ ALTER_BROWSER:"off" }));
  const path = join(web.dir,"worker-messages");
  mkdirSync(path);
  writeFileSync(join(path,"index.mjs"),`
    import { definePlugin } from "@alter/plugin-sdk";
    export default definePlugin(() => {
      const row = {source:"ext-post",ref:"inbox/1",at:1,summary:"Hello"};
      let text;
      return {
        async init(ctx) {
          let refused = false;
          try { await ctx.emit({...row,source:"mail"}); } catch { refused = true; }
          if (!refused) throw Error("Foreign source allowed");
          await ctx.emit(row);
          await ctx.emit(row);
        },
        watchSource: {
          async authorize(where) { if (where.channel !== row.source) throw Error("wrong channel"); },
          async poll({where},ctx) { await ctx.watching(row); return [{...row,contact:where.contact}]; },
        },
        async fileDelivery({file,recipient},ctx) {
          const saved = await ctx.attachments.receive({source:ctx.pluginId,name:file.name,idempotencyKey:"1",
            bytes:(async function*(){for(let i=0;i<file.content.length;i+=4096) yield file.content.subarray(i,i+4096);})()});
          const read = await ctx.attachments.read(saved.path);
          if (!file.content.equals(read.content)) throw Error("Bytes differ");
          text = recipient + "/" + read.content.length + "/" + saved.name;
        },
        async ownMessages() { return [{id:"sent",text,at:2}]; },
      };
    });`);
  writeFileSync(join(path,"alter-plugin.json"),JSON.stringify({
    apiVersion:1,id:"post",name:"Post",version:"1",description:"Fixture",brain:{entry:"./index.mjs"},
    eventSources:["ext-post"],watchSource:true,ownMessages:true,fileDelivery:true,attachments:true,
    resources:{memoryMB:128,timeoutMs:10000,storageKB:8},
  }));
  const ext = plugins.ext!;
  const spy = vi.spyOn(web.app,"replacePlugin");
  const {sha} = await ext.install({path});
  await ext.action("post","approve",{sha});
  const plugin = spy.mock.calls.find(([id]) => id === "ext-post")?.[1]!;
  const where = {channel:"ext-post", contact:"reader"};
  await plugin.watchSource!.authorize(where);
  expect(await plugin.watchSource!.poll(where,0,10)).toMatchObject([{contact:"reader",untrusted:true}]);
  const file = {name:"message.bin",type:"application/octet-stream",content:Buffer.alloc(5*1024*1024,17)};
  for (let i=0;i<2;i++) await plugin.fileDelivery!(file,"reader",
    {conversationId:1,taskId:2} as Parameters<NonNullable<typeof plugin.fileDelivery>>[2],context);
  expect(await plugin.ownMessages!(0,10)).toEqual([{id:"sent",text:"reader/5242880/message.bin",at:2}]);
  const events = await web.app.harness.snapshot(Events,web.app.main.id,context);
  expect(events?.entries.map(r => r.source)).toEqual(["ext-post"]);
});
