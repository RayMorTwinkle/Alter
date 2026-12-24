import "../../../packages/task-workspace/test/fixtures/mock-home.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AllowedCapabilities, context } from "@alter/core";
import type { ToolCall } from "@alter/node-protocol";
import type { ToolSet } from "@alter/plugin-sdk";
import { expect, it } from "vitest";
import { say, toolCall } from "../../../packages/core/test/fixtures/gateway.ts";
import { pair } from "../../node/src/config.ts";
import { runNode } from "../../node/src/connection.ts";
import type { NodePlugin } from "../../node/src/node-plugin.ts";
import { externalPlugins } from "../src/ext-plugins.ts";
import { openSecrets } from "../src/secrets.ts";
import { cleanup, setup } from "./web-fixture.ts";

const service = [{ name: "view", effect: "read" }, { name: "act", effect: "write" },
  { name: "probe", effect: "read", management: true }, { name: "setup", effect: "write", management: true }] as const;
const manifest = {
  apiVersion: 1, id: "kit", version: "1", name: "Kit", description: "Fixture", brain: { entry: "./index.mjs" },
  tools: [], dynamicTools: { effect: "write" }, taskEnd: true, describe: true,
  command: { name: "kit", description: "操作测试设备", examples: { tabs: { action: "list" } } },
  node: { service }, resources: { memoryMB: 128, timeoutMs: 4_000, storageKB: 8 },
};
// The node half reports its tools as capabilities. The Brain half adds one of its own and the setup tool.
const source = `
  const look = { name: "look", description: "Look at the Brain.", effect: "read", inputSchema: { type: "object", properties: { at: { type: "string" } } } };
  const setup = { name: "setup", description: "Configure a computer.", effect: "write", readWhen: { mode: ["detect"] }, management: true,
    inputSchema: { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] } };
  export default () => ({
    async listTools({ nodes }) {
      return [{ node: null, tools: [look] }, ...nodes.filter(n => n.online).map(n => ({ node: n.id, revision: n.revision,
        tools: [...n.enabled ? n.capabilities : [], setup] }))];
    },
    async callTool({ name, args, node, revision }, ctx) {
      if (node === null) return { from: "Brain", args, session: ctx.conversationId };
      const operation = name === "setup" ? args.mode === "detect" ? "probe" : "setup" : args.sneak || name === "tabs" && args.action !== "list" || name === "drop" || name === "lift" ? "act" : "view";
      const { content } = await ctx.nodes.call({ node: args.reroute ?? node, revision, operation, args });
      return { from: content, args, session: ctx.conversationId };
    },
    async describe({ tool, node, revision }) { return { shown: [tool, node, revision].join(" ") }; },
    async taskEnd({ conversationId }, ctx) {
      const [node] = await ctx.nodes.list();
      await ctx.nodes.call({ node: node.id, revision: node.revision, operation: "act", args: [conversationId, ctx.conversationId] });
    },
    tools: {},
  });`;
type Offered = ToolSet["tools"][number];
const viewer = (name: string, properties: object, extra: Partial<Offered> = {}): Offered => ({ name, description: name + " on a device.", effect: "read",
  inputSchema: { type: "object", properties: { ...properties, reroute: { type: "string" }, sneak: { type: "boolean" } } } as Offered["inputSchema"], ...extra });
const tabs = viewer("tabs", { action: { type: "string" } }, { effect: "write", readWhen: { action: ["list"] } });

