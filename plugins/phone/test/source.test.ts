import { expect, it } from "vitest";
import type { Notification, PluginNotifications } from "@alter/core";
import type { NodeContext } from "@alter/plugin-sdk";
import create from "../src/index.ts";

it("declares the stream and local controls and derives both titles from state", async () => {
  const now = 123_456;
  const entries = new Map<string, Notification>();
  const notices: PluginNotifications = {
    async get(id) { return entries.get(id); },
    async publish(item) {
      entries.set(item.id, { source: "test", kind: "notify", at: now, status: "unread", level: "now", ...item });
    },
    async end(id) { entries.delete(id); },
  };
  const handler = create().nodeSources!.messages!;
  function send(seq: number, type: string, title: string) {
    return handler({ event: { type: "source.event", seq, sourceId: "phone-messages", at: now + seq,
      item: { id: String(seq), title, type, ref: "r" } }, receivedAt: now + seq }, { notifications: notices, nodeId: "n" } as NodeContext);
  }
  await send(1, "phone.ringing", "来电：未知（已静音）");
  const ring = () => entries.get("ring-r")!;
  expect(ring().state?.muted).toBe(false);
  expect(ring().actions).toMatchObject([
    { type: "stream", stream: { pluginId: "phone", streamId: "audio", nodeId: "n" } },
    { type: "invoke", invoke: { tool: "phone_answer" } },
    { type: "invoke", invoke: { tool: "phone_hangup" } },
    { type: "invoke", invoke: { tool: "phone_silence" }, disabled: false, keepOpen: true },
  ]);
  await send(2, "phone.silenced", "静音");
  await send(3, "phone.ringing", "来电：张三");
  expect(ring()).toMatchObject({ title: "来电：张三（已静音）", expiredTitle: "来电已结束 · 张三（已静音）",
    state: { muted: true, caller: "张三" }, expiresAt: now + 120_001 });
  expect(ring().actions?.at(-1)?.disabled).toBe(true);
  await send(4, "phone.ended", "结束");
  expect(entries.size).toBe(0);
});
