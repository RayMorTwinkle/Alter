import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { Audit, context, nodeCapability } from "@alter/core";
import type { Hello, HubMessage, NodeAdapterReport, NodeAdapterSummary, NodeMessage } from "@alter/node-protocol";
import { expect, it, vi } from "vitest";
import { say, toolCall } from "../../core/test/fixtures/gateway.ts";
import { installedPlugins } from "../src/plugins.ts";
import { cleanup, setup, stream } from "./web-fixture.ts";

it("leases node tools through the Broker, parks writes until granted, and withdraws tools and pending RPCs on disconnect", async () => {
  vi.stubEnv("ALTER_ROLE", "user");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  let cap = "", cli = "";
  const web = await setup(({ messages }, res) => {
    const last = messages.at(-1)!;
    if (last.role === "user") {
      if (last.content.endsWith("\nrent")) return toolCall(res, "enable_tool", { capability: cap });
      if (last.content.endsWith("\nread")) return toolCall(res, cap + "_read", {});
      if (last.content.endsWith("\nwrite")) return toolCall(res, cap + "_write", {});
      if (last.content.endsWith("\nrent cli")) return toolCall(res, "enable_tool", { capability: cli });
      if (last.content.endsWith("\ncli view")) return toolCall(res, cli + "_run", { args: ["pr", "view"] });
      if (last.content.endsWith("\ncli comment")) return toolCall(res, cli + "_run", { args: ["pr", "comment"] });
      if (last.content.endsWith("\ncli close")) return toolCall(res, cli + "_run", { args: ["pr", "close"] });
    }
    say(res, "ok");
  }, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir));
  await web.login(); web.app.settings.set("off");
  const { id, token } = await (await web.post("/api/nodes", { name: "Laptop" })).json();
  cap = nodeCapability(id, "local");
  cli = nodeCapability(id, "git");
  const path = "/api/nodes/" + id + "/adapters";
  expect((await web.read("/api/adapters")).status).toBe(403);
  expect(await (await web.read(path)).json()).toEqual({ online: false, adapters: [] });
  expect((await web.post(path, {})).status).toBe(409);
  expect((await web.post("/api/nodes/unknown/adapters", {})).status).toBe(404);
  const feed = await stream<never, { event: "nodes"; data: { id: string; online: boolean }[] }>(web.read);
  const ws = new WebSocket(web.base.replace("http:", "ws:") + "/api/node/connect", { headers: { Authorization: "Bearer " + token } });
  const closed = once(ws, "close"); cleanup.push(async () => { ws.terminate(); await closed; });
  const calls: Extract<HubMessage, { type: "tool.call" }>[] = [];
  let hold = false, managing = false;
  const send = (m: NodeMessage) => ws.send(JSON.stringify(m));
  ws.on("message", data => {
    const m: HubMessage = JSON.parse(data.toString());
    if (m.type === "adapters.manage") managing = true;
    if (m.type === "tool.call") {
      calls.push(m);
      if (!hold) send({ type: "tool.result", callId: m.callId, ok: true, content: m.toolName });
    }
  });
  await once(ws, "open");
  const adapter: NodeAdapterReport = { id: "local", name: "Local", kind: "mcp", enabled: true, state: "ok",
    capabilityId: "calendar", effects: {}, tools: [...(["read", "write"] as const).map(effect => ({
      name: effect, description: "test", defaultEffect: effect, effect, inputSchema: { type: "object", properties: {} },
    })), { name: "metadata_only" }] };
  const git: NodeAdapterSummary = { id: "git", name: "GitHub", kind: "cli", enabled: true, state: "ok",
    capabilityId: "git", effects: {}, tools: [{ name: "run", description: "gh", defaultEffect: "write", effect: "write",
      inputSchema: { type: "object", properties: { args: { type: "array", items: { type: "string" } } }, required: ["args"] } }] };
  send({ type: "hello", nodeId: "paired-device", name: "Device", platform: "linux", protocol: 1,
    nodeVersion: "24", ghVersion: "2.61.0", tasks: [], roots: [], harnesses: [], adapters: [adapter, git],
    adapterCliEffects: { git: { effects: { read: [["pr", "view"]], irreversible: [["pr", "close"]] } } } } satisfies Hello);
  await feed.seen(e => e.event === "nodes" && e.data.some(n => n.id === id && n.online));
  expect(await (await web.read(path)).json()).toMatchObject({ online: true, adapters: [{ capabilityId: cap }, { capabilityId: cli }] });
  expect(await (await web.read("/api/nodes")).json()).toMatchObject([{ id, ghVersion: "2.61.0" }]);
  expect(web.app.capabilities.toolActions.get(cap + "_write")).toEqual({ capability: cap, action: "write", effect: "write" });
  expect(web.app.capabilities.toolActions.has(cap + "_metadata_only")).toBe(false);
  const tools = await web.read("/api/capabilities/tools");
  expect(tools.status).toBe(200);
  expect(await tools.json()).toContainEqual({ id: cap, tools: [
    { name: cap + "_read", description: "test", parameters: { type: "object", properties: {} }, effect: "read", usedBy: ["main", "task"] },
    { name: cap + "_write", description: "test", parameters: { type: "object", properties: {} }, effect: "write", usedBy: ["main", "task"] },
    { name: cap + "_metadata_only", description: "", parameters: {}, usedBy: ["main", "task"] },
  ] });
  async function message(text: string) {
    await web.post("/api/messages", { text });
    await web.app.main.waitForIdle(context);
  }
  await message("rent"); await message("read");
  expect(calls.map(m => m.toolName)).toEqual(["read"]);
  await web.post("/api/messages", { text: "write" });
  const pending = async () => (await web.state()).pending[0];
  await expect.poll(pending).toMatchObject({ tool: cap + "_write" });
  expect(calls).toHaveLength(1);
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "always" });
  await web.app.main.waitForIdle(context);
  await message("write");
  expect(calls.map(m => m.expectedEffect)).toEqual(["read", "write", "write"]);
  expect(await (await web.read("/api/settings/always-allowed")).json()).toEqual({ capabilities: [cap] });
  await message("rent cli"); await message("cli view");
  expect(calls.at(-1)).toMatchObject({ adapterId: "git", toolName: "run", expectedEffect: "read" });
  await web.post("/api/messages", { text: "cli comment" });
  await expect.poll(pending).toMatchObject({ tool: cli + "_run" });
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(calls.at(-1)).toMatchObject({ adapterId: "git", toolName: "run", expectedEffect: "write" });
  await web.post("/api/messages", { text: "cli close" });
  await expect.poll(pending).toMatchObject({ tool: cli + "_run" });
  expect(calls).toHaveLength(5);
  const audit = await web.app.harness.snapshot(Audit, web.app.main.id, context);
  expect(audit?.entries).toContainEqual(expect.objectContaining({ tool: cli + "_run", decision: "park", effect: "irreversible" }));
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(calls.at(-1)).toMatchObject({ adapterId: "git", toolName: "run", expectedEffect: "irreversible" });
  hold = true;
  const interrupted = web.app.borrowSource("test", cap + "_read", {}, AbortSignal.timeout(5000)).catch(e => String(e));
  const mutation = web.post(path + "/local/refresh", {});
  await expect.poll(() => managing && calls.length === 7).toBe(true);
  ws.terminate();
  expect(await interrupted).toContain("Source borrow failed");
  const failed = await mutation;
  expect(failed.status).toBe(409);
  expect(await failed.json()).toEqual({ error: "Node disconnected" });
  await feed.seen(e => e.event === "nodes" && e.data.some(n => n.id === id && !n.online));
  expect(web.app.capabilities.toolActions.has(cap + "_read")).toBe(false);
  expect(await (await web.read(path)).json()).toEqual({ online: false, adapters: [] });
  expect(existsSync(join(web.dir, "adapters.json"))).toBe(false);
}, 20_000);
