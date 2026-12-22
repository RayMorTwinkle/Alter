import { randomInt } from "node:crypto";
import { AttachmentTooLarge, externalEventTitle, type Context, type Attachment, type ChannelNotice, type Plugin } from "@alter/plugin-sdk";
import { deliver } from "./delivery.ts";
import type { Receipts } from "./receipts.ts";
import { approvalCards, notificationCard } from "./cards.ts";
import { alterOriginFromRedirect } from "./config.ts";
import { receiveResource } from "./download.ts";
import { openState } from "./state.ts";
import { type FeishuHandlers, type FeishuMessage, type FeishuTransport } from "./transport.ts";

export type FeishuPairing = { paired: true } | { paired: false; code: string; expiresAt: number };
type Options = { dataDir:string; changed?:()=>void; redirectUri?:string; transport: FeishuTransport; db:Receipts; ctx:Context };
const lifetime = 10 * 60_000;

export function surface(options:Options) {
  const {db,ctx,transport} = options;
  const store = openState(options.dataDir);
  const now = ctx.now;
  const alterOrigin = alterOriginFromRedirect(options.redirectUri);
  const attempts = new Map<string, number>();
  let challenge: { code: string; expiresAt: number } | undefined;
  let timer: NodeJS.Timeout | undefined;
  function pairing(): FeishuPairing {
    if (store.value.owner) return { paired: true };
    if (!challenge || challenge.expiresAt <= now()) {
      let code: string;
      do { code = String(randomInt(1_000_000)).padStart(6, "0"); } while (code === challenge?.code);
      challenge = { code, expiresAt: now() + lifetime };
      attempts.clear();
      clearTimeout(timer);
      timer = setTimeout(() => { pairing(); options.changed?.(); }, lifetime).unref();
    }
    return { paired: false, ...challenge };
  }
  const cards = approvalCards(ctx.channel,db,now,store,transport);
  async function receive(message: FeishuMessage) {
    const { id, chatId, chatType, openId, text } = message;
    if (!id || store.value.recent.includes(id)) return;
    const owner = store.value.owner;
    const privateUser = openId && chatId && chatType === "p2p";
    if (!owner && privateUser && message.type === "text") {
      const status = pairing();
      const failures = attempts.get(openId) ?? 0;
      if (!status.paired && failures < 5 && text === status.code) {
        store.remember(id, { openId, chatId });
        options.changed?.();
        clearTimeout(timer);
        challenge = undefined;
        attempts.clear();
        cards.schedule();
        await transport.sendText(chatId, "配对成功");
        pushNotifications();
        return;
      }
      attempts.set(openId, Math.min(5, failures + 1));
    }
    const title = externalEventTitle("飞书", text);
    const event = { source: "feishu", kind: "message", ref: id, at: message.at, untrusted: true as const,
      ...(title && { title }),
      chatId, ...(openId && { contact: openId }), text: text || message.content || `[${message.type}]`, summary: (text || `[${message.type}]`).slice(0, 512) };
    if (privateUser && owner?.openId === openId && owner.chatId === chatId) {
      // Feishu has no read receipt for bots, so a reaction tells the owner this machine got the message.
      transport.react(id, "Get").catch(() => {});
      const receipt = message.parentId && db.get("message",message.parentId);
      const quoted = receipt && receipt.chatId === chatId ? receipt : undefined;
      async function submit(text: string, attachments?: Attachment[]) {
        const result = await ctx.channel.submit({id,text,attachments,chatId,contact:openId,at:message.at,reply:quoted || undefined});
        if (result.error) await transport.sendText(chatId,result.error);
      }
      if ((message.type === "file" || message.type === "image") && transport.download) {
        try {
          const body = JSON.parse(message.content ?? "{}");
          const key = message.type === "image" ? body.image_key : body.file_key;
          if (typeof key !== "string" || !key) throw new Error("缺少附件标识");
          const file = await receiveResource(ctx.attachments, await transport.download(id, key, message.type),
            typeof body.file_name === "string" ? body.file_name : key, message.at, id);
          await submit("", [file]);
        } catch (error) {
          if (!(error instanceof AttachmentTooLarge)) console.warn("Alter Feishu attachment could not be received:", id);
          await transport.sendText(owner.chatId, error instanceof AttachmentTooLarge ? error.message : "飞书附件接收失败，请重试。");
        }
      } else if (message.type !== "text") await transport.sendText(owner.chatId, "目前只支持文字、图片和文件。");
      else if (text) await submit(text);
    } else {
      await ctx.emit({ ...event, author: owner && openId === owner.openId && message.type === "text" ? "user" : "external" });
    }
    store.remember(id);
  }
  let inbox = Promise.resolve();
  let outbox = Promise.resolve();
  let feedbackActions = Promise.resolve();
  let ready = false;
  let notifications:ChannelNotice[] = [];
  let retry:NodeJS.Timeout|undefined;
  const queued = new Set<string>();
  function pushNotifications() {
    const chatId = store.value.owner?.chatId;
    if (stopped || !ready || !chatId) return;
    for (const item of [...notifications].reverse()) {
      if (queued.has(item.id)) continue;
      queued.add(item.id);
      outbox = outbox.then(async () => {
        if (stopped || !notifications.some(n => n.id === item.id)) return;
        if (store.value.notifications?.includes(item.id)) return ctx.channel.delivery(item.id,"delivered");
        await deliver(ctx,db,transport,chatId,item,alterOrigin);
      }).catch(() => {
        if (!stopped) retry ??= setTimeout(() => { retry = undefined; pushNotifications(); },5000).unref();
      }).finally(() => queued.delete(item.id));
    }
  }
  const vote: FeishuHandlers["action"] = async ({ openId, messageId, notificationId, feedback }) => {
    const owner = store.value.owner;
    if (!owner || openId !== owner.openId) return { toast: { type: "error", content: "只有主人可以反馈" } };
    const mismatch = { toast: { type: "error" as const, content: "通知卡片不匹配" } };
    if (!messageId || !notificationId || !feedback) return mismatch;
    const receipt = db.get("message",messageId);
    if (receipt?.chatId !== owner.chatId || !receipt.feedbackCard || receipt.notificationId !== notificationId) return mismatch;
    const item = await ctx.channel.feedback(notificationId,feedback);
    if (!item) return { toast: { type: "info", content: "通知已过期" } };
    if (item) {
      try {
        await transport.updateCard(messageId, notificationCard(item, receipt.feedbackCard === "compact", item.details,alterOrigin,ctx.timeZone));
      }
      catch (error) {
        console.warn("Alter Feishu notification card update failed:", error instanceof Error ? error.message : "unknown error");
        return { toast: { type: "info", content: "反馈已记录，卡片更新失败，可再点一次" } };
      }
    }
    return { toast: { type: "success", content: "已记录反馈" } };
  };
  const actions = new Set<Promise<unknown>>();
  let stopped = false;
  const fileDelivery:NonNullable<Plugin["fileDelivery"]> = async ({file,recipient,taskId}) => {
    const owner = store.value.owner;
    const target = recipient ?? owner?.chatId;
    if (!ready || !target || !transport.sendFile) throw new Error("请先连接飞书机器人并完成配对。");
    const sending = (async () => {
      const id = await transport.sendFile!(target, file.name, file.type, file.content);
      if (id && taskId && owner && (target === owner.chatId || target === owner.openId)) {
        db.put("message",id,{chatId:owner.chatId,taskId});
      }
    })();
    actions.add(sending);
    try { await sending; } finally { actions.delete(sending); }
  };
  async function stop() {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(timer);
    try {
      await Promise.allSettled([inbox, ...actions]);
      await outbox;
      await cards.close();
    } finally { await transport.close(); }
  }
  async function start() {
    pairing();
    await transport.start({
      message(message) {
        if (stopped) return Promise.resolve();
        const next = inbox.then(() => receive(message));
        inbox = next.catch(() => {});
        return next;
      },
      async action(action) {
        if (stopped) return { toast: { type: "error", content: "服务已关闭" } };
        const result = action.notificationId ? feedbackActions.then(() => vote(action)) : cards.action(action);
        if (action.notificationId) feedbackActions = result.then(() => {}, () => {});
        actions.add(result);
        try { return await result; } finally { actions.delete(result); }
      },
    });
    ready = true;
    pushNotifications();
  }
  const channel: NonNullable<Plugin["channel"]> = {
    async notifications(items) { notifications = items; pushNotifications(); },
    async approvals(snapshot) { cards.update(snapshot); },
  };
  return {start,stop,pairing,channel,fileDelivery};
}
