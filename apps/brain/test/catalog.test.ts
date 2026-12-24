import { vi } from "vitest";
const options = vi.hoisted(() => ({ allowLocalHttp: true, fetch: undefined as typeof fetch | undefined }));
vi.mock("@alter/plugin-sources", async importOriginal => {
  const mod = await importOriginal<typeof import("@alter/plugin-sources")>();
  return { ...mod, default: () => mod.createSources(options) };
});
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AdapterView } from "@alter/adapters";
import { nodeCapability, type CapabilityTools, type CatalogItem } from "@alter/core";
import { expect, it } from "vitest";
import { installedPlugins } from "../src/plugins.ts";
import { cleanup, setup } from "./web-fixture.ts";

const toolsPath = "/api/capabilities/tools";
const usedBy = ["main", "task"];
const mainTools = ["digest_source", "dispatch_task", "enable_tool", "node_sessions", "node_status", "read_skill",
  "schedule_create", "schedule_list", "schedule_set", "send_file", "stay_silent", "task_message", "task_status", "task_stop", "view_image",
  "watch", "watch_cancel", "watch_list"];
const sharedTools = ["memory_delete", "memory_read", "memory_search", "memory_write"];
const taskTools = ["finish", "sleep"];

it("lists only the core tools registered for the current instance", async () => {
  const web = await setup(undefined, true, undefined, undefined, undefined, undefined, { leasing: false });
  await web.login();
  expect(web.app.capabilities.toolActions.has("calendar_list")).toBe(true);
  expect(web.app.capabilities.toolActions.has("notes_read")).toBe(true);
  const response = await web.read(toolsPath);
  expect(response.status).toBe(200);
  const entries: CapabilityTools[] = await response.json();
  expect(entries.map(({ id }) => id)).toEqual(["core"]);
  const tools = entries[0]!.tools;
  expect(tools.map(({ name }) => name).sort()).toEqual([
    ...mainTools.filter(name => name !== "enable_tool" && !name.startsWith("schedule_")), ...sharedTools, ...taskTools, "brain_bash",
  ].sort());
});

