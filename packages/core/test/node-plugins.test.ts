import type { HubMessage, NodePluginReport } from "@alter/node-protocol";
import { expect, it } from "vitest";
import { NodePlugins, nodeCapability } from "../src/node-plugins.ts";
import type { AlterPlugin } from "../src/capabilities.ts";
import { inputClock } from "../src/clock.ts";
import { offlineMessage } from "../src/node-sources.ts";
import { context } from "../src/runtime.ts";

it("returns the device, Brain local time and recovery guidance when a native plugin is offline", async () => {
  const clock = inputClock("Asia/Taipei");
  const node = { name: "平板", platform: "android" as const, lastSeen: Date.parse("2026-12-09T19:20:00Z") };
  let plugin: AlterPlugin | undefined;
  const plugins = new NodePlugins(async (_, p) => { plugin = p; }, {
    offline: async () => offlineMessage(node, at => clock(at).time), attachments: async () => [],
  });
  await plugins.update("pair-1", node.name, undefined, [{
    id: "hit", name: "哈工大", enabled: true, state: "ok", tools: [{ name: "hit_chats", effect: "read" }],
  }]);
  const run = plugin!.tools[0]!.execute;
  const result = await run({}, {} as Parameters<typeof run>[1], context);
  expect(result).toMatchObject({ isError: true, output: [{ type: "text",
    text: "状态：设备「平板」离线。上次在线时间：2026-12-10 周四 03:20 Asia/Taipei。请等设备上线后重试。若一直离线，请检查设备上的 Alter 是否被系统关闭。",
  }] });
  expect(offlineMessage({ ...node, lastSeen: null }, at => clock(at).time)).toContain("上次在线时间：未知");
});

it("binds plugin replies to the authenticated peer, cancels timed-out calls and ignores late replies", async () => {
  let plugin: AlterPlugin | undefined;
  const plugins = new NodePlugins(async (_, p) => { plugin = p; }, { offline: async () => "离线", attachments: async () => [] }, 50);
  const frames: HubMessage[] = [];
  const peer = { open: () => true, send(m: HubMessage) { frames.push(m); }, close() {} };
  const summary: NodePluginReport = { id: "reader", name: "Reader", enabled: true, state: "ok", tools: [{ name: "run", description: "read", effect: "read", defaultEffect: "write" }] };
  await plugins.update("pair-1", "Laptop", peer, [summary]);
  expect(plugin!.capability.id).toBe(nodeCapability("pair-1", "reader"));
  expect(plugin!.capability.id).not.toBe(nodeCapability("pair-2", "reader"));
  const run = plugin!.tools[0]!.execute;
  const execution = run({}, {} as Parameters<typeof run>[1], context);
  const call = frames.at(-1);
  if (call?.type !== "tool.call") throw new Error("Missing node tool call");
  plugins.receive({ ...peer }, { type: "tool.result", callId: call.callId, ok: true, content: "foreign" });
  expect(await execution).toMatchObject({ isError: true, details: { untrusted: true } });
  expect(frames.at(-1)).toEqual({ type: "tool.cancel", callId: call.callId });
  plugins.receive(peer, { type: "tool.result", callId: call.callId, ok: true, content: "late" });
});
