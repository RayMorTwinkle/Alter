import { contractTools, reply, type AlterPlugin } from "@alter/core";
import { createContext, type Manifest, type Json } from "@alter/plugin-sdk";
import manifest from "../alter-plugin.json" with {type:"json"};
import { defaultClients } from "../src/client.ts";
import { mailHandlers, type MailConfig, type MailClients } from "../src/index.ts";
import { openMailState } from "../src/state.ts";
import { startSentReconciliation } from "../src/send.ts";
import { watchInbox, mailWatchSource } from "../src/watch.ts";
export { openMailState };
export type { MailConfig };

export function createMailPlugin(config: MailConfig, clients: MailClients = defaultClients, state = openMailState(config.dataDir)): AlterPlugin {
  const handlers = mailHandlers(config,clients,state);
  const ctx = { ...createContext({pluginId:"mail",nodeId:null},new AbortController().signal,async () => {throw Error("Unexpected RPC");}) };
  Object.assign(ctx,{attachments:undefined});
  const context = (api:{conversationId:unknown;taskId:unknown}) => ({
    ...ctx, callId:JSON.stringify(["mail",String(api.conversationId),String(api.taskId)]),
  });
  return {
    ...contractTools("mail",manifest as unknown as Manifest,name => async (args,api) => {
      const result = await handlers.tools![name]!(args as Record<string,Json>,context(api)) as { text:string;source?:string };
      const text = reply(result.text);
      return result.source ? {...text,details:{untrusted:true,source:result.source}} : text;
    }),
    watchSource:mailWatchSource(config,clients),
    ownMessages: (since,until) => handlers.ownMessages!({since,until},ctx),
    fileDelivery: (file,recipient,api) => handlers.fileDelivery!({file,recipient},context(api)),
    async describe(input) {
      return await handlers.describe!(input as Parameters<NonNullable<typeof handlers.describe>>[0],ctx) as Record<string,string> | undefined;
    },
    async start(host) {
      ctx.attachments = host.attachments!;
      const sent = startSentReconciliation(config,clients,state);
      const inbox = watchInbox(config,clients,host,undefined,undefined,state);
      await Promise.all([sent.ready,inbox.ready]);
      return async () => {await Promise.all([sent.stop(),inbox.stop()]);state.close();};
    },
  };
}
export { watchInbox };