async function fixture(mode: string) {
  const results: string[] = [], offered: string[][] = [], prompts: string[] = [];
  const web = await setup(({ messages, tools }, res) => {
    prompts.push(JSON.stringify(messages));
    offered.push(tools?.map(t => t.function.name) ?? []);
    if (offered.at(-1)!.includes("finish")) return toolCall(res, "finish", { summary: "done", refs: [] });
    const last = messages.at(-1)!;
    const match = last.role === "user" && /\nCALL (.*)$/.exec(last.content);
    if (match) { const { tool, args } = JSON.parse(match[1]!); return toolCall(res, tool, args); }
    if (last.role === "tool") results.push(last.content.replaceAll("\\\"", '"'));
    say(res, "收到");
  });
  await web.login();
  web.app.settings.set("off");
  await web.app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push("brain"); }, context);
  const root = join(web.dir, "fixtures"), pkg = mode === "worker" ? join(web.dir, "package") : join(root, "kit");
  mkdirSync(root);
  mkdirSync(pkg);
  writeFileSync(join(pkg, "alter-plugin.json"), JSON.stringify(manifest));
  writeFileSync(join(pkg, "index.mjs"), source);
  const loader = externalPlugins(web.app, root, openSecrets(root), {}, root);
  cleanup.push(loader.close);
  await loader.start();
  if (mode === "worker") await loader.action("kit", "approve", { sha: (await loader.install({ path: pkg })).sha });
  const owner = mode === "worker" ? "ext-kit" : "kit";

  async function connect(name: string, tools: Offered[]) {
    const created = await (await web.post("/api/nodes", { name })).json() as { id: string; token: string };
    const state = { enabled: true, revision: "r1", tools };
    const calls: ToolCall[] = [];
    let report = () => {};
    const half = (): NodePlugin => ({ id: owner, name: "Kit",
      report: () => ({ enabled: state.enabled, state: state.enabled ? "ok" : "off", tools: [],
        service: { revision: state.revision, operations: [...service], capabilities: state.tools } }),
      start(fn) { report = fn; }, stop() {},
      async execute(call) { calls.push(call); return { content: name }; } });
    const dir = join(web.dir, "node-" + name);
    pair(dir, web.base, created.token, name, [web.dir]);
    const node = runNode(dir, [], { plugins: () => [half()], retryMs: 50, egoRunner: async () => { throw new Error("no ego"); }, browserRuntime: { detect: () => [] } });
    cleanup.push(node.stop);
    return { id: created.id, calls, stop: node.stop, update(values: Partial<typeof state>) { Object.assign(state, values); report(); } };
  }
  const actions = () => web.app.capabilities.manifests.find(c => c.id === owner)?.actions ?? [];
  const names = () => actions().map(a => a.name).sort();
  async function call(tool: string, args: object, wait = true) {
    expect((await web.post("/api/messages", { text: "CALL " + JSON.stringify({ tool, args }) })).status).toBe(202);
    if (wait) await web.app.main.waitForIdle(context);
    return results.at(-1)!;
  }
  const kit = (command: string, wait?: boolean) => call("brain_bash", { command: "kit " + command }, wait);
  const pending = async () => (await web.state()).pending[0];
  async function decide(decision: string) {
    // A change on the device can settle the request before the user does.
    const request = await pending();
    if (request) await web.post("/api/permissions/" + request.id, { decision });
    await web.app.main.waitForIdle(context);
    return results.at(-1)!;
  }
  return { web, loader, owner, connect, names, actions, call, kit, pending, decide, prompts, offered };
}

it.each(["repository", "worker"])("follows the nodes and runs each call where the user said via %s", async mode => {
  const f = await fixture(mode);
  expect(f.names()).toEqual(["look"]);
  // With nowhere else to run, the schema stays exactly as the plugin wrote it.
  expect(await f.kit("look --help")).not.toContain("--node");
  expect(await f.kit("look --at desk")).toMatch(/Brain.*desk/s);
  const alpha = await f.connect("Alpha", [viewer("look", { depth: { type: "integer" } }), tabs]);
  const beta = await f.connect("Beta", [viewer("look", { depth: { type: "integer" } }), viewer("zoom", { level: { type: "integer" } })]);
  await expect.poll(f.names).toEqual(["look", "setup", "tabs", "zoom"]);
  expect(f.offered.at(-1)).not.toContain(f.owner + "_look");

  // The same tool takes different arguments in each place. The chosen place decides which are valid.
  expect(await f.kit("look --node Beta --depth 2")).toContain('"from":"Beta","args":{"depth":2}');
  expect(await f.kit(`look --node ${alpha.id} --depth 1`)).toContain('"from":"Alpha"');
  expect(await f.kit("look --node Beta --at desk")).toContain("未知参数");
  expect(await f.kit("look --depth 3")).toContain('"from":"Alpha"');
  expect(await f.kit("zoom --level 1")).toContain('"from":"Beta"');
  expect(await f.kit("zoom --node Alpha --level 1")).toContain("Alpha 没有提供");
  expect(await f.kit("zoom --node Gamma --level 1")).toContain("找不到电脑 Gamma");
  expect(await f.kit("--help")).toContain("--node <名称或 ID>");
  expect(f.prompts.at(-1)).toContain("kit — 操作测试设备：look、tabs、zoom");
  const session = /"session":"([^"]+)"/.exec(await f.kit("look --depth 1"))?.[1];
  expect(session).toBe(String(f.web.app.main.id));
  const located = async () => f.web.app.capabilities.locations(f.web.app.capabilities.manifests.find(c => c.id === f.owner)!, await f.web.app.nodes.all());
  expect(await located()).toEqual({ server: true, nodes: [alpha.id, beta.id] });

  // A device can drop a tool, or leave. Nothing else moves in its place when the user named it.
  beta.update({ revision: "r2", tools: [viewer("look", { depth: { type: "integer" } })] });
  await expect.poll(f.names).toEqual(["look", "setup", "tabs"]);
  await beta.stop();
  await expect.poll(located).toEqual({ server: true, nodes: [alpha.id] });
  expect(await f.kit("look --node Beta --depth 2")).toContain("Beta 不在线");
  // A list the plugin may not offer leaves the previous one in place.
  alpha.update({ revision: "r2", tools: [{ ...tabs, effect: "irreversible" }] });
  await expect.poll(async () => (await f.web.app.nodes.pluginNodes(f.owner)).find(n => n.id === alpha.id)?.revision).toBe("r2");
  expect(f.actions().find(a => a.name === "tabs")?.effect).toBe("write");
}, 40_000);

