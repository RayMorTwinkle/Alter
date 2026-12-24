import type { ChannelNotice, Context } from "@alter/plugin-sdk";
import { cardUuid, notificationCard } from "./cards.ts";
import { type Receipts, retryable } from "./receipts.ts";
import { MessageRejected, type FeishuTransport } from "./transport.ts";

export async function deliver(ctx:Context, db:Receipts, transport:FeishuTransport, chatId:string,
  item:ChannelNotice, origin?:string) {
  const {id,taskId,heartbeatId} = item;
  const ref = {chatId,notificationId:id,...(taskId && {taskId}),...(heartbeatId && {heartbeatId})};
  const now = ctx.now;
  let intent = db.get("notice",id) ?? db.put("notice",id,{at:now(),uuid:cardUuid(chatId,id),mode:"card"});
  while (!intent.done) {
    if (!retryable(intent.at,now())) {
      if (intent.pushedAt === undefined) return ctx.channel.delivery(id,"unconfirmed");
      break;
    }
    const {mode,uuid} = intent;
    const compact = mode === "compact";
    const card = mode === "card" || compact;
    let messageId: string | void;
    try {
      messageId = card ? await transport.sendCard(chatId,notificationCard(item,compact,item.details,origin,ctx.timeZone),uuid)
        : mode === "markdown" ? await transport.sendMarkdown(chatId,item.body ?? item.title,uuid)
        : await transport.sendText(chatId,item.kind === "message" ? item.body ?? item.title : [item.title,item.body].filter(Boolean).join("\n"),uuid);
    } catch (error) {
      // A timeout or missing message ID is not evidence of rejection. Never switch formats then.
      if (!(error instanceof MessageRejected)) throw error;
      if (compact) break;
      if (mode === "text") return ctx.channel.delivery(id,"unconfirmed");
      const next = mode === "card" && item.kind === "message" ? "markdown" : "text";
      intent = db.put("notice",id,{mode:next,uuid:cardUuid(chatId,id+"/"+next),at:now()});
      continue;
    }
    if (messageId) db.put("message",messageId,{...ref,
      ...(card && item.askFeedback && !item.feedback && {feedbackCard:compact ? "compact" : "full"})});
    const pushedAt = intent.pushedAt ?? now();
    intent = db.put("notice",id,!card && (item.askFeedback || item.feedback || item.details)
      ? {mode:"compact",uuid:cardUuid(chatId,id+"/feedback"),at:now(),pushedAt}
      : {...intent,pushedAt,done:true});
  }
  await ctx.channel.delivery(id,"delivered",intent.pushedAt);
}
