import { setup } from "./web-fixture.ts";
import { expect, it } from "vitest";
import { createPluginRegistry, type PluginProvider } from "../src/plugin-registry.ts";
import { HttpError } from "@alter/core/static";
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
      actions: [{ id: "accept", label: "接听", style: "primary", type: "invoke", invoke: { nodeId: "node-1", pluginId: "wechat", tool: "accept" } }],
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

it("scopes Brain notifications, keeps undated ones and expires the latest title", async () => {
  let now = Date.now();
  const { app, login, post } = await setup(undefined, false, undefined, () => now);
  await login();
  const notices = app.pluginHost("demo").notifications!;
  await app.replacePlugin("demo", { capability: { id: "demo", actions: [] }, tools: [],
    hostCapabilities: [{ capability: "notify.live", purpose: "测试持续通知" }] });
  await expect(notices.publish({ id: "undeclared", title: "ordinary" })).rejects.toThrow("undeclared");
  await expect(notices.publish({ id: "locked", title: "live", ongoing: true })).rejects.toThrow("not_granted");
  expect((await post("/api/plugin-grants", { pluginId: "demo", capability: "notify.live", granted: true })).ok).toBe(true);
  const item = { id: "active", title: "live", ongoing: true, state: { muted: false } };
  await notices.publish(item);
  await expect(notices.publish({ ...item, actions: [{ type: "invoke", id: "x", label: "X",
    invoke: { nodeId: "n", pluginId: "other", tool: "x" } }] })).rejects.toThrow("本插件");
  await notices.publish({ ...item, id: "timed", expiresAt: now + 10, expiredTitle: "old" });
  await notices.publish({ ...item, id: "timed", state: { muted: true }, expiresAt: now + 10, expiredTitle: "muted" });
  now += 300_000;
  await app.nodes.expireOngoingNotifications();
  expect(await notices.get("timed")).toMatchObject({ ongoing: false, title: "muted" });
  expect(await notices.get("active")).toMatchObject({ ongoing: true, state: { muted: false } });
  const id = (await notices.get("active"))!.id;
  expect((await post("/api/notifications/" + encodeURIComponent(id), { status: "read" })).ok).toBe(true);
  await notices.end("active");
  expect(await notices.get("active")).toMatchObject({ dismissed: true, ongoing: false });
});
