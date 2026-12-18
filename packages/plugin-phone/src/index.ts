import type { NativeNotificationAction, SourceEvent } from "@alter/node-protocol";
import type { NodeSourceHandler, PluginNotifications } from "@alter/core";
import { phoneActions, emptyPhoneAction, validPhonePage, type PhoneOperation } from "./types.ts";

function ring(nodeId: string, caller: string, muted: boolean, aiRef?: string) {
  const pluginId = "phone";
  const label = caller + (muted ? "（已静音）" : "");
  const actions: NativeNotificationAction[] = [
    { id: "answer", label: "接听", style: "primary", type: "stream", stream: { nodeId, pluginId, streamId: "audio" } },
    { id: "speaker", label: "在手机上接（免提）", type: "invoke", invoke: { nodeId, pluginId, tool: phoneActions.answer } },
    { id: "hangup", label: "挂断", style: "danger", type: "invoke", invoke: { nodeId, pluginId, tool: phoneActions.hangup } },
    { id: "silence", label: muted ? "已静音" : "静音", keepOpen: true, disabled: muted, type: "invoke",
      invoke: { nodeId, pluginId, tool: phoneActions.silence } },
  ];
  if (aiRef) actions.splice(1, 0, { id: "ai", label: "让 AI 接", style: "primary", keepOpen: true,
    type: "invoke", invoke: { nodeId, pluginId, tool: "phone_ai_answer", args: { ref: aiRef } } });
  return { title: "来电：" + label, expiredTitle: "来电已结束 · " + label, actions, state: { muted, caller, ai: !!aiRef } };
}

async function phoneNotification(notices: PluginNotifications, node: string, event: SourceEvent, now: number) {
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

export const phoneSource: NodeSourceHandler = {
  id: "phone",
  hostCapabilities: [
    { capability: "notify", purpose: "推送短信、验证码和未接来电" },
    { capability: "notify.live", purpose: "显示来电和接听、静音、挂断操作" },
    { capability: "stream", purpose: "远程接听时双向传输通话音频" },
    { capability: "speech.asr", purpose: "在线转写录音及 AI 代接来电语音" },
    { capability: "model", purpose: "生成代接回答和通话总结，提取待办" },
    { capability: "speech.tts", purpose: "合成 AI 代接开场白及逐轮回答" },
    { capability: "agent", purpose: "派发无工具任务整理代接要点和待办。此授权允许插件自主使用工具，后果由安装者承担。" },
    { capability: "sync", purpose: "同步最近一条录音的记录 ID 和处理状态，不含号码、音频、转写或总结" },
  ],
  defaultGrants: ["notify", "notify.live", "stream", "speech.asr", "speech.tts", "model"],
  match: source => source.adapterId === "phone" && source.id === "phone-messages",
  bypassDisabled: true,
  handle: phoneNotification,
  toolAdapter(tool) {
    for (const resource of ["sms", "calls", "contacts"] as const) {
      if (tool === "phone_" + resource) return {
        caller: "adapter", effect: "read", allowErroredPlugin: true,
        validOutput(output) {
          try { return validPhonePage(JSON.parse(output), resource); } catch { return false; }
        },
      };
    }
    if (tool === "phone_ai_answer" || tool === "phone_takeover") return {
      caller: "user", effect: "irreversible", allowErroredPlugin: true, validOutput: output => !!output.trim(),
    };
    const op = (Object.keys(phoneActions) as PhoneOperation[]).find(key => phoneActions[key] === tool);
    if (!op) return;
    return {
      caller: emptyPhoneAction(op) ? "user" : "adapter",
      effect: "irreversible", allowErroredPlugin: true,
      validOutput: output => !!output.trim(),
      errorSuffix: op === "sms" ? " 请先核对手机短信，勿自动重发。" : undefined,
    };
  },
};
export { openRecordings } from "./recordings.ts";