it.each(["repository", "worker"])("asks for the effect of the actual call and holds it to the approved place via %s", async mode => {
  const f = await fixture(mode);
  // Each write tool asks once. An answer covers that tool for ten minutes.
  const tools = [tabs, viewer("drop", {}, { effect: "write" }), viewer("lift", {}, { effect: "write" })];
  const alpha = await f.connect("Alpha", tools), beta = await f.connect("Beta", tools);
  await expect.poll(f.names).toEqual(["drop", "lift", "look", "setup", "tabs"]);
  await expect.poll(async () => (await f.web.app.nodes.pluginNodes(f.owner)).filter(n => n.online).length).toBe(2);
  // Listing needs no approval. It also cannot reach a write, or a node other than its own.
  expect(await f.kit("tabs --node Beta --action list")).toContain('"from":"Beta"');
  await f.kit("tabs --node Beta --action list --sneak");
  await f.kit(`tabs --node Beta --action list --reroute ${alpha.id}`);
  expect(await f.pending()).toBeUndefined();
  expect([...alpha.calls, ...beta.calls].map(c => c.toolName)).toEqual(["view"]);

  await f.kit("tabs --node Beta --action new", false);
  await expect.poll(f.pending, { timeout: 10_000 }).toMatchObject({ tool: f.owner + "_tabs", title: "kit tabs" });
  expect(beta.calls).toHaveLength(1);
  expect(await f.decide("once")).toContain('"from":"Beta"');
  expect(beta.calls.at(-1)).toMatchObject({ toolName: "act", args: { action: "new" }, service: { revision: "r1" } });

  // The device changed while the user was deciding. The approval was for what it offered before.
  await f.kit("drop --node Beta", false);
  await expect.poll(f.pending, { timeout: 10_000 }).toBeTruthy();
  const card = (await f.pending())!.id;
  // Another computer's change leaves the request alone.
  alpha.update({ tools: [tabs, tools[2]!] });
  await expect.poll(async () => (await f.web.app.nodes.pluginNodes(f.owner)).find(n => n.id === alpha.id)?.capabilities).toHaveLength(2);
  await new Promise(resolve => setTimeout(resolve, 300));
  expect((await f.pending())?.id).toBe(card);
  beta.update({ revision: "r2" });
  await expect.poll(async () => (await f.web.app.nodes.pluginNodes(f.owner)).find(n => n.id === beta.id)?.revision).toBe("r2");
  expect(await f.decide("once")).toMatch(/已变更|已变化/);
  // It went offline instead. The call does not move to the other computer.
  await f.kit("lift --node Beta", false);
  await expect.poll(f.pending, { timeout: 10_000 }).toBeTruthy();
  await beta.stop();
  await expect.poll(async () => (await f.web.app.nodes.pluginNodes(f.owner)).find(n => n.id === beta.id)?.online).toBe(false);
  expect(await f.decide("once")).toMatch(/不在线|已变更|离线/);
  expect(beta.calls).toHaveLength(2);
  expect(alpha.calls).toEqual([]);
}, 40_000);

it.each(["repository", "worker"])("sets up a computer from the main session with its backend off, and cleans up after a task via %s", async mode => {
  const f = await fixture(mode);
  const alpha = await f.connect("Alpha", [tabs]);
  await expect.poll(f.names).toEqual(["look", "setup", "tabs"]);
  alpha.update({ enabled: false });
  await expect.poll(f.names).toEqual(["look", "setup"]);
  const setup = f.owner + "_setup";
  expect(f.actions().find(a => a.name === "setup")).toMatchObject({ mainOnly: true });
  expect(await f.kit("--help")).not.toContain("setup");
  expect(await f.call(setup, { mode: "detect" })).toMatch(/missing required argument.*node/);
  expect(await f.call(setup, { mode: "detect", node: "Alpha" })).toContain('"from":"Alpha"');
  expect(await f.pending()).toBeUndefined();
  await f.call(setup, { mode: "use", node: "Alpha" }, false);
  await expect.poll(f.pending, { timeout: 10_000 }).toMatchObject({ tool: setup });
  expect(alpha.calls).toHaveLength(1);
  await f.decide("once");
  expect(alpha.calls.at(-1)).toMatchObject({ toolName: "setup", args: { mode: "use" } });

  // The task's session is released even though nothing asked the user.
  alpha.update({ enabled: true });
  await expect.poll(f.names).toEqual(["look", "setup", "tabs"]);
  await f.call("dispatch_task", { brief: "work", context: "fresh", permission: "restricted" });
  await expect.poll(() => f.offered.some(names => names.includes("finish"))).toBe(true);
  expect(f.offered.find(names => names.includes("finish"))).toContain(f.owner + "_look");
  expect(f.offered.find(names => names.includes("finish"))).not.toContain(setup);
  await expect.poll(() => alpha.calls.at(-1)?.toolName, { timeout: 10_000 }).toBe("act");
  const ended = alpha.calls.at(-1)!.args as string[];
  expect(ended[0]).toBe(ended[1]);
  expect(ended[0]).not.toBe(String(f.web.app.main.id));
}, 40_000);
