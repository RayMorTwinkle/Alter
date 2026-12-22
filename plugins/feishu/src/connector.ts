import { randomUUID } from "node:crypto";
import { textResult, type Plugin, type Context, type Json } from "@alter/plugin-sdk";
import { retryable, type Receipts } from "./receipts.ts";
import { openAccount } from "./account.ts";
import type { FeishuUserConfig } from "./config.ts";
import { receiveResource } from "./download.ts";
import { timeRange } from "./messages.ts";
import { allItems, sdkUserApi, type FeishuUserApi } from "./user-api.ts";

const disconnected = "飞书账号未连接，请在 Web 设置中连接";
const reply = (text:string,isError=false) => ({...textResult(text),isError});
type Handler = NonNullable<Plugin["tools"]>[string];
function handler<A>(fn:(args:A,ctx:Context)=>Promise<Json>): Handler {
  return (args,ctx) => fn(args as A,ctx);
}
type Page = {page_token?:string; query?:string};
type Range = {start_time?:string|number; end_time?:string|number};

function externalText(rows: object) {
  const text = JSON.stringify(rows).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<external source="feishu">${text}</external>`;
}

export function connector(options: { db:Receipts; config: FeishuUserConfig; dataDir: string; api?: FeishuUserApi; now?: () => number; changed?: () => void }) {
  const db = options.db;
  const api = options.api ?? sdkUserApi(options.config);
  const account = openAccount(options.config, options.dataDir, api, options.now ?? Date.now, options.changed);
  async function read(fetchRows: (token: string) => Promise<object>) {
    try {
      const value = await fetchRows(await userToken());
      return textResult(externalText(value),"feishu");
    } catch (error) { return { ...reply((error as Error).message, true), source:"feishu" }; }
  }
  async function write(send: (token: string) => Promise<string>) {
    try { return reply(await send(await userToken())); }
    catch (error) { return reply((error as Error).message, true); }
  }
  function allChats(token: string) { return allItems(cursor => api.chats(token, cursor)); }
  async function userToken() {
    const token = await account.accessToken();
    if (!token) throw new Error(disconnected);
    return token;
  }
  const plugin: Plugin = {
    async describe({ tool, arguments: { chat_id } }) {
      if ((tool !== "feishu_send" && tool !== "feishu_messages") || typeof chat_id !== "string") return;
      const chat = (await allChats(await userToken())).find(chat => chat.chat_id === chat_id);
      if (chat?.name) return { chat_id, name: chat.name, ...(chat.type && {type:chat.type}) };
    },
    watchSource: {
      async authorize({ chatId }) {
        const token = await userToken();
        if (chatId) await api.messages(token, chatId, { limit: 1 });
        else {
          const checked = new Set<string>();
          for (const chat of await allChats(token)) {
            if (!chat.chat_id || checked.has(chat.type)) continue;
            await api.messages(token, chat.chat_id, { limit: 1 });
            checked.add(chat.type);
          }
        }
      },
      async poll({ where:{chatId}, since, until }) {
        const token = await userToken();
        const ids = chatId ? [chatId] : (await allChats(token)).flatMap(chat => chat.chat_id ? [chat.chat_id] : []);
        const events = [];
        for (const id of ids) events.push(...await api.watchMessages(token, id, since, until));
        return events;
      },
    },
    tools: {
      chats:handler<Page>(args => read(async token => {
          const result = await api.chats(token, args.page_token);
          const query = args.query?.toLowerCase();
          return { ...result, items: result.items.filter(chat => !query || chat.name?.toLowerCase().includes(query)) };
        })),
      messages:handler<Page & Range & {chat_id:string;limit?:number;order?:"asc"|"desc"}>(args => read(token => api.messages(token, args.chat_id, { ...timeRange(args), page_token: args.page_token,
          order: args.order, limit: args.limit }))),
      search:handler<Page & Range & {query:string;chat_id?:string;from?:string}>(args => read(token => api.search(token, { ...args, ...timeRange(args) }))),
      message:handler<{message_id:string}>(args => read(token => api.message(token,args.message_id))),
      download:handler<{message_id:string;file_key:string;type:"image"|"file"}>((args,ctx) => read(async token => {
          const resource = await api.download(token, args.message_id, args.file_key, args.type);
          return receiveResource(ctx.attachments, resource, args.file_key);
        })),
      contacts:handler<Page>(args => read(token => api.contacts(token,args.query,args.page_token))),
      chat_members:handler<Page & {chat_id:string}>(args => read(token => api.members(token,args.chat_id,args.page_token))),
      reply:handler<{message_id:string;text:string;in_thread?:boolean}>(args => write(token => api.reply(token,args.message_id,args.text,args.in_thread))),
      send:handler<{chat_id?:string;open_id?:string;text:string}>(async (args, ctx) => {
          const key = ctx.callId;
          const previous = db.get("send",key);
          if (previous?.messageId) return reply(previous.messageId);
          if (!previous && db.claimedElsewhere(key)) return reply("飞书应用已更换，请先核对原应用的投递状态。",true);
          const delivery = await account.delivery();
          if (!delivery) return reply(disconnected, true);
          const connection = JSON.stringify([options.config.appId, options.config.domain, delivery.connectionId]);
          const now = options.now ?? Date.now;
          const attempt = db.get("send",key) ?? db.put("send",key,{uuid:randomUUID(),at:now(),connection});
          if (attempt.connection !== connection || !retryable(attempt.at,now())) {
            return reply("飞书投递状态不明，请先在聊天记录中核对后再发送。", true);
          }
          try {
            const type = args.chat_id ? "chat_id" : "open_id";
            const id = await api.send(delivery.token, (args.chat_id ?? args.open_id)!, args.text, type, attempt.uuid);
            db.put("send",key,{...attempt,messageId:id});
            return reply(id);
          } catch (error) {
            return reply(`飞书投递未确认，请先核对聊天记录。 ${(error as Error).message}`, true);
          }
        }),
    },
  };
  const { start, callback, status, disconnect } = account;
  return { plugin, watch: account.watch, account: { start, callback, status, disconnect } };
}
