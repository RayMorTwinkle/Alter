import { answers } from "./answer.ts";
import { upload, retry, processRecord, cleanup } from "./recordings.ts";
import { definePlugin, type Context, type NativeNotificationAction, type SourceEvent } from "@alter/plugin-sdk";
import { phoneId, phoneActions, validPhonePage, type PhoneResource } from "./types.ts";

function ring(nodeId: string, caller: string, muted: boolean, aiRef?: string) {
  const pluginId = phoneId;
  const label = caller + (muted ? "（已静音）" : "");
  const actions: NativeNotificationAction[] = [
    { id: "answer", label: "接听", style: "primary", type: "stream", stream: { nodeId, pluginId, streamId: "audio" } },
    { id: "speaker", label: "在手机上接（免提）", type: "invoke", invoke: { nodeId, pluginId, tool: phoneActions.answer } },
    { id: "hangup", label: "挂断", style: "danger", type: "invoke", invoke: { nodeId, pluginId, tool: phoneActions.hangup } },
    { id: "silence", label: muted ? "已静音" : "静音", keepOpen: true, disabled: muted, type: "invoke",
      invoke: { nodeId, pluginId, tool: phoneActions.silence } },
  ];
  if (aiRef) actions.splice(1, 0, { id: "ai", label: "让 AI 接", style: "primary", keepOpen: true,
    type: "invoke", invoke: { nodeId, pluginId, tool: phoneActions.aiAnswer, args: { ref: aiRef } } });
  return { title: "来电：" + label, expiredTitle: "来电已结束 · " + label, actions, state: { muted, caller, ai: !!aiRef } };
}

async function phoneNotification(notices: Context["notifications"], node: string, event: SourceEvent, now: number) {
  const { item, at } = event;
  const ringId = "ring-" + item.ref;
  if (item.type === "phone.ended") {
    await notices.end(ringId);
    return true;
  }
  if (item.type === "phone.silenced" || item.type === "phone.ringing") {
    const notice = await notices.get(ringId);
    if (notice?.dismissed) return true;
    if (item.type === "phone.silenced") {
      if (notice?.ongoing && typeof notice.state?.caller === "string")
        await notices.publish({ id: ringId, ongoing: true, expiresAt: notice.expiresAt, ...ring(node, notice.state.caller, true, notice.state.ai ? item.ref : undefined) });
      return true;
    }
    if (!item.ref || at < now - 90_000 || at > now + 30_000) return true;
    const view = ring(node, item.title.replace(/^来电：/, ""), notice?.state?.muted === true, item.body === "ai" ? item.ref : undefined);
    await notices.publish({ id: ringId, ongoing: true, expiresAt: notice?.expiresAt ?? now + 120_000, ...view });
    return true;
  }
  if (item.type === "phone.otp" || item.type === "phone.missed") {
    if (at >= now - (item.type === "phone.otp" ? 300_000 : 86_400_000) && at <= now + 30_000) {
      await notices.publish({ id: "message-" + item.id, level: "now",
        title: item.type === "phone.otp" ? `验证码：${item.ref ?? "请查看短信"}` : item.title,
        // OTP is deliberately not appended to the main conversation or the event/triage bus.
        ...(item.type === "phone.otp" && { body: item.title }) });
    }
    return item.type === "phone.otp";
  }
  if (item.type === "sms") {
    // Every non-marketing SMS also reaches each signed-in device; marketing never leaves the phone. It still goes to triage.
    if (at >= now - 86_400_000 && at <= now + 30_000)
      await notices.publish({ id: "message-" + item.id,
        level: "now", title: item.title, ...(item.body && { body: item.body.slice(0, 280) }) });
    return false;
  }
  // Reject unrecognized special event types instead of letting them enter the conversation.
  return item.type?.startsWith("phone.") === true;
}

function page(resource: PhoneResource) {
  return (output: string) => {
    try { return validPhonePage(JSON.parse(output), resource); } catch { return false; }
  };
}

export default definePlugin(() => {
  const { answer, expire, close } = answers();
  return {
    close,
    tasks: { process: processRecord, cleanup, expire },
    nodeRoutes: { upload, answer },
    web: { retry },
    nodeSources: {
      async messages({ event, receivedAt }, ctx) {
        return await phoneNotification(ctx.notifications, ctx.nodeId, event, receivedAt) ? "consume" : "triage";
      },
    },
    validators: {
      sms: page("sms"), calls: page("calls"), contacts: page("contacts"), receipt: output => !!output.trim(),
    },
  };
});
