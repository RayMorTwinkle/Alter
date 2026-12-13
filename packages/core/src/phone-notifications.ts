import type { NativeNotificationAction, SourceEvent } from "@alter/node-protocol";
import { addNotification, expireOngoingNotifications, Notifications, type Notification } from "./notifications.ts";
import { nodeSourceHandlers } from "./node-source-handlers.ts";
import { ROOT_CONVERSATION_ID, type Tx } from "./runtime.ts";

const silenced = "（已静音）";

function endedRingTitle(title: string) {
  return "来电已结束 · " + title.replace(/^来电：/, "");
}

function ringActions(nodeId: string, muted: boolean): NativeNotificationAction[] {
  return [
    { id: "answer", label: "接听", style: "primary", invoke: { nodeId, pluginId: "phone", tool: "phone_answer" } },
    { id: "hangup", label: "挂断", style: "danger", invoke: { nodeId, pluginId: "phone", tool: "phone_hangup" } },
    { id: "silence", label: muted ? "已静音" : "静音", style: "default", keepOpen: true, disabled: muted, invoke: { nodeId, pluginId: "phone", tool: "phone_silence" } },
  ];
}

function finishRing(notice: Notification) {
  notice.title = notice.expiredTitle ?? endedRingTitle(notice.title);
  notice.ongoing = false;
  notice.dismissed = true;
  notice.status = "read";
  notice.actions = undefined;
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
      else {
        if (!notice.title.endsWith(silenced)) notice.title += silenced;
        notice.actions = ringActions(node, true);
      }
    }
    return true;
  }
  if (item.type === "phone.ringing") {
    // Outbox recovery must not re-ring an old call. The paired node sends ended events in sequence.
    if (!item.ref || at < now - 90_000 || at > now + 30_000) return true;
    const entries = (await tx.doc(Notifications, ROOT_CONVERSATION_ID)).entries;
    const notice = entries.find(n => n.id === ringId);
    if (notice?.dismissed) return true;
    const muted = notice?.title.endsWith(silenced) === true;
    const title = item.title + (muted ? silenced : "");
    const expiredTitle = endedRingTitle(item.title);
    const actions = ringActions(node, muted);
    if (notice) {
      notice.title = title;
      notice.expiredTitle = expiredTitle;
      notice.nodeId = node;
      notice.actions = actions;
      notice.expiresAt = now + 120_000;
    } else {
      await addNotification(tx, {
        id: ringId, at: now, source, nodeId: node, channel: "alter", kind: "notify", level: "now", title,
        expiredTitle, nativePush: true, actions, status: "unread", ongoing: true, expiresAt: now + 120_000,
      });
    }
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
  if (item.type === "sms") {
    // Every non-marketing SMS also reaches each signed-in device; marketing never leaves the phone. It still goes to triage.
    if (at >= now - 86_400_000 && at <= now + 30_000)
      await addNotification(tx, { id: source + "-" + encodeURIComponent(item.id).replaceAll("%", "_"), at: now, source, channel: "alter", kind: "notify",
        level: "now", nativePush: true, nodeId: node, title: item.title, ...(item.body && { body: item.body.slice(0, 280) }), status: "unread" });
    return false;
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
