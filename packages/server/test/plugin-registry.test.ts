import { expect, it } from "vitest";
import { createPluginRegistry, type PluginProvider } from "../src/plugin-registry.ts";
import { HttpError } from "../src/static.ts";
import { NodeSourceHandlerRegistry, selectNativeNotifications, type Notification } from "@alter/core";

it("dispatches plugin lookups, views, tools, web extensions and lifecycle across uniform providers", async () => {
  const events: string[] = [];
  const makeProvider = (id: string, pluginId: string): PluginProvider => ({
    id,
    list: () => [{
      id: pluginId, name: pluginId, enabled: true, settings: [], values: {},
      provides: { channels: [], capabilities: [], sources: [], skills: [] }, status: { state: "ok" },
    }],
    owns: target => target === pluginId,
    get: target => ({
      check: async () => ({ id: target, name: target, enabled: true, settings: [], values: {},
        provides: { channels: [], capabilities: [], sources: [], skills: [] }, status: { state: "ok" } }),
      patch: async () => ({ id: target, name: target, enabled: false, settings: [], values: {},
        provides: { channels: [], capabilities: [], sources: [], skills: [] }, status: { state: "off" } }),
    }),
    start: async () => { events.push("start:" + id); },
    close: async () => { events.push("close:" + id); },
  });

  const registry = createPluginRegistry([makeProvider("builtin", "calendar"), makeProvider("custom", "wechat")]);
  expect(registry.list().map(p => p.id)).toEqual(["calendar", "wechat"]);
  expect((await registry.get("wechat").check()).id).toBe("wechat");
  expect(() => registry.get("missing")).toThrow(HttpError);
  await registry.start();
  await registry.close();
  expect(events).toEqual(["start:builtin", "start:custom", "close:custom", "close:builtin"]);
});

it("selects generic native-pushed and ongoing notifications from any plugin source", () => {
  const now = 1_000_000;
  const items: Notification[] = [
    {
      id: "n1", at: now - 5_000, kind: "notify", channel: "alter", level: "now", title: "WeChat call", source: "node-wechat-1",
      nodeId: "node-1", status: "unread", ongoing: true, expiresAt: now + 60_000,
      actions: [{ id: "accept", label: "接听", style: "primary", invoke: { nodeId: "node-1", pluginId: "wechat", tool: "accept" } }],
    },
    { id: "n2", at: now - 5_000, kind: "notify", channel: "alter", level: "now", title: "Custom alert", source: "ext-custom", status: "unread", nativePush: true },
    { id: "n3", at: now - 5_000, kind: "notify", channel: "alter", level: "now", title: "Expired", source: "node-wechat-1", status: "unread", ongoing: true, expiresAt: now - 1 },
    { id: "n4", at: now - 5_000, kind: "notify", channel: "alter", level: "now", title: "Regular web notice", source: "calendar", status: "unread" },
  ];
  const selected = selectNativeNotifications(items, now);
  expect(selected.map(n => n.id)).toEqual(["n1", "n2"]);
  expect(selected[0]).toMatchObject({ source: "node-wechat-1", nodeId: "node-1", actions: [{ id: "accept", label: "接听" }] });

  const handlers = new NodeSourceHandlerRegistry();
  const stop = handlers.register({ id: "wechat", match: s => s.adapterId === "wechat", handle: async () => true });
  expect(handlers.find({ id: "wx-1", name: "WeChat", adapterId: "wechat" })?.id).toBe("wechat");
  expect(handlers.find({ id: "other", name: "Other", adapterId: "other" })).toBeUndefined();
  stop();
  expect(handlers.find({ id: "wx-1", name: "WeChat", adapterId: "wechat" })).toBeUndefined();
});
