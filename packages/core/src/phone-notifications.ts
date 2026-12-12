import type { SourceEvent } from "@alter/node-protocol";
import { addNotification, Notifications, type Notification } from "./notifications.ts";
import { ROOT_CONVERSATION_ID, type Tx } from "./runtime.ts";

const silenced = "（已静音）";

function finishRing(notice: Notification) {
  notice.title = "来电已结束 · " + notice.title.replace(/^来电：/, "");
  notice.ongoing = false;
  notice.dismissed = true;
  notice.status = "read";
}

export async function answerRings(tx: Tx, node: string) {
  for (const notice of (await tx.doc(Notifications, ROOT_CONVERSATION_ID)).entries) {
    if (notice.ongoing && notice.source === "node-phone-" + node) finishRing(notice);
  }
}

export async function expireRings(tx: Tx, now: number) {
  for (const notice of (await tx.doc(Notifications, ROOT_CONVERSATION_ID)).entries) {
    if (notice.ongoing && notice.source.startsWith("node-phone-") && notice.expiresAt !== undefined && notice.expiresAt <= now)
      finishRing(notice);
  }
}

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
    if (notice) { notice.title = item.title + (notice.title.endsWith(silenced) ? silenced : ""); notice.expiresAt = now + 120_000; }
    else await addNotification(tx, { id: ringId, at: now, source, channel: "alter", kind: "notify", level: "now", title: item.title,
      status: "unread", ongoing: true, expiresAt: now + 120_000 });
    return true;
  }
  if (item.type === "phone.otp" || item.type === "phone.missed") {
    if (at >= now - (item.type === "phone.otp" ? 300_000 : 86_400_000) && at <= now + 30_000) {
      await addNotification(tx, { id: source + "-" + encodeURIComponent(item.id).replaceAll("%", "_"), at: now, source, channel: "alter", kind: "notify", level: "now",
        title: item.type === "phone.otp" ? `验证码：${item.ref ?? "请查看短信"}` : item.title,
        // OTP is deliberately not appended to the main conversation or the event/triage bus.
        ...(item.type === "phone.otp" && { body: item.title }), status: "unread" });
    }
    return item.type === "phone.otp";
  }
  if (item.type === "sms") {
    // Every non-marketing SMS also reaches each signed-in device; marketing never leaves the phone. It still goes to triage.
    if (at >= now - 86_400_000 && at <= now + 30_000)
      await addNotification(tx, { id: source + "-" + encodeURIComponent(item.id).replaceAll("%", "_"), at: now, source, channel: "alter", kind: "notify",
        level: "now", title: item.title, ...(item.body && { body: item.body.slice(0, 280) }), status: "unread" });
    return false;
  }
  // Reject unrecognized special event types instead of letting them enter the conversation.
  return item.type?.startsWith("phone.") === true;
}
