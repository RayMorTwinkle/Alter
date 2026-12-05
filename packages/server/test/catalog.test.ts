import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { nodeCapability, type CatalogItem } from "@alter/core";
import { expect, it } from "vitest";
import { installedPlugins } from "../src/plugins.ts";
import { cleanup, setup } from "./web-fixture.ts";

it("aggregates builtins, sources, Brain and node adapters, and community plugins without exposing config", async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(req.headers.authorization === "Bearer source-secret-value" ? 200 : 401);
    res.end(JSON.stringify([{ id: "first", title: "Item", url: "/item" }]));
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  cleanup.push(() => upstream[Symbol.asyncDispose]());
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) =>
    installedPlugins(app, dir, { ALTER_BROWSER: "node" }, { allowLocalHttp: true }));
  expect((await web.read("/api/catalog")).status).toBe(401);
  await web.login();
  const list = async (): Promise<CatalogItem[]> => {
    const response = await web.read("/api/catalog");
    expect(response.status).toBe(200);
    const items = await response.json();
    expect(JSON.stringify(items)).not.toContain("source-secret-value");
    return items;
  };
  const { source } = await (await web.post("/api/sources", { template: "json", name: "News", params: {
    url: "http://127.0.0.1:" + (upstream.address() as AddressInfo).port, idField: "id", titleField: "title", urlField: "url",
    headers: { authorization: "Bearer ${secret:key}" }, secrets: { key: "source-secret-value" },
  } })).json();
  const adapter = await (await web.post("/api/adapters", { id: "echo", kind: "cli", name: "Echo",
    config: { command: process.execPath, help: "Echo" } })).json();
  const installed = join(web.dir, "catalog-plugin");
  await mkdir(installed);
  await writeFile(join(installed, "index.mjs"), "export default {tools:{get:()=>1}}");
  await writeFile(join(installed, "alter-plugin.json"), JSON.stringify({ schemaVersion: 1, id: "example", version: "1",
    displayName: "Example", description: "Example description", tools: [{ name: "get", description: "Get", effect: "read", inputSchema: { type: "object" } }],
    sources: [], secrets: [], borrows: [], resources: { memoryMB: 128, storageKB: 10, timeoutMs: 1000 } }));
  const { sha } = await (await web.post("/api/ext-plugins/install", { path: installed })).json();
  expect((await list()).find(p => p.id === "ext-example")).toMatchObject({ kind: "community", state: "pending", enabled: false });
  expect((await web.post("/api/ext-plugins/example/approve", { sha })).status).toBe(204);

  const node = (await web.app.nodes.create("Laptop"))!;
  const peer = { open: () => true, close: () => {}, send: () => {} };
  await web.app.nodes.hello(node.id, peer, { type: "hello", protocol: 1, nodeId: "catalog-laptop", name: "Reported name",
    platform: "linux", nodeVersion: "24", roots: [], harnesses: [], tasks: [], capabilities: ["browser"], adapters: [
      { id: "echo", kind: "mcp", name: "Remote", capabilityId: "reported", enabled: true, state: "ok", effects: {},
        tools: [{ name: "lookup", effect: "read", defaultEffect: "read", description: "Lookup" }] },
      { id: "http", kind: "http", name: "Offline API", capabilityId: "reported-http", enabled: true, state: "error",
        detail: "Connection failed", effects: {}, tools: [] },
    ] });
  const brain = { type: "brain" }, placement = { type: "node", nodeId: node.id, nodeName: "Laptop" };
  const tools = { mainTools: 1, taskTools: 1, sources: 0, channels: 0 };
  const snapshot = await list();
  expect(snapshot).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "calendar", kind: "builtin", placement: brain, state: "ok",
      registers: { ...tools, mainTools: expect.any(Number), taskTools: expect.any(Number) } }),
    expect.objectContaining({ id: "mail", kind: "builtin", placement: brain, state: "needs-config" }),
    expect.objectContaining({ id: "browser-" + node.id, kind: "builtin", placement, state: "ok" }),
    expect.objectContaining({ id: source.id, kind: "source", name: "News", placement: brain, state: "ok",
      registers: { mainTools: 0, taskTools: 0, sources: 1, channels: 0 } }),
    expect.objectContaining({ id: adapter.capabilityId, kind: "cli", placement: brain, state: "ok", registers: tools }),
    expect.objectContaining({ id: nodeCapability(node.id, "echo"), kind: "mcp", placement, state: "ok", registers: tools }),
    expect.objectContaining({ id: nodeCapability(node.id, "http"), kind: "http", placement, state: "error", detail: "Connection failed" }),
    expect.objectContaining({ id: "ext-example", name: "Example", description: "Example description", kind: "community",
      placement: brain, state: "ok", registers: tools }),
  ]));
  expect(new Set(snapshot.map(p => p.id)).size).toBe(snapshot.length);
  await web.app.nodes.disconnect(node.id, peer);
  expect((await list()).every(p => p.placement.type === "brain")).toBe(true);
  expect((await web.post("/api/catalog", {})).status).toBe(404);
});
