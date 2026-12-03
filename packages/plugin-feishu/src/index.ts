import { randomInt } from "node:crypto";
import { AttachmentTooLarge, Events, context, observeSurface, submitMessage, updateNotification, type AlterApp, type AlterSurface, type FileDelivery, type Notification } from "@alter/core";
import { approvalCards } from "./cards.ts";
import type { FeishuConfig } from "./config.ts";
import { receiveResource } from "./download.ts";
import { openState } from "./state.ts";
import { sdkTransport, type FeishuMessage, type FeishuTransport } from "./transport.ts";

export { createFeishuConnector } from "./connector.ts";
export type { FeishuAccount } from "./account.ts";
export { feishuConfigFromEnv, type FeishuConfig } from "./config.ts";
export type { FeishuHandlers, FeishuMessage, FeishuTransport } from "./transport.ts";
export type FeishuPairing = { paired: true } | { paired: false; code: string; expiresAt: number };
type Options = { dataDir: string; now?: () => number; changed?: () => void } & ({ transport: FeishuTransport } | { config: FeishuConfig });
const lifetime = 10 * 60_000;

export function createFeishuSurface(options: Options): AlterSurface & { pairing(): FeishuPairing; isPaired(): boolean } {
  const store = openState(options.dataDir);
  const now = options.now ?? Date.now;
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
      timer = setTimeout(pairing, lifetime).unref();
      console.log(`Alter Feishu 配对码 ${code}（10 分钟有效）`);
    }
    return { paired: false, ...challenge };
  }
  async function start(app: AlterApp) {
    // A crash after committing an event can precede the receipt file's rename.
    const recorded = new Set((await app.harness.snapshot(Events, app.main.id, context))?.entries
      .filter(event => event.source === "feishu" && event.kind === "message").map(event => event.ref));
    const transport = "transport" in options ? options.transport : sdkTransport(options.config);
    const cards = approvalCards(app, store, transport);
    async function receive(message: FeishuMessage) {
      const { id, chatId, chatType, openId, text } = message;
      if (!id || store.value.recent.includes(id)) return;
      if (recorded.has(id)) {
        store.remember(id);
        recorded.delete(id);
        return;
      }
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
      const event = { source: "feishu", kind: "message", ref: id, at: message.at, untrusted: true as const,
        chatId, ...(openId && { contact: openId }), text: text || message.content || `[${message.type}]`, summary: (text || `[${message.type}]`).slice(0, 512) };
      if (privateUser && owner?.openId === openId) {
        // Feishu has no read receipt for bots, so a reaction tells the owner this machine got the message.
        transport.react(id, "Get").catch(() => {});
        await app.watches.message(event);
        if ((message.type === "file" || message.type === "image") && transport.download) {
          try {
            const submitted = await app.main.commit(tx => tx.submissionByRequest(app.main.id, `feishu-${id}`), context);
            if (submitted) { store.remember(id); return; }
            const body = JSON.parse(message.content ?? "{}");
            const key = message.type === "image" ? body.image_key : body.file_key;
            if (typeof key !== "string" || !key) throw new Error("缺少附件标识");
            const file = await receiveResource(app.attachments, await transport.download(id, key, message.type),
              typeof body.file_name === "string" ? body.file_name : key, message.at);
            await submitMessage(app.main, "", "feishu", `feishu-${id}`, undefined, [file]);
          } catch (error) {
            if (!(error instanceof AttachmentTooLarge)) console.warn("Alter Feishu attachment could not be received:", id, error);
            await transport.sendText(owner.chatId, error instanceof AttachmentTooLarge ? error.message : "飞书附件接收失败，请重试。");
          }
        } else if (message.type !== "text") await transport.sendText(owner.chatId, "目前只支持文字、图片和文件。");
        else if (text) await submitMessage(app.main, text, "feishu", `feishu-${id}`);
      } else {
        await app.events.emit({ ...event, author: owner && openId === owner.openId && message.type === "text" ? "user" : "external" });
        recorded.add(id);
      }
      store.remember(id);
      recorded.delete(id);
    }
    let inbox = Promise.resolve();
    let outbox = Promise.resolve();
    let ready = false;
    let notifications: Notification[] = [];
    const queued = new Set<string>();
    function pushNotifications() {
      const chatId = store.value.owner?.chatId;
      if (!ready || !chatId) return;
      for (const item of [...notifications].reverse()) {
        if ((item.channel !== undefined && item.channel !== "feishu") || item.source === "feedback" || item.kind === "event" || item.level !== "now" || item.status !== "unread" || item.pushedAt !== undefined || queued.has(item.id) || store.value.notifications?.includes(item.id)) continue;
        queued.add(item.id);
        outbox = outbox.then(async () => {
          // Reserve before sending: a crash after Feishu accepts the message must never replay it.
          if (!store.claimNotification(item.id)) return;
          if (item.kind === "message") await transport.sendMarkdown(chatId, item.body ?? item.title);
          else await transport.sendText(chatId, [item.title, item.body].filter(Boolean).join("\n"));
          if (!await updateNotification(app.main, item.id, { pushedAt: now() })) {
            await app.notifications.delivered([item]);
          }
        }).catch((error: unknown) => {
          console.warn("Alter Feishu notification delivery failed:", error instanceof Error ? error.message : "unknown error");
        }).finally(() => queued.delete(item.id));
      }
    }
    const actions = new Set<Promise<unknown>>();
    let stopped = false;
    let observation: Awaited<ReturnType<typeof observeSurface>> | undefined;
    const observe = () => observeSurface(app, event => {
      if (event.event === "notifications") { notifications = event.data; pushNotifications(); }
      if (event.event === "feedback") cards.feedback(event.data);
      if (event.event === "pending") cards.update(event.data);
    });
    const deliver: FileDelivery = async (file, recipient) => {
      const target = recipient ?? store.value.owner?.chatId;
      if (!ready || !target || !transport.sendFile) throw new Error("请先连接飞书机器人并完成配对。");
      const sending = transport.sendFile(target, file.name, file.type, file.content);
      actions.add(sending);
      try { await sending; } finally { actions.delete(sending); }
    };
    async function stop() {
      stopped = true;
      if (app.attachments.deliveries.get("feishu") === deliver) app.attachments.deliveries.delete("feishu");
      observation?.detach();
      clearTimeout(timer);
      try {
        await Promise.allSettled([inbox, ...actions]);
        await outbox;
        await cards.close();
      } finally { await transport.close(); }
    }
    try {
      observation = await observe();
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
          const result = cards.action(action);
          actions.add(result);
          try { return await result; } finally { actions.delete(result); }
        },
      });
      ready = true;
      if (transport.sendFile) app.attachments.deliveries.set("feishu", deliver);
      pushNotifications();
    } catch (error) { await stop(); throw error; }
    return stop;
  }
  return { id: "feishu", label: "飞书", start, pairing, isPaired: () => !!store.value.owner };
}

export { feishuDescription, feishuInstance, feishuGuide } from "./settings.ts";
export { feishuSetupWeb, feishuWeb } from "./web.ts";