it("aggregates builtins, sources, Brain adapters and node plugins, and community plugins without exposing config", async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(req.headers.authorization === "Bearer source-secret-value" ? 200 : 401);
    res.end(JSON.stringify([{ id: "first", title: "Item", url: "/item" }]));
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  cleanup.push(() => upstream[Symbol.asyncDispose]());
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) =>
    installedPlugins(app, dir, { ALTER_BROWSER: "node" }));
  expect((await web.read("/api/catalog")).status).toBe(401);
  expect((await web.read(toolsPath)).status).toBe(401);
  await web.login();
  const list = async (): Promise<CatalogItem[]> => {
    const response = await web.read("/api/catalog");
    expect(response.status).toBe(200);
    const items = await response.json();
    expect(JSON.stringify(items)).not.toContain("source-secret-value");
    return items;
  };
  const inventory = async () => {
    const response = await web.read(toolsPath);
    expect(response.status).toBe(200);
    const entries: CapabilityTools[] = await response.json();
    expect(entries.map(p => p.id)).toEqual([...(await list()).map(p => p.id), "core"]);
    expect(JSON.stringify(entries)).not.toContain("source-secret-value");
    return new Map(entries.map(p => [p.id, p.tools]));
  };
  const { source } = await (await web.post("/api/plugins/sources/items", { template: "json", name: "News", params: {
    url: "http://127.0.0.1:" + (upstream.address() as AddressInfo).port, idField: "id", titleField: "title", urlField: "url",
    headers: { authorization: "Bearer ${secret:key}" }, secrets: { key: "source-secret-value" },
  } })).json();
  const adapter: AdapterView = await (await web.post("/api/adapters", { id: "echo", kind: "cli", name: "Echo",
    config: { command: process.execPath, help: "Echo" } })).json();
  const installed = join(web.dir, "catalog-plugin");
  const pluginSchema = { type: "object", properties: { key: { type: "string", enum: ["first", "second"] } },
    required: ["key"], additionalProperties: false };
  const pluginTools = [{ name: "ext-example_get", description: "Get", effect: "read", parameters: pluginSchema, usedBy }];
  await mkdir(installed);
  await writeFile(join(installed, "index.mjs"), "export default () => ({tools:{get:()=>1}})");
  await writeFile(join(installed, "alter-plugin.json"), JSON.stringify({ apiVersion: 1, brain: { entry: "./index.mjs" }, id: "example", version: "1",
    name: "Example", description: "Example description", tools: [{ name: "get", description: "Get", effect: "read", inputSchema: pluginSchema }],
    sources: [], secrets: [], borrows: [], resources: { memoryMB: 128, storageKB: 10, timeoutMs: 1000 } }));
  const { sha } = await (await web.post("/api/ext-plugins/install", { path: installed })).json();
  expect((await list()).find(p => p.id === "ext-example")).toMatchObject({ kind: "community", state: "pending", enabled: false });
  expect((await inventory()).get("ext-example")).toEqual(pluginTools);
  expect((await web.post("/api/ext-plugins/example/approve", { sha })).status).toBe(204);

  const node = (await web.app.nodes.create("Laptop"))!;
  const peer = { open: () => true, close: () => {}, send: () => {} };
  const nodeSchema = { type: "object", properties: { key: { $ref: "#/$defs/key" } },
    $defs: { key: { type: "string", minLength: 1, examples: ["north"] } }, required: ["key"], additionalProperties: false };
  const longName = "lookup_" + "x".repeat(54);
  await web.app.nodes.hello(node.id, peer, { type: "hello", protocol: 1, nodeId: "catalog-laptop", name: "Reported name",
    platform: "linux", nodeVersion: "24", roots: [], harnesses: [], tasks: [], capabilities: ["browser"], desktopPluginVersion: 1, plugins: [
      { id: "echo", name: "Remote", enabled: true, state: "ok",
        tools: [{ name: longName, effect: "read", defaultEffect: "read", description: "Lookup", inputSchema: nodeSchema }] },
      { id: "http", name: "Offline API", enabled: true, state: "error",
        detail: "Connection failed", tools: [] },
    ] });
  const brain = { type: "brain" }, placement = { type: "node", nodeId: node.id, nodeName: "Laptop" };
  const tools = { mainTools: 1, taskTools: 1, sources: 0, channels: 0, skills: 0 };
  const snapshot = await list();
  expect(snapshot).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "calendar", kind: "builtin", placement: brain, state: "ok",
      registers: { ...tools, mainTools: expect.any(Number), taskTools: expect.any(Number) } }),
    expect.objectContaining({ id: "mail", kind: "builtin", placement: brain, state: "needs-config" }),
    expect.objectContaining({ id: "browser-" + node.id, kind: "builtin", placement, state: "ok",
      registers: expect.objectContaining({ skills: 0 }) }),
    expect.objectContaining({ id: "browser", kind: "builtin", placement: brain, state: "ok",
      registers: { mainTools: 1, taskTools: 0, sources: 0, channels: 0, skills: 1 } }),
    expect.objectContaining({ id: source.id, kind: "source", name: "News", placement: brain, state: "ok",
      registers: { mainTools: 0, taskTools: 0, sources: 1, channels: 0, skills: 0 } }),
    expect.objectContaining({ id: adapter.capabilityId, kind: "cli", placement: brain, state: "ok", registers: tools }),
    expect.objectContaining({ id: nodeCapability(node.id, "echo"), kind: "native", placement, state: "ok", registers: tools }),
    expect.objectContaining({ id: nodeCapability(node.id, "http"), kind: "native", placement, state: "error", detail: "Connection failed" }),
    expect.objectContaining({ id: "ext-example", name: "Example", description: "Example description", kind: "community",
      placement: brain, state: "ok", registers: tools }),
  ]));
  expect(new Set(snapshot.map(p => p.id)).size).toBe(snapshot.length);
  const entries = await inventory();
  const calendar = entries.get("calendar")!;
  expect(calendar.map(tool => tool.name)).toEqual(["calendar_list", "calendar_create", "calendar_update", "calendar_delete", "calendar_restore"]);
  expect(calendar[1]).toMatchObject({ effect: "write", usedBy: ["task"], parameters: { required: ["title", "start"],
    properties: { title: { minLength: 1 }, start: { description: expect.any(String) } } } });
  expect(entries.get("mail")).toContainEqual(expect.objectContaining({ name: "mail_folders", effect: "read", usedBy: ["task"] }));
  expect(entries.get("feishu")).toContainEqual(expect.objectContaining({ name: "feishu_send", effect: "write", usedBy: ["task"] }));
  const browserTools = entries.get("browser-" + node.id);
  expect(browserTools).toContainEqual(expect.objectContaining({ name: "browser_fill", effect: "write", usedBy: ["task"] }));
  expect(entries.get("browser")).toMatchObject([{ name: "browser_setup", usedBy: ["main"] }]);
  expect(entries.get(source.id)).toEqual([]);
  expect(entries.get("sources")).toEqual([]);
  expect(entries.get(adapter.capabilityId)).toEqual(adapter.tools.map(t => ({
    name: adapter.capabilityId + "_" + t.name, description: t.description, parameters: t.inputSchema, effect: t.effect, usedBy,
  })));
  const remoteId = nodeCapability(node.id, "echo");
  const remoteName = [...web.app.capabilities.toolActions].find(([, action]) => action.capability === remoteId)![0];
  expect(remoteName.length).toBeLessThanOrEqual(64);
  expect(entries.get(remoteId)).toEqual([{ name: remoteName, description: "Lookup", effect: "read", parameters: nodeSchema, usedBy }]);
  expect(entries.get(nodeCapability(node.id, "http"))).toEqual([]);
  expect(entries.get("ext-example")).toEqual(pluginTools);
  const core = entries.get("core")!;
  const namesFor = (sessions: string[]) => core.filter(tool => tool.usedBy.join() === sessions.join()).map(tool => tool.name).sort();
  const direct = mainTools.filter(name => !name.startsWith("schedule_"));
  expect(namesFor(["main"])).toEqual(["brain_bash", ...direct]);
  expect(namesFor(["task"])).toEqual([...taskTools, ...sharedTools].sort());
  expect(namesFor(usedBy)).toEqual([]);
  expect(core).toHaveLength(direct.length + taskTools.length + sharedTools.length + 1);
  expect(core).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "enable_tool", description: expect.any(String), parameters: { type: "object", required: ["capability"],
      additionalProperties: false, properties: { capability: { type: "string" }, action: { type: "string" } } } }),
    expect.objectContaining({ name: "memory_write", effect: "write" }),
    expect.objectContaining({ name: "brain_bash", effect: "write" }),
    expect.objectContaining({ name: "digest_source", effect: "read" }),
    expect.objectContaining({ name: "finish", effect: "write", parameters: expect.objectContaining({ required: ["summary", "refs"] }) }),
  ]));

  const disable = (path: string) => fetch(web.base + path, { method: "PATCH", headers: {
    cookie: web.sessionCookie(), "content-type": "application/json",
  }, body: JSON.stringify({ enabled: false }) });
  expect((await web.post("/api/ext-plugins/example/disable")).status).toBe(204);
  expect((await disable("/api/adapters/echo")).status).toBe(200);
  expect((await disable("/api/plugins/calendar")).status).toBe(200);
  await web.app.nodes.disconnect(node.id, peer);
  expect((await list()).filter(p => p.placement.type === "node")).toMatchObject([
    { id: remoteId, kind: "native", online: false, state: "error" },
    { id: nodeCapability(node.id, "http"), kind: "native", online: false, state: "error" },
  ]);
  const inactive = await inventory();
  expect(inactive.get("calendar")).toEqual(calendar);
  expect(inactive.get("browser")).toEqual(entries.get("browser"));
  expect(inactive.get(adapter.capabilityId)).toEqual(entries.get(adapter.capabilityId));
  expect(inactive.get("ext-example")).toEqual(pluginTools);
  expect(inactive.get("core")).toEqual(core);
  expect((await web.post("/api/catalog", {})).status).toBe(404);
  expect((await web.post(toolsPath, {})).status).toBe(404);
});
