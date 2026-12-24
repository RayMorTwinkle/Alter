import { openAttachments } from "@alter/core/attachments";
import { readFileSync, mkdirSync } from "node:fs";
import { contractTools, openChannel, reply, TaskIdentity, type AlterApp, type AlterPlugin } from "@alter/core";
import { createContext, type Manifest, type Context, type Json } from "@alter/plugin-sdk";
import { connector } from "../src/connector.ts";
import { surface } from "../src/surface.ts";
import type { FeishuTransport } from "../src/transport.ts";
import { receipts } from "../src/receipts.ts";
export type { FeishuPairing } from "../src/surface.ts";
export type { FeishuTransport, FeishuHandlers, FeishuMessage } from "../src/transport.ts";
export { feishuConfigFromEnv } from "../src/config.ts";
export { feishuGuide } from "../src/settings.ts";
export { oauth } from "../src/web.ts";

const manifest:Manifest = JSON.parse(readFileSync(new URL("../alter-plugin.json",import.meta.url),"utf8"));
export const feishuDescription = {id:"feishu",name:"飞书",settings:manifest.settings!,
  provides:{channels:["feishu"],capabilities:["feishu"],sources:["feishu"]}};

export function createFeishuConnector(options:Omit<Parameters<typeof connector>[0],"db">) {
  mkdirSync(options.dataDir,{recursive:true});
  const user = connector({...options,db:receipts(options.dataDir)});
  const ctx:Context = {...createContext({pluginId:"feishu",nodeId:null},new AbortController().signal,async()=>{}),attachments:openAttachments({root:()=>options.dataDir,now:options.now ?? Date.now,timeZone:"UTC"})};
  const bindings = contractTools("feishu",manifest,name => async (args,api) => {
    const result = await user.plugin.tools![name]!(args as Record<string,Json>,{...ctx,callId:String(api.taskId)}) as {text:string;isError?:boolean;source?:string};
    return {...reply(result.text,result.isError),...(result.source && {details:{source:result.source,untrusted:true}})};
  });
  const plugin:AlterPlugin = {...bindings,start:user.watch,
    async describe(input) { return await user.plugin.describe!({...input,arguments:input.arguments as Record<string,Json>},ctx) as Record<string,string>; },
    watchSource:{
      authorize:where=>user.plugin.watchSource!.authorize(where,ctx),
      async poll(where,since,until) {
        const rows = await user.plugin.watchSource!.poll({where,since,until},ctx);
        return rows.map(r => ({...r,kind:"message",untrusted:true as const}));
      },
    }};
  return {plugin,account:user.account};
}

export function createFeishuSurface(options:{dataDir:string;transport:FeishuTransport;now?:()=>number;redirectUri?:string}) {
  let bot:ReturnType<typeof surface>;
  return {pairing:()=>bot.pairing(), async start(app:AlterApp) {
    const db = receipts(options.dataDir);
    const host = await openChannel(app,"feishu","飞书",async ({name,args})=>bot.channel[name](args as never,ctx));
    const ctx:Context = {...createContext({pluginId:"feishu",nodeId:null,now:options.now,timeZone:app.timeZone},
      new AbortController().signal,(method,p)=>host.request(method,p)),attachments:app.attachments,
      emit:event=>app.events.emit({...event,kind:"message",untrusted:true})};
    bot = surface({...options,ctx,db});
    await bot.start();
    host.start();
    if (options.transport.sendFile) app.attachments.deliveries.set("feishu",async (file,recipient,api,c)=>{
      const taskId = (await api.snapshot(TaskIdentity,api.conversationId,c))?.taskId;
      await bot.fileDelivery({file,recipient,taskId},ctx);
    });
    return async () => {host.close(); await bot.stop(); db.close();};
  }};
}

export * as transport from "../src/transport.ts";
export { WSClient } from "@larksuiteoapi/node-sdk";
export { scopes } from "../src/account.ts";
