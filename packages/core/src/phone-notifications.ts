import type { SourceEvent } from "@alter/node-protocol";
import { addNotification, expireOngoingNotifications, Notifications, type Notification } from "./notifications.ts";
import { nodeSourceHandlers } from "./node-source-handlers.ts";
import { ROOT_CONVERSATION_ID, type Tx } from "./runtime.ts";

const silenced = "（已静音）";

function endedRingTitle(title: string) {
  return "来电已结束 · " + title.replace(/^来电：/, "");
}

function finishRing(notice: Notification) {
  notice.title = notice.expiredTitle ?? endedRingTitle(notice.title);
  notice.ongoing = false;
  notice.dismissed = true;
  notice.status = "read";
}

export const expireRings = expireOngoingNotifications;

/** Returns true for notification-only events, false when the item also belongs in triage. */
export async function phoneNotification(tx: Tx, node: string, event: SourceEvent, now: number) {
  const { item, at } = event;
  const source = "node-phone-" + node;
  const ringId = source + "-ring-" + item.ref;
  if (item.type === "phone.ended" || item.type === "phone.silenced") {
    const entries = (await tx.doc(Notifications, ROOT_CONVERSATION_ID)).entries;
    const notice = entries.find(n => n.id === ringId);
    if (notice?.ongoing && !notice.dismissed) {
      if (item.type === "phone.ended") finishRing(notice);
      else if (!notice.title.endsWith(silenced)) notice.title += silenced;
    }
    return true;
  }
  if (item.type === "phone.ringing") {
    // Outbox recovery must not re-ring an old call. The paired node sends ended events in sequence.
    if (!item.ref || at < now - 90_000 || at > now + 30_000) return true;
    const entries = (await tx.doc(Notifications, ROOT_CONVERSATION_ID)).entries;
    const notice = entries.find(n => n.id === ringId);
    if (notice?.dismissed) return true;
    const title = item.title + (notice?.title.endsWith(silenced) ? silenced : "");
    const expiredTitle = endedRingTitle(item.title);
    if (notice) { notice.title = title; notice.expiredTitle = expiredTitle; notice.expiresAt = now + 120_000; }
    else await addNotification(tx, { id: ringId, at: now, source, channel: "alter", kind: "notify", level: "now", title,
      expiredTitle, nativePush: true, status: "unread", ongoing: true, expiresAt: now + 120_000 });
    return true;
  }
  if (item.type === "phone.otp" || item.type === "phone.missed") {
    if (at >= now - (item.type === "phone.otp" ? 300_000 : 86_400_000) && at <= now + 30_000) {
      await addNotification(tx, { id: source + "-" + encodeURIComponent(item.id).replaceAll("%", "_"), at: now, source, channel: "alter", kind: "notify", level: "now",
        title: item.type === "phone.otp" ? `验证码：${item.ref ?? "请查看短信"}` : item.title,
        nativePush: true,
        // OTP is deliberately not appended to the main conversation or the event/triage bus.
        ...(item.type === "phone.otp" && { body: item.title }), status: "unread" });
    }
    return item.type === "phone.otp";
  }
  // Reject unrecognized special event types instead of letting them enter the conversation.
  return item.type?.startsWith("phone.") === true;
}

nodeSourceHandlers.register({
  id: "phone",
  match: source => source.adapterId === "phone" && source.id === "phone-messages",
  bypassDisabled: true,
  handle: (tx, nodeId, event, receivedAt) => phoneNotification(tx, nodeId, event, receivedAt),
});
