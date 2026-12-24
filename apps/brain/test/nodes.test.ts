import "../../../packages/task-workspace/test/fixtures/mock-home.ts";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { attachmentUploadPath, connectPath, protocolVersion, type Hello, type HubMessage, type NodePluginReport, type NodeMessage, type NodeSettings, type TaskEnd } from "@alter/node-protocol";
import { AllowedCapabilities, approvalStats, context, Events, maxAttachmentBytes, nodeCapability, Notifications, Tasks } from "@alter/core";
import { defaultWorkspaceRoot } from "@alter/task-workspace";
import { ScopeDoc } from "../../../packages/core/src/state.ts";
import { delta, say, toolCall } from "../../../packages/core/test/fixtures/gateway.ts";
import { cleanup, setup, stream } from "./web-fixture.ts";

type Web = Awaited<ReturnType<typeof setup>>;
const device: Hello = { type: "hello", protocol: protocolVersion, nodeId: randomUUID(), name: "laptop",
  platform: "linux", nodeVersion: "24", roots: ["/work"], harnesses: [
    { id: "codex", state: "ready", available: true }, { id: "dsh", state: "ready", available: true, sessions: true, model: "test-model" },
  ], tasks: [] };
const native: NodePluginReport = { id: "reader", name: "消息插件",
  enabled: true, state: "ok", tools: [{ name: "download", description: "Download an image", effect: "read", defaultEffect: "read",
    directCallers: ["user"], inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
const android: Partial<Hello> = { platform: "android", roots: [], harnesses: [], plugins: [native],
  sources: [{ id: "inbox", name: "校内消息", adapterId: native.id }] };
const phoneSettings = (enabled = true): NodeSettings => ({ groups: [{ id: "reader", title: "消息插件", pluginId: "reader", scope: "device", items: [
  { id: "enabled", title: "启用", control: { type: "toggle", value: enabled } },
  { id: "storage", title: "本地记录", actions: [
    { id: "open", label: "打开系统设置", local: true }, { id: "clear", label: "清空", style: "danger", confirm: "清空记录？" },
  ] },
] }] });

async function socket(web: Pick<Web, "base">, token: string) {
  const ws = new WebSocket(web.base.replace("http:", "ws:") + connectPath, { headers: { Authorization: "Bearer " + token } });
  const frames: HubMessage[] = [];
  ws.on("message", (data, binary) => { if (!binary) frames.push(JSON.parse(data.toString())); });
  const closed = once(ws, "close");
  cleanup.push(async () => { ws.terminate(); await closed; });
  await once(ws, "open");
  async function take<K extends HubMessage["type"]>(type: K, requestId?: string) {
    const matches = (m: HubMessage) => m.type === type && (!requestId || (m.type === "approval.answer" && m.requestId === requestId));
    await expect.poll(() => frames.some(matches), { interval: 10 }).toBe(true);
    return frames.splice(frames.findIndex(matches), 1)[0] as Extract<HubMessage, { type: K }>;
  }
  const send = (m: NodeMessage) => ws.send(JSON.stringify(m));
  const hello = async (tasks: Hello["tasks"] = [], fields: Partial<Hello> = {}) => { send({ ...device, tasks, ...fields }); return take("welcome"); };
  return { ws, send, take, hello, frames, closed, close: async () => { ws.close(); await closed; } };
}

async function fixture({ now, judge, ...alterOptions }: { deferStart?: boolean; now?: () => number; approvalDefaultMs?: number; approvalTimeoutMs?: number;
  judge?: (input: string) => boolean } = {}) {
  const modelInputs: string[] = [];
  const modelTools: string[][] = [];
  const web = await setup(({ model, messages, tools }, res) => {
    const last = messages.at(-1)!;
    modelInputs.push(JSON.stringify(messages));
    if (model === "offline/task") return tools?.some(t => t.function.name === "finish")
      ? toolCall(res, "finish", { summary: "Alter 任务完成", refs: [] })
      : say(res, JSON.stringify({ inScope: judge?.(last.content) ?? true, reason: "审批测试" }));
    const command = last.role === "user" && /\nCALL (\{.*\})$/.exec(last.content);
    if (command) {
      modelTools.push(tools?.map(t => t.function.name) ?? []);
      const { tool, args } = JSON.parse(command[1]!);
      return toolCall(res, tool, args);
    }
    if (last.role === "tool" && /^task-\d+/.test(last.content) && messages.some(m => m.content?.includes("silent node"))) {
      return toolCall(res, "stay_silent", { reason: "静默任务" });
    }
    say(res, "收到");
  }, false, undefined, now, undefined, undefined, alterOptions);
  await web.login();
  const call = async (tool: string, args: object) => {
    await web.post("/api/messages", { text: "CALL " + JSON.stringify({ tool, args }) });
    await web.app.main.waitForIdle(context);
  };
  const response = await web.post("/api/nodes", { name: device.name });
  expect(response.status).toBe(201);
  const created: { id: string; token: string; installCommandPowerShell: string; installCommandUnix: string } = await response.json();
  const dispatch = (brief: string, node = device.name) => call("dispatch_task", {
    brief, permission: "restricted", context: "fresh", runner: { node, harness: "codex" }, cwd: "/work", thinking: "low",
  });
  return { ...web, created, call, dispatch, modelInputs, modelTools };
}

it("automatically places computer tasks by eligible node and recent use while keeping Alter dispatch separate", async () => {
  const web = await fixture();
  const dispatch = (brief: string, runner: object) => web.call("dispatch_task", { brief, runner });
  await web.call("dispatch_task", { brief: "Alter 任务", context: "fresh", permission: "restricted" });
  expect((await web.state()).tasks.find(t => t.brief === "Alter 任务")?.runner).toBeUndefined();
  const before = web.modelTools[0];
  const laptop = await socket(web, web.created.token);
  await laptop.hello([], { harnesses: [...device.harnesses, { id: "pi", priority: 50, state: "ready", available: true }] });
  const desktop = (await web.app.nodes.create("Desktop"))!;
  const mac = await socket(web, desktop.token);
  await mac.hello([], { nodeId: randomUUID(), harnesses: [
    { id: "pi", state: "ready", available: true }, { id: "opencode", state: "ready", available: true }, { id: "claude-code", state: "ready", available: true },
  ] });

  await dispatch("名称平手", {});
  expect(await mac.take("task.start")).toMatchObject({ brief: "名称平手", harness: "pi" });
  expect(web.modelTools.at(-1)).toEqual(before);
  await dispatch("指定电脑", { node: "laptop" });
  expect(await laptop.take("task.start")).toMatchObject({ brief: "指定电脑", harness: "pi" });
  await dispatch("平手取最近", {});
  expect(await laptop.take("task.start")).toMatchObject({ brief: "平手取最近", harness: "pi" });
  await dispatch("仅指定代理", { harness: "opencode" });
  expect(await mac.take("task.start")).toMatchObject({ brief: "仅指定代理", harness: "opencode" });
  await dispatch("继续增加使用次数", { node: web.created.id, harness: "dsh" });
  await laptop.take("task.start");
  await dispatch("近期更常用的代理", { node: web.created.id, harness: "dsh" });
  await laptop.take("task.start");
  await dispatch("按频次选位置", {});
  expect(await laptop.take("task.start")).toMatchObject({ brief: "按频次选位置", harness: "dsh" });
  await web.app.main.commit(async tx => {
    const { byId } = await tx.doc(Tasks, web.app.main.id);
    for (const task of Object.values(byId)) if (task.runner?.node === web.created.id) task.createdAt -= 31 * 86_400_000;
  }, context);
  await dispatch("超过三十天不计", {});
  expect(await mac.take("task.start")).toMatchObject({ brief: "超过三十天不计", harness: "opencode" });

  await laptop.close();
  await mac.close();
  await dispatch("离线排队", {});
  const state = await web.state();
  const queued = state.tasks.find(t => t.brief === "离线排队")!;
  expect(queued).toMatchObject({ status: "queued", runner: { node: desktop.id, harness: "opencode", reason: "按最常用离线电脑选择" } });
  expect(state.timeline.find(i => i.taskId === queued.taskId && i.tool === "dispatch_task")).toMatchObject({ runner: queued.runner });
  expect(web.modelInputs.some(input => input.includes("已排队，电脑上线后开始。Desktop / opencode，按最常用离线电脑选择"))).toBe(true);
  expect(web.modelInputs.some(input => input.includes("laptop / dsh，按最常用在线电脑选择"))).toBe(true);
}, 20_000);

it("fails every queued task when an offline computer is removed and omits it from sessions", async () => {
  const web = await fixture();
  const laptop = await socket(web, web.created.token);
  await laptop.hello([]);
  await laptop.close();
  await web.dispatch("第一件");
  await web.dispatch("第二件");
  expect((await web.state()).tasks.filter(t => t.status === "queued")).toHaveLength(2);
  const before = await (await web.read("/api/sessions")).json();
  expect(before.computers[0]).toMatchObject({ node: web.created.id, name: device.name, online: false,
    harnesses: [expect.objectContaining({ harness: "codex", sessions: [expect.any(Object), expect.any(Object)] }), expect.any(Object)] });
  const removed = await fetch(web.base + "/api/nodes/" + web.created.id, { method: "DELETE",
    headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" }, body: "{}" });
  expect(removed.status).toBe(204);
  await web.app.main.waitForIdle(context);
  expect((await web.state()).tasks.map(t => t.status)).toEqual(["failed", "failed"]);
  const after = await (await web.read("/api/sessions")).json();
  expect(after.computers).toEqual([expect.objectContaining({ node: null, name: "Brain" })]);
});

it("picks the online computer when two share a name", async () => {
  const web = await fixture();
  const stale = await socket(web, web.created.token);
  await stale.hello([]);
  await stale.close();
  // A re-paired computer gets a new record; once bound, its hello renames it to the computer's own name.
  const again = (await web.app.nodes.create("Re-paired"))!, nodeId = randomUUID();
  const first = await socket(web, again.token);
  await first.hello([], { nodeId });
  await first.close();
  const live = await socket(web, again.token);
  await live.hello([], { nodeId, name: device.name });
  await web.dispatch("同名在线优先");
  expect(await live.take("task.start")).toMatchObject({ brief: "同名在线优先" });
  const list = web.call("node_sessions", { node: device.name, harness: "dsh" });
  const request = await live.take("sessions.list");
  live.send({ type: "sessions.result", requestId: request.requestId, harness: "dsh", sessions: [] });
  await list;
});

it("returns a clear alternative when runner requests a computer and none are paired", async () => {
  const web = await fixture();
  await web.app.nodes.revoke(web.created.id);
  await web.call("dispatch_task", { brief: "修改项目", runner: {} });
  expect((await web.state()).tasks).toEqual([]);
  expect(web.modelInputs.some(input => input.includes("还没有连接任何电脑，无法派到电脑上；可以不带 runner 在 Alter 里做"))).toBe(true);
});

it("skips engines needing setup and exposes node_status", async () => {
  const web = await fixture();
  const laptop = await socket(web, web.created.token);
  const offline = (await web.app.nodes.create("离线云端", true))!;
  await laptop.hello([], { harnesses: [
    { id: "pi", state: "needs_setup", available: false, reason: "没有可用模型", version: "1.8.0" },
    { id: "claude-code", state: "missing", available: false },
    { id: "codex", state: "ready", available: true, model: "test-model", models: ["test-model"] },
  ] });

  const select = (requested: Parameters<typeof web.app.nodes.selectRunner>[1]) =>
    web.app.main.commit(tx => web.app.nodes.selectRunner(tx, requested), context);
  expect(await select({})).toMatchObject({ runner: { node: web.created.id, harness: "codex" } });
  expect(await select({ harness: "pi" })).toEqual({ error: "laptop 的 pi 需要配置：没有可用模型" });
  expect(await select({ node: web.created.id, harness: "pi" })).toEqual({ error: "laptop 的 pi 需要配置：没有可用模型" });
  const response = await web.read("/api/nodes");
  expect(await response.json()).toMatchObject([{ harnesses: [
    { state: "needs_setup", available: false }, { state: "missing", available: false },
    { state: "ready", available: true, models: ["test-model"], model: "test-model" },
  ] }, { id: offline.id }]);
  await web.call("node_status", {});
  expect(web.modelTools.at(-1)).toContain("node_status");
  const toolResults = web.modelInputs.flatMap(input => JSON.parse(input)).filter(m => m.role === "tool");
  const status: string = toolResults.at(-1).content;
  const inventory = status.match(/\[\{.*\}\]/)?.[0];
  expect(inventory, status).toBeDefined();
  expect(JSON.parse(inventory!)).toEqual([
    { id: web.created.id, name: "laptop", online: true, cloud: false, harnesses: [
      { id: "pi", state: "needs_setup", reason: "没有可用模型", version: "1.8.0" },
      { id: "claude-code", state: "missing" },
      { id: "codex", state: "ready", model: "test-model", models: ["test-model"] },
    ] },
    { id: offline.id, name: "离线云端", online: false, cloud: true, harnesses: [] },
  ]);
  await laptop.close();
  await expect.poll(async () => (await web.app.nodes.all()).find(n => n.id === web.created.id)?.online).toBe(false);
  expect(await select({})).toMatchObject({ runner: { node: web.created.id, harness: "codex" } });
  expect(await select({ harness: "pi" })).toEqual({ error: "laptop 的 pi 需要配置：没有可用模型" });
});

it("points a plugin-only Android node's session and runner requests to its HIT tools", async () => {
  const web = await fixture();
  const pairing = (await web.app.nodes.create("iPA2691"))!;
  const phone = await socket(web, pairing.token);
  const names = ["hit_chats", "hit_messages", "hit_search", "hit_files", "hit_download"];
  await phone.hello([], { ...android, name: "iPA2691", nodeId: "hit-phone", sources: [], plugins: [{
    id: "hit", name: "哈工大", enabled: true, state: "ok",
    tools: names.map(name => ({ name, effect: "read" })),
  }] });
  const results = () => web.modelInputs.flatMap(input => JSON.parse(input)).filter(m => m.role === "tool");
  const alternative = "它有插件：哈工大（" + names.join("、") + "），用 enable_tool 启用";
  const missing = "iPA2691 没有 claude-code（这台没有编程代理）。" + alternative;

  for (const harness of ["claude-code", "codex", "dsh"]) {
    await web.call("node_sessions", { node: "iPA2691", harness });
    expect(results().at(-1).content).toBe(`iPA2691 没有 ${harness}（这台没有编程代理）。` + alternative);
  }
  await web.call("dispatch_task", { brief: "列出群文件", runner: { node: pairing.id, harness: "claude-code" } });
  expect(results().at(-1).content).toBe(missing);
  await web.call("dispatch_task", { brief: "列出群文件", runner: { node: pairing.id } });
  expect(results().at(-1).content).toBe("iPA2691 没有编程代理。" + alternative);
  expect((await web.state()).tasks).toEqual([]);
  expect(phone.frames.some(m => m.type === "sessions.list" || m.type === "task.start")).toBe(false);

  await web.call("node_status", {});
  const plugins = [{ name: "哈工大", tools: names }];
  expect(JSON.parse(results().at(-1).content)).toContainEqual({
    id: pairing.id, name: "iPA2691", online: true, cloud: false, harnesses: [], plugins,
    reason: "这台没有编程代理", pluginHint: "用 enable_tool 启用插件工具",
  });
  const instructions = web.modelInputs.flatMap(input => JSON.parse(input)).filter(m => m.role === "system")
    .findLast(m => typeof m.content === "string" && m.content.includes("我的电脑（节点资料）"));
  const inventory = instructions?.content.match(/我的电脑（节点资料）(\[.*?\])。/)?.[1];
  expect(inventory).toBeDefined();
  expect(JSON.parse(inventory!)).toContainEqual({ name: "iPA2691", online: true, harnesses: [], roots: [], plugins });

  await web.call("enable_tool", { capability: "hit_files" });
  const capability = nodeCapability(pairing.id, "hit");
  expect(results().at(-1).content).toBe("Enabled " + capability);
  const listFiles = web.call(capability + "_hit_files", {});
  const request = await phone.take("tool.call");
  expect(request).toMatchObject({ adapterId: "hit", toolName: "hit_files" });
  phone.send({ type: "tool.result", callId: request.callId, ok: true, content: "概率论群文件" });
  await listFiles;

  await phone.close();
  await expect.poll(async () => (await web.app.nodes.all()).find(node => node.id === pairing.id)?.online).toBe(false);
  await web.call("node_sessions", { node: "iPA2691", harness: "dsh" });
  expect(results().at(-1).content).toBe("iPA2691 没有 dsh（这台没有编程代理）。" +
    "它有插件：哈工大（" + names.join("、") + "），节点当前离线，上线后可用 enable_tool 启用");
  await web.call("node_status", {});
  const offline = JSON.parse(results().at(-1).content).find((node: { id: string }) => node.id === pairing.id);
  expect(offline).toMatchObject({ online: false, reason: "这台没有编程代理", plugins });
  expect(offline).not.toHaveProperty("pluginHint");
});

it("uses an online cloud node only after every personal computer goes offline", async () => {
  const web = await fixture();
  const cloud = (await web.app.nodes.create("云端节点"))!;
  const remote = await socket(web, cloud.token);
  await remote.hello([], { nodeId: randomUUID(), cloud: true, capabilities: ["browser"], harnesses: [{ id: "pi", state: "ready", available: true }] });
  expect(await web.app.nodes.all()).toContainEqual(expect.objectContaining({ id: cloud.id, online: true, cloud: true }));
  expect((await web.app.nodes.all()).find(node => node.id === cloud.id)?.capabilities).toBeUndefined();
  await expect(web.app.main.commit(tx => web.app.nodes.selectBrowser(tx, cloud.id), context)).rejects.toThrow("没有提供浏览器");

  const laptop = await socket(web, web.created.token);
  await laptop.hello();
  await web.call("dispatch_task", { brief: "电脑可用", runner: {} });
  expect(await laptop.take("task.start")).toMatchObject({ brief: "电脑可用" });
  await web.call("dispatch_task", { brief: "电脑没有指定代理", runner: { harness: "pi" } });
  expect(web.modelInputs.some(input => input.includes("没有在线的电脑提供 pi"))).toBe(true);
  expect(remote.frames.some(m => m.type === "task.start")).toBe(false);

  await laptop.close();
  const phone = (await web.app.nodes.create("Android"))!;
  const androidSocket = await socket(web, phone.token);
  await androidSocket.hello([], { ...android, nodeId: "phone" });
  await expect.poll(async () => (await web.app.nodes.all()).find(node => node.id === web.created.id)?.online).toBe(false);
  await web.call("dispatch_task", { brief: "电脑离线", runner: {} });
  expect(await remote.take("task.start")).toMatchObject({ brief: "电脑离线", harness: "pi" });
  const state = await web.state();
  const task = state.tasks.find(t => t.brief === "电脑离线")!;
  const reason = "落到云端节点（在线个人节点未提供编程代理）";
  expect(task).toMatchObject({ status: "running", runner: { node: cloud.id, reason } });
  expect(state.timeline.find(i => i.tool === "dispatch_task" && i.taskId === task.taskId)?.runner?.reason).toBe(reason);
  expect(web.modelInputs.some(input => input.includes(reason))).toBe(true);

  await remote.close();
  await expect.poll(async () => (await web.app.nodes.all()).find(node => node.id === cloud.id)?.online).toBe(false);
  await web.call("dispatch_task", { brief: "所有节点离线", runner: {} });
  expect((await web.state()).tasks.find(t => t.brief === "所有节点离线")).toMatchObject({
    status: "queued", runner: { node: web.created.id },
  });
  await web.call("dispatch_task", { brief: "指定安卓", runner: { node: phone.id, harness: "pi" } });
  expect(web.modelInputs.some(input => input.includes("Android 没有 pi（这台没有编程代理）"))).toBe(true);
  expect(androidSocket.frames.some(m => m.type === "task.start")).toBe(false);
}, 20_000);

it("rejects absent or inconsistent executor state before accepting a node", async () => {
  const web = await setup();
  for (const harness of [{ id: "codex", available: true }, { id: "codex", state: "missing", available: true }]) {
    const pairing = (await web.app.nodes.create(randomUUID()))!;
    const peer = await socket(web, pairing.token);
    peer.ws.send(JSON.stringify({ ...device, harnesses: [harness] }));
    expect((await peer.closed)[0]).toBe(1002);
  }
});

it("rejects Android task inventories and ambiguous source declarations at the socket boundary", async () => {
  const web = await setup();
  for (const fields of [{ ...android, harnesses: device.harnesses }, { ...android, sources: [...android.sources!, ...android.sources!] }]) {
    const pairing = (await web.app.nodes.create(randomUUID()))!;
    const phone = await socket(web, pairing.token);
    phone.send({ ...device, ...fields });
    expect((await phone.closed)[0]).toBe(1002);
  }
  expect((await web.app.nodes.all()).every(node => node.platform === null)).toBe(true);
});

it("returns the pairing ID and persists an authenticated node rename on reconnect", async () => {
  const web = await setup();
  await web.login();
  const pairing = (await web.app.nodes.create("配对名称"))!;
  const phone = await socket(web, pairing.token);
  expect(await phone.hello([], { ...android, name: "设备初始名称" })).toMatchObject({ nodeId: pairing.id });
  expect(pairing.id).not.toBe(device.nodeId);
  expect(await (await web.read("/api/nodes")).json()).toMatchObject([{ id: pairing.id, name: "配对名称", online: true }]);
  await phone.close();

  const feed = await stream<never, { event: "nodes"; data: Awaited<ReturnType<typeof web.app.nodes.all>> }>(web.read);
  const reconnected = await socket(web, pairing.token);
  const renamed = { id: pairing.id, name: "新的设备名称" };
  expect(await reconnected.hello([], { ...android, name: renamed.name })).toMatchObject({ nodeId: pairing.id });
  await feed.seen(e => e.event === "nodes" && e.data.some(node => node.id === renamed.id && node.name === renamed.name && node.online));
  expect(await (await web.read("/api/nodes")).json()).toMatchObject([{ ...renamed, online: true }]);

  await web.close();
  const restarted = await web.reopen();
  await restarted.login();
  expect(await (await restarted.read("/api/nodes")).json()).toMatchObject([{ ...renamed, online: false }]);
});

it("relays node settings, publishes fresh snapshots and surfaces node errors", async () => {
  let now = Date.now();
  const web = await setup(undefined, false, undefined, () => now);
  await web.login();
  const pairing = (await web.app.nodes.create("Android"))!;
  const phone = await socket(web, pairing.token);
  await phone.hello([], android);
  const feed = await stream<never, { event: "nodes"; data: Awaited<ReturnType<typeof web.app.nodes.all>> }>(web.read);
  const path = `/api/nodes/${pairing.id}/settings`;
  const list = async () => (await (await web.read("/api/nodes")).json())[0];
  expect(await list()).not.toHaveProperty("settings");
  expect((await web.post(path, { item: "enabled", value: false })).status).toBe(409);
  phone.send({ type: "settings.state", settings: { groups: [
    ...phoneSettings().groups,
    { id: "legacy", title: "Legacy", items: [
      { id: "workspace.add", local: true, title: "Add", control: { type: "text", value: "" } },
      { id: "hit.source", local: true, title: "Triage", control: { type: "toggle", value: true } },
    ] },
  ] } });
  await feed.seen(e => e.event === "nodes" && e.data.some(node => node.id === pairing.id && node.settingsAt === now));
  const initialSettings = { groups: [...phoneSettings().groups, { id: "legacy", scope: "anywhere", items: [] }] };
  expect(await list()).toMatchObject({ settings: initialSettings, settingsAt: now });
  expect((await web.post(path, { item: "workspace.add", value: "/other" })).status).toBe(400);
  expect((await web.post(path, { item: "hit.source", value: false })).status).toBe(400);

  const change = web.post(path, { item: "enabled", value: false });
  const apply = await phone.take("settings.apply");
  expect(apply).toEqual({ type: "settings.apply", seq: 1, item: "enabled", value: false });
  phone.send({ type: "settings.result", seq: apply.seq, ok: true });
  const response = await change;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(await list()).toMatchObject({ settings: initialSettings });
  now += 1000;
  phone.send({ type: "settings.state", settings: phoneSettings(false) });
  await feed.seen(e => e.event === "nodes" && e.data.some(node => node.id === pairing.id && node.settingsAt === now));
  expect(await list()).toMatchObject({ settings: phoneSettings(false), settingsAt: now });

  const clear = web.post(path, { item: "storage", action: "clear" });
  const action = await phone.take("settings.apply");
  expect(action).toEqual({ type: "settings.apply", seq: 2, item: "storage", action: "clear" });
  phone.send({ type: "settings.result", seq: action.seq, ok: false, error: "记录正在使用" });
  const failed = await clear;
  expect(failed.status).toBe(422);
  expect(await failed.json()).toEqual({ error: "记录正在使用" });
});

it("keeps node settings private to the owner, rejects local actions and retains the offline snapshot", async () => {
  const web = await setup();
  const pairing = (await web.app.nodes.create("Android"))!;
  const path = `/api/nodes/${pairing.id}/settings`;
  const change = { item: "enabled", value: false };
  expect((await web.post(path, change)).status).toBe(401);
  const phone = await socket(web, pairing.token);
  await phone.hello([], android);
  phone.send({ type: "settings.state", settings: phoneSettings() });
  await expect.poll(async () => (await web.app.nodes.all())[0]?.settings).toEqual(phoneSettings());

  vi.stubEnv("ALTER_USER_ID", "other-user");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const foreign = await setup();
  await foreign.login();
  expect((await foreign.post(path, change)).status).toBe(404);
  expect(await (await foreign.read("/api/nodes")).json()).toEqual([]);

  await web.login();
  const local = await web.post(path, { item: "storage", action: "open" });
  expect(local.status).toBe(400);
  expect(await local.json()).toEqual({ error: "此动作只能在节点本机执行" });
  for (const invalid of [{ item: "missing", value: true }, { item: "storage", action: "missing" },
    { item: "enabled", value: "true" }, { ...change, action: "clear" }, { ...change, seq: 5 }]) {
    expect((await web.post(path, invalid)).status).toBe(400);
  }
  expect(phone.frames.some(frame => frame.type === "settings.apply")).toBe(false);

  const pending = web.post(path, change);
  await phone.take("settings.apply");
  await phone.close();
  expect((await pending).status).toBe(409);
  expect((await web.post(path, change)).status).toBe(409);
  expect(await (await web.read("/api/nodes")).json()).toMatchObject([{ online: false, settings: phoneSettings(), settingsAt: expect.any(Number) }]);
});

it("times out a node settings request after ten seconds and ignores late replies", async () => {
  const web = await setup();
  await web.login();
  const pairing = (await web.app.nodes.create("Android"))!;
  const path = `/api/nodes/${pairing.id}/settings`;
  const phone = await socket(web, pairing.token);
  await phone.hello([], android);
  phone.send({ type: "settings.state", settings: phoneSettings() });
  await expect.poll(async () => (await web.app.nodes.all())[0]?.settings).toEqual(phoneSettings());
  let expiredSeq: number;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = web.post(path, { item: "enabled", value: false });
    expiredSeq = (await phone.take("settings.apply")).seq;
    await vi.advanceTimersByTimeAsync(10_000);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: "等待节点设置结果超时" });
  } finally { vi.useRealTimers(); }

  const retry = web.post(path, { item: "enabled", value: false });
  const { seq } = await phone.take("settings.apply");
  expect(seq).toBeGreaterThan(expiredSeq);
  phone.send({ type: "settings.result", seq: expiredSeq, ok: true });
  phone.send({ type: "settings.result", seq, ok: false, error: "应用失败" });
  expect((await retry).status).toBe(422);
});

it("rejects malformed settings frames at the socket boundary", async () => {
  const web = await setup();
  for (const message of [
    { type: "settings.result", seq: 0, ok: true },
    { type: "settings.state", settings: { groups: [{ id: "test", title: "x".repeat(501), items: [] }] } },
  ] satisfies NodeMessage[]) {
    const pairing = (await web.app.nodes.create(randomUUID()))!;
    const phone = await socket(web, pairing.token);
    await phone.hello([], android);
    phone.send(message);
    expect((await phone.closed)[0]).toBe(1002);
  }
});

it("acknowledges Android sources durably, reports duplicates and gaps, and sends each new item through triage", async () => {
  const requests: string[] = [];
  const at = Date.parse("2026-12-08T08:00:00Z");
  const web = await setup(({ messages }, res) => {
    requests.push(JSON.stringify(messages));
    say(res, '{"level":"digest","reason":"可以稍后阅读"}');
  }, false, undefined, () => at);
  await web.login();
  const feed = await stream(web.read);
  const pairing = (await web.app.nodes.create("Android"))!;
  const phone = await socket(web, pairing.token);
  expect(await phone.hello([], android)).toMatchObject({ sourceAckSeq: 0 });
  const [source] = await (await web.read("/api/sources")).json();
  expect(source).toMatchObject({ sourceId: "inbox", sourceName: "校内消息", name: "校内消息（Android）", adapterId: "reader", online: true });
  await feed.seen(e => e.event === "sources" && e.data.some(item => item.id === source.id));
  expect(await (await web.read("/api/catalog")).json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: source.id, kind: "source", state: "ok", online: true, placement: { type: "node", nodeId: pairing.id, nodeName: "Android" } }),
    expect.objectContaining({ id: nodeCapability(pairing.id, native.id), kind: "native", state: "ok" }),
  ]));
  expect(await (await web.read("/api/nodes")).json()).toMatchObject([{
    id: pairing.id, platform: "android", harnesses: [], plugins: [{ id: "reader", capabilityId: nodeCapability(pairing.id, "reader") }],
  }]);
  const event = (seq: number, id = "external-1", sourceId = "inbox", title = "课程有更新"): NodeMessage => ({
    type: "source.event", seq, sourceId, at, item: { id, title, body: "查看课程公告", url: "https://example.org/course", ref: "course/42" },
  });
  phone.send({ type: "plugins.state", plugins: [{ ...native, detail: "Plugin state updated" }] });
  await expect.poll(async () => (await web.app.nodes.all()).find(node => node.id === pairing.id)?.plugins)
    .toMatchObject([{ id: native.id, detail: "Plugin state updated" }]);
  phone.send(event(2));
  expect(await phone.take("source.error")).toMatchObject({ code: "sequence_gap", seq: 2, expectedSeq: 1 });
  phone.send(event(1));
  expect(await phone.take("source.ack")).toEqual({ type: "source.ack", seq: 1 });
  phone.send(event(1, "different-id"));
  expect(await phone.take("source.ack")).toMatchObject({ seq: 1, error: { code: "duplicate_sequence" } });
  phone.send(event(2));
  expect(await phone.take("source.ack")).toMatchObject({ seq: 2, error: { code: "duplicate_item" } });
  phone.send(event(3, "unknown", "missing"));
  expect(await phone.take("source.ack")).toMatchObject({ seq: 3, error: { code: "unknown_source" } });
  await expect.poll(async () => (await web.app.harness.snapshot(Notifications, web.app.main.id, context))?.entries)
    .toMatchObject([{ source: source.id, level: "digest", category: "new-message", title: "校内消息 · 课程有更新", body: "可以稍后阅读" }]);
  expect(requests.filter(input => input.includes("课程有更新"))).toHaveLength(1);
  expect((await web.state()).tasks).toEqual([]);
  const listEvents = (app: Web["app"]) => app.harness.snapshot(Events, app.main.id, context);
  expect((await listEvents(web.app))?.entries).toMatchObject([{
    source: source.id, at, untrusted: true, author: "external",
    summary: "校内消息 — 课程有更新 — https://example.org/course — course/42 — 查看课程公告",
  }]);
  const setting = await fetch(web.base + "/api/sources/" + source.id, { method: "PATCH",
    headers: { "Content-Type": "application/json", cookie: web.sessionCookie() }, body: '{"enabled":false}' });
  expect(await setting.json()).toMatchObject({ enabled: false });
  phone.send(event(4, "suppressed"));
  expect(await phone.take("source.ack")).toMatchObject({ seq: 4, error: { code: "source_disabled" } });
  await phone.close();
  await expect.poll(async () => (await (await web.read("/api/sources")).json())[0]).toMatchObject({
    online: false, enabled: false, status: { todayCount: 1, error: expect.stringMatching(/^状态：设备「.+」离线。上次在线时间：2026-12-08 /) },
  });
  await web.close();
  const restarted = await web.reopen();
  await restarted.login();
  expect(await (await restarted.read("/api/sources")).json()).toMatchObject([{ id: source.id, enabled: false, online: false }]);
  const reconnected = await socket(restarted, pairing.token);
  const optedOut = { ...android, sources: [{ ...android.sources![0]!, defaultEnabled: false as const }] };
  expect(await reconnected.hello([], optedOut)).toMatchObject({ sourceAckSeq: 4 });
  reconnected.send(event(4, "suppressed"));
  expect(await reconnected.take("source.ack")).toMatchObject({ seq: 4, error: { code: "duplicate_sequence" } });
  const enable = await fetch(restarted.base + "/api/sources/" + source.id, { method: "PATCH",
    headers: { "Content-Type": "application/json", cookie: restarted.sessionCookie() }, body: '{"enabled":true}' });
  expect(enable.status).toBe(200);
  reconnected.send(event(5));
  expect(await reconnected.take("source.ack")).toMatchObject({ seq: 5, error: { code: "duplicate_item" } });
  expect((await listEvents(restarted.app))?.entries).toHaveLength(1);
  await reconnected.close();
  const enabledAgain = await socket(restarted, pairing.token);
  await enabledAgain.hello([], optedOut);
  expect(await (await restarted.read("/api/sources")).json()).toMatchObject([{ id: source.id, enabled: true }]);
  enabledAgain.send(event(6, "resumed"));
  expect(await enabledAgain.take("source.ack")).toEqual({ type: "source.ack", seq: 6 });
  const other = (await restarted.app.nodes.create("第二台安卓"))!;
  const secondNode = await socket(restarted, other.token);
  expect(await secondNode.hello([], { ...optedOut, nodeId: "second" })).toMatchObject({ sourceAckSeq: 0 });
  secondNode.send(event(1, "still-disabled"));
  expect(await secondNode.take("source.ack")).toMatchObject({ seq: 1, error: { code: "source_disabled" } });
  expect(await (await restarted.read("/api/sources")).json()).toMatchObject([{ enabled: true }, { enabled: false }]);
  const secondSource = (await (await restarted.read("/api/sources")).json()).find((item: { id: string }) => item.id !== source.id);
  const enableSecond = await fetch(restarted.base + "/api/sources/" + secondSource.id, { method: "PATCH",
    headers: { "Content-Type": "application/json", cookie: restarted.sessionCookie() }, body: '{"enabled":true}' });
  expect(enableSecond.status).toBe(200);
  const longTitle = "x" + "😀".repeat(110);
  secondNode.send(event(2, "external-1", "inbox", longTitle));
  expect(await secondNode.take("source.ack")).toEqual({ type: "source.ack", seq: 2 });
  const entries = (await listEvents(restarted.app))?.entries;
  expect(entries).toHaveLength(3);
  expect(entries?.[2]).toMatchObject({
    title: "校内消息 · x" + "😀".repeat(95) + "…", summary: expect.stringContaining(longTitle),
  });
});

it("authenticates and limits node uploads, resolves attachment IDs for the main model, and reports native tools offline", async () => {
  const seen: string[] = [];
  const at = Date.parse("2026-12-08T08:00:00Z");
  let cap = "", path = "";
  const web = await setup(({ messages }, res) => {
    seen.push(JSON.stringify(messages));
    const last = messages.at(-1)!;
    if (typeof last.content !== "string") return say(res, "ok");
    if (last.role === "user" && last.content.endsWith("\nrent")) return toolCall(res, "enable_tool", { capability: cap });
    if (last.role === "user" && last.content.endsWith("\ndownload")) return toolCall(res, cap + "_download", {});
    if (last.role === "tool" && last.content.includes("附件元数据")) {
      path = JSON.parse(last.content.match(/<untrusted>\n(\[.*\])\n<\/untrusted>/)![1]!)[0].path;
      return toolCall(res, "view_image", { path });
    }
    say(res, "ok");
  }, false, undefined, () => at);
  await web.login();
  const pairing = (await web.app.nodes.create("Android"))!;
  cap = nodeCapability(pairing.id, "reader");
  const phone = await socket(web, pairing.token);
  await phone.hello([], android);
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=", "base64");
  function upload(body: BodyInit, token = "", adapter = "reader") {
    const init = { method: "POST", body, duplex: "half", headers: { cookie: web.sessionCookie(), "Content-Type": "image/png",
      "X-Alter-Adapter-Id": adapter, "X-Alter-Filename": encodeURIComponent("截图.png"), ...(token && { Authorization: "Bearer " + token }) } };
    return fetch(web.base + attachmentUploadPath, init);
  }
  expect((await upload(image)).status).toBe(401);
  expect((await upload(image, "admin.invalid")).status).toBe(401);
  expect((await upload(image, pairing.token, "unknown")).status).toBe(404);
  const oversized = await upload(new Uint8Array(maxAttachmentBytes + 1), pairing.token);
  expect(oversized.status).toBe(413);
  expect((await oversized.json()).error).toContain("25 MB");
  const block = new Uint8Array(1024 * 1024);
  const chunked = await upload(new ReadableStream({ start(controller) {
    for (let offset = 0; offset <= maxAttachmentBytes; offset += block.length) controller.enqueue(block);
    controller.close();
  } }), pairing.token);
  expect(chunked.status).toBe(413);
  expect((await chunked.json()).error).toContain("25 MB");
  expect(await readdir(join(web.dir, "workspace", "inbox", "2026-12-08"))).toEqual([]);
  const response = await upload(image, pairing.token);
  expect(response.status).toBe(201);
  const file = await response.json();
  expect(file).toEqual({ id: expect.any(String), source: "reader", name: "截图.png", type: "image/png", size: image.length, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect((await web.state()).timeline).toEqual([]);
  await web.post("/api/messages", { text: "rent" });
  await web.app.main.waitForIdle(context);
  await web.post("/api/messages", { text: "download" });
  const call = await phone.take("tool.call");
  phone.send({ type: "tool.result", callId: call.callId, ok: true, content: "已取得截图", attachmentIds: [file.id] });
  await web.app.main.waitForIdle(context);
  expect(seen.some(input => input.includes(file.sha256) && input.includes("附件元数据"))).toBe(true);
  expect(seen.some(input => input.includes(image.toString("base64")))).toBe(true);
  expect(await readFile(path)).toEqual(image);

  const other = (await web.app.nodes.create("Other"))!;
  const otherNode = await socket(web, other.token);
  await otherNode.hello([], { ...android, nodeId: "other" });
  const foreign = await (await upload(image, other.token)).json();
  const rpc = "/api/nodes/" + pairing.id + "/plugins/reader/tools/download";
  expect((await web.post(rpc, { extra: true })).status).toBe(400);
  for (const id of [file.id, foreign.id]) {
    const pending = web.post(rpc, {});
    const request = await phone.take("tool.call");
    phone.send({ type: "tool.result", callId: request.callId, ok: true, attachmentIds: [id] });
    const result = await pending;
    if (id === foreign.id) expect(result.status).toBe(502);
    else expect(await result.json()).toEqual({ output: "", attachmentIds: [id] });
  }
  await web.post("/api/messages", { text: "download" });
  const wrong = await phone.take("tool.call");
  phone.send({ type: "tool.result", callId: wrong.callId, ok: true, attachmentIds: [foreign.id] });
  await web.app.main.waitForIdle(context);
  expect(seen.at(-1)).toContain("找不到此节点和插件上传的附件");
  await web.post("/api/messages", { text: "download" });
  await phone.take("tool.call");
  await phone.close();
  await web.app.main.waitForIdle(context);
  expect(seen.at(-1)).toMatch(/状态：设备「.+」离线。上次在线时间：2026-12-08 .+请等设备上线后重试/);
  await web.post("/api/messages", { text: "download" });
  await web.app.main.waitForIdle(context);
  expect(seen.at(-1)).toMatch(/状态：设备「.+」离线。上次在线时间：2026-12-08 .+请等设备上线后重试/);
  await web.close();
  const restarted = await web.reopen();
  expect(restarted.app.capabilities.toolActions.has(cap + "_download")).toBe(true);
  const afterRestart = await socket(restarted, pairing.token);
  await afterRestart.hello([], android);
  await restarted.login();
  await restarted.post("/api/messages", { text: "rent" });
  await restarted.app.main.waitForIdle(context);
  await restarted.post("/api/messages", { text: "download" });
  const again = await afterRestart.take("tool.call");
  afterRestart.send({ type: "tool.result", callId: again.callId, ok: true, attachmentIds: [file.id] });
  await restarted.app.main.waitForIdle(context);
  expect(seen.at(-1)).toContain(image.toString("base64"));
}, 15_000);

it("authenticates the instance token separately from browser login, binds the device and revokes live connections", async () => {
  vi.stubEnv("ALTER_USER_ID", "roommate");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const web = await fixture();
  const { token, id, installCommandPowerShell, installCommandUnix } = web.created;
  expect(token).toMatch(/^roommate\.[\w-]+$/);
  expect(installCommandPowerShell).toContain(`$env:ALTER_TOKEN='${token}'; `);
  expect(installCommandPowerShell).toMatch(/irm '.+\/node\/install\.ps1' \| iex$/);
  expect(installCommandUnix).toMatch(new RegExp(`^curl -fsSL '.+/node/install\\.sh' \\| .*ALTER_TOKEN='${token}' .*sh$`));
  expect((await fetch(web.base + "/api/nodes")).status).toBe(401);
  expect(await (await web.read("/api/nodes")).json()).toEqual([{ id, name: device.name, online: false, platform: null,
    lastSeen: null, createdAt: expect.any(Number), roots: [], harnesses: [] }]);
  for (const invalid of [token.replace("roommate.", "admin."), "roommate.wrong", web.sessionCookie()]) {
    const bad = await socket(web, invalid);
    expect(await bad.take("rejected")).toBeTruthy();
    await bad.closed;
  }
  const node = await socket(web, token);
  expect(await node.hello()).toMatchObject({ protocol: 1, userId: "roommate", ackSeq: {} });
  expect(await (await web.read("/api/nodes")).json()).toMatchObject([{ online: true, roots: device.roots, harnesses: device.harnesses, lastSeen: expect.any(Number) }]);
  const impostor = await socket(web, token);
  impostor.send({ ...device, nodeId: randomUUID() });
  await impostor.take("rejected");
  await web.dispatch("吊销时仍在运行");
  const { taskId } = await node.take("task.start");
  const response = await fetch(web.base + "/api/nodes/" + id, { method: "DELETE", headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" } });
  expect(response.status).toBe(204);
  await node.closed;
  expect((await web.state()).tasks.find(t => t.taskId === taskId)).toMatchObject({ status: "failed", reportSource: "failure" });
  expect(await (await web.read("/api/nodes")).json()).toEqual([]);
  await (await socket(web, token)).take("rejected");
});

it("persists the offline queue, drains in order and commits transcript events and reports exactly once across reconnects", async () => {
  const web = await fixture();
  await web.dispatch("first");
  await web.dispatch("second", web.created.id);
  const queued = (await web.state()).tasks;
  expect(queued.map(t => t.status)).toEqual(["queued", "queued"]);
  expect((await web.state()).timeline.find(i => i.tool === "dispatch_task" && i.taskId === queued[0]!.taskId))
    .toMatchObject({ runner: { node: web.created.id, harness: "codex" }, status: "queued" });
  const taskId = queued[0]!.taskId;
  await web.call("task_status", { taskId });
  expect(web.modelInputs.some(m => m.includes("已排队，电脑上线后开始"))).toBe(true);
  await web.close();
  let restarted = await web.reopen();
  await restarted.login();
  const node = await socket(restarted, web.created.token);
  await node.hello();
  expect(await node.take("task.start")).toEqual({ type: "task.start", taskId, harness: "codex", brief: "first",
    permission: "restricted", cwd: "/work", thinking: "low" });
  expect(await node.take("task.start")).toMatchObject({ brief: "second", taskId: queued[1]!.taskId });
  const events = [
    { kind: "thinking", text: "思考" }, { kind: "text", text: "正文" },
    { kind: "tool_call", tool: "Read", args: { path: "file" } }, { kind: "tool_result", tool: "Read", text: "ok" },
    { kind: "status", text: "working" },
  ] as const;
  for (const [i, event] of events.entries()) node.send({ type: "task.event", at: 42, seq: i + 1, taskId, ...event });
  for (let seq = 1; seq <= 5; seq++) expect(await node.take("ack")).toMatchObject({ taskId, seq });
  await node.close();
  await restarted.close();
  restarted = await web.reopen();
  await restarted.login();
  const again = await socket(restarted, web.created.token);
  expect(await again.hello(queued.map(t => ({ taskId: t.taskId, state: "running", lastSeq: t.taskId === taskId ? 5 : 0 })))).toMatchObject({ ackSeq: { [taskId]: 5 } });
  again.send({ type: "task.event", at: 42, seq: 1, taskId, ...events[0] });
  expect(await again.take("ack")).toMatchObject({ seq: 5 });
  const items = (await (await restarted.read(`/api/tasks/${taskId}/transcript`)).json()).items;
  expect(items).toEqual([{ kind: "user", text: "first", at: expect.any(Number) }, { kind: "thinking", text: "思考", at: 42 },
    { kind: "assistant", text: "正文", at: 42 }, { kind: "tool_call", tool: "Read", arguments: { path: "file" }, at: 42 },
    { kind: "tool_result", tool: "Read", text: "ok", isError: false, at: 42 }, { kind: "status", text: "working", at: 42 }]);
  expect(again.frames.some(m => m.type === "task.start")).toBe(false);
});

it("steers and interrupts a live task, resumes its native session, and wakes main for each report source", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello();
  await web.call("dispatch_task", { brief: "implement", runner: { node: device.name, harness: "codex" } });
  const first = await node.take("task.start");
  expect(first.cwd).toBeUndefined();
  let { taskId } = first;
  const cwd = "/work/AlterWorkspace/2026-12-03-implement";
  const firstFile = cwd + "/first.txt", file = cwd + "/result.txt";
  expect(web.modelInputs.some(m => m.includes("我的电脑") && m.includes("/work"))).toBe(true);
  await web.call("task_message", { taskId, message: "再检查一次" });
  expect(await node.take("task.message")).toMatchObject({ taskId, text: "再检查一次" });
  for (const source of ["finish", "last_message", "failure"] as const) {
    if (source === "failure") {
      await web.call("task_stop", { taskId });
      expect(await node.take("task.stop")).toMatchObject({ taskId });
    }
    node.send({ type: "task.event", seq: 1, at: Date.now(), taskId, kind: "status", artifacts: [firstFile, file] });
    await node.take("ack");
    const end: TaskEnd = { type: "task.end", taskId, at: Date.now(), seq: 2, reportSource: source,
      status: source === "failure" ? "interrupted" : "completed", cwd,
      report: { summary: "report-" + source, refs: [{ kind: "file", ref: "a" }], artifacts: [file] },
      nativeSessionId: "session-" + source };
    node.send(end);
    await node.take("ack");
    node.send(end);
    await node.take("ack");
    await web.app.main.waitForIdle(context);
    const state = await web.state();
    expect(state.tasks.find(t => t.taskId === taskId)).toMatchObject({ status: end.status, runner: { node: web.created.id, harness: "codex" },
      reportSource: source, nativeSessionId: end.nativeSessionId, cwd });
    expect(state.ledger.filter(e => e.taskId === taskId)).toEqual([{ taskId, at: expect.any(Number),
      summary: "report-" + source + "\n任务目录产物（新增或修改）\n- " + firstFile + "\n- " + file,
      refs: [...end.report.refs, { kind: "file", ref: firstFile }, { kind: "file", ref: file }] }]);
    expect(state.timeline.filter(i => i.kind === "report" && i.taskId === taskId)).toHaveLength(1);
    expect(web.modelInputs.some(m => m.includes("系统消息 · 任务报告") && m.includes("report-" + source) && m.includes(file))).toBe(true);
    if (source !== "failure") {
      await web.call("dispatch_task", { brief: "continue", continue_from: taskId });
      const next = await node.take("task.start");
      expect(next).toMatchObject({ resume: end.nativeSessionId, permission: "restricted", cwd, harness: "codex" });
      taskId = next.taskId;
    }
  }
});

it("limits node artifact paths in the report and ledger while retaining the omitted count", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello();
  await web.dispatch("produce files");
  const { taskId } = await node.take("task.start");
  const paths = Array.from({ length: 52 }, (_, i) => `/work/result-${String(i).padStart(2, "0")}.txt`);
  const ref = { kind: "link", ref: "https://example.test/result" };
  node.send({ type: "task.event", taskId, seq: 1, at: Date.now(), kind: "status", artifacts: paths.slice(0, 5) });
  await node.take("ack");
  node.send({ type: "task.end", taskId, seq: 2, at: Date.now(), status: "completed", reportSource: "finish",
    report: { summary: "done", refs: [ref], artifacts: paths.slice(5), artifactOmitted: 4 } });
  await node.take("ack");
  await web.app.main.waitForIdle(context);
  const result = (await web.state()).ledger.find(e => e.taskId === taskId)!;
  expect(result.summary.split("\n").slice(2)).toEqual([...paths.slice(0, 50).map(p => "- " + p), "另有 6 个文件。"]);
  expect(result.refs).toEqual([ref, ...paths.slice(0, 50).map(ref => ({ kind: "file", ref }))]);
  expect(web.modelInputs.some(input => input.includes("另有 6 个文件。") && !input.includes(paths[50]!))).toBe(true);
});

it.each([true, false])("sends a node report excerpt with the full path (path supplied=%s)", async supplied => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello();
  await web.dispatch("prepare report");
  const { taskId } = await node.take("task.start");
  const fullReportPath = "/work/full report.txt";
  const summary = "详".repeat(4000) + "Only on disk and in the ledger";
  node.send({ type: "task.end", taskId, seq: 1, at: Date.now(), status: "completed", reportSource: "finish",
    report: { summary, refs: [], ...(supplied && { fullReportPath }) } });
  await node.take("ack");
  await web.app.main.waitForIdle(context);
  const input = web.modelInputs.find(input => input.includes("完整报告已保存到 "))!;
  expect(input).toContain("详".repeat(4000));
  expect(input).not.toContain("Only on disk and in the ledger");
  if (supplied) expect(input).toContain(fullReportPath);
  else {
    const messages = JSON.parse(input) as { content?: string }[];
    const report = messages.find(message => message.content?.includes("完整报告已保存到 "))!.content!;
    const excerpt: string = JSON.parse(report.split("\n<untrusted>\n")[1]!.split("\n</untrusted>")[0]!);
    const file = excerpt.split("\n\n完整报告已保存到 ")[1]!;
    expect(dirname(file)).toBe(join(defaultWorkspaceRoot, "reports"));
    expect(await readFile(file, "utf8")).toBe(summary);
  }
  expect((await web.state()).ledger.find(e => e.taskId === taskId)?.summary).toBe(summary);
});

it("uses the existing approval model, four decisions, once window and durable replies after reconnect", async () => {
  const web = await fixture();
  let node = await socket(web, web.created.token);
  await node.hello();
  await web.dispatch("approve actions");
  const { taskId } = await node.take("task.start");
  let seq = 0;
  const ask = async (tool: string, effect: "irreversible" | "write" = "irreversible") => {
    const msg = { type: "approval.request" as const, requestId: "r" + ++seq, seq, taskId, at: Date.now(), tool, effect, args: { file: "a" }, summary: "使用 " + tool };
    node.send(msg);
    expect(await node.take("ack")).toMatchObject({ seq });
    return msg;
  };
  const decide = async (decision: string) => {
    await expect.poll(async () => (await web.state()).pending.length).toBe(1);
    const [req] = (await web.state()).pending;
    expect(req).toMatchObject({ taskId, capability: "node:codex" });
    expect((await web.post("/api/permissions/" + req!.id, { decision, note: "用户决定" })).status).toBe(204);
  };
  await ask("Edit", "write");
  expect(await node.take("approval.answer")).toMatchObject({ decision: "once" });
  const first = await ask("Delete");
  await expect.poll(async () => (await web.state()).pending.length).toBe(1);
  const original = (await web.state()).pending[0]!.id;
  await node.close();
  node = await socket(web, web.created.token);
  await node.hello([{ taskId, state: "running", lastSeq: seq }]);
  node.send(first);
  await node.take("ack");
  expect((await web.state()).pending.map(r => r.id)).toEqual([original]);
  await node.close();
  await decide("deny");
  node = await socket(web, web.created.token);
  await node.hello([{ taskId, state: "running", lastSeq: seq }]);
  await node.take("approval.answer", "r1");
  expect(await node.take("approval.answer", first.requestId)).toMatchObject({ requestId: first.requestId, decision: "deny", note: "用户决定" });
  await ask("Move");
  await decide("once");
  expect(await node.take("approval.answer")).toMatchObject({ decision: "once" });
  await ask("Move");
  expect(await node.take("approval.answer")).toMatchObject({ decision: "once" });
  await ask("Rename");
  await decide("capability");
  expect(await node.take("approval.answer")).toMatchObject({ decision: "capability" });
  await ask("Another");
  expect(await node.take("approval.answer")).toMatchObject({ decision: "once" });
  await web.dispatch("another task");
  const second = (await node.take("task.start")).taskId;
  node.send({ ...first, taskId: second, seq: 1 });
  await node.take("ack");
  await expect.poll(async () => (await web.state()).pending.length).toBe(1);
  const card = (await web.state()).pending[0]!;
  expect((await web.post("/api/permissions/" + card.id, { decision: "always" })).status).toBe(204);
  expect(await node.take("approval.answer")).toMatchObject({ decision: "always", taskId: second });
  expect(await (await web.read("/api/settings/always-allowed")).json()).toEqual({ capabilities: ["node:codex"] });
  await web.dispatch("subsequent task");
  const third = (await node.take("task.start")).taskId;
  node.send({ ...first, taskId: third, seq: 1 });
  await node.take("ack");
  expect(await node.take("approval.answer")).toMatchObject({ decision: "once", taskId: third });
  expect((await web.state()).pending).toEqual([]);
});

const executorBrief = "在 AlterWorkspace 下新建 executor-check.txt，內容寫 ok";
const executorApprovalDefaultMs = 60_000;
const executorApprovalTimeoutMs = 10 * 60_000;

async function executorCommand(command: string, judge: (input: string) => boolean,
  { emptyScope, networkApprovalContext }: { emptyScope?: true; networkApprovalContext?: { host: string; protocol: string } } = {}) {
  let now = Date.now();
  const web = await fixture({ now: () => now, approvalDefaultMs: executorApprovalDefaultMs,
    approvalTimeoutMs: executorApprovalTimeoutMs, judge });
  web.app.settings.set("on");
  const node = await socket(web, web.created.token);
  await node.hello([], { platform: "darwin" });
  await web.dispatch(executorBrief);
  const { taskId, cwd } = await node.take("task.start");
  if (emptyScope) await web.app.main.commit(async tx => {
    const task = (await tx.doc(Tasks, web.app.main.id)).byId[taskId]!;
    (await tx.doc(ScopeDoc, task.conversationId)).items = [];
  }, context);
  const request = { type: "approval.request" as const, taskId, requestId: "exec-approval", seq: 1, at: now,
    ...(!networkApprovalContext && { reviewable: true as const }),
    tool: "exec_command", effect: "irreversible" as const, args: { command, cwd, ...(networkApprovalContext && { networkApprovalContext }) },
    summary: "请求执行命令 " + command };
  node.send(request);
  await node.take("ack");
  const advance = (ms: number) => { now += ms; web.app.harness.resume(); };
  return { web, node, request, advance };
}

it("lets the approval judge match a Codex command to the task brief and cwd when its scope is empty", async () => {
  const judge = vi.fn<(input: string) => boolean>(() => true);
  const { web, node, request } = await executorCommand("printf ok > executor-check.txt", judge, { emptyScope: true });
  await expect.poll(() => judge.mock.calls.length).toBe(1);
  const [input] = judge.mock.lastCall!;
  expect(JSON.parse(input)).toEqual({ statement: [{ tool: "exec_command", purpose: executorBrief, target: "/work" }],
    call: { tool: request.tool, arguments: request.args } });
  expect(await node.take("approval.answer", request.requestId)).toMatchObject({ decision: "once" });
  expect((await web.state()).pending).toEqual([]);
  expect(await approvalStats(web.app.main)).toMatchObject({ modelAllowed: 1, askedUser: 0 });
});

it("keeps an out-of-scope Codex command pending past the default deadline and sends a later allow", async () => {
  const judge = vi.fn(() => false);
  const { web, node, request, advance } = await executorCommand("printf ok > /outside/executor-check.txt", judge);
  await expect.poll(async () => (await web.state()).pending.length).toBe(1);
  const [card] = (await web.state()).pending;
  expect(card).toMatchObject({ taskId: request.taskId, expiresAt: request.at + executorApprovalTimeoutMs });
  await expect.poll(() => web.app.harness.wake()).toEqual({ active: false, at: card!.defaultAt ?? card!.expiresAt });
  advance(executorApprovalDefaultMs + 1);
  await expect.poll(() => web.app.harness.wake()).toEqual({ active: false, at: card!.expiresAt });
  expect(node.frames.filter(frame => frame.type === "approval.answer")).toEqual([]);
  expect((await web.state()).pending[0]).toMatchObject({ id: card!.id });
  expect((await web.state()).pending[0]).not.toHaveProperty("deferred");
  expect(card).not.toHaveProperty("defaultAt");
  expect(judge).toHaveBeenCalledTimes(1);
  expect((await web.post("/api/permissions/" + card!.id, { decision: "once" })).status).toBe(204);
  expect(await node.take("approval.answer", request.requestId)).toMatchObject({ decision: "once" });
});

it("answers an expired Codex approval with a deny and an expiry note", async () => {
  const judge = vi.fn(() => true);
  const { web, node, request, advance } = await executorCommand("curl https://example.test/", judge,
    { networkApprovalContext: { host: "example.test", protocol: "https" } });
  await expect.poll(async () => (await web.state()).pending.length).toBe(1);
  const [card] = (await web.state()).pending;
  expect(judge).not.toHaveBeenCalled();
  advance(card!.expiresAt - request.at);
  expect(await node.take("approval.answer", request.requestId)).toMatchObject({ decision: "deny", note: "Approval expired without a decision" });
  expect((await web.state()).pending).toEqual([]);
});

it("keeps each task bound to its pairing and recovers a sequence gap from the last committed cursor", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello();
  await web.dispatch("keep my events");
  const { taskId } = await node.take("task.start");
  const other = await (await web.post("/api/nodes", { name: "other" })).json();
  const foreign = await socket(web, other.token);
  foreign.send({ ...device, nodeId: randomUUID(), tasks: [{ taskId, lastSeq: 10, state: "ended" }] });
  expect((await foreign.take("welcome")).ackSeq).toEqual({});
  const event = { type: "task.event" as const, taskId, seq: 1, at: 1, kind: "text" as const, text: "owner only" };
  foreign.send(event);
  await foreign.closed;
  node.send({ ...event, seq: 2 });
  await node.closed;
  const again = await socket(web, web.created.token);
  expect(await again.hello([{ taskId, state: "running", lastSeq: 2 }])).toMatchObject({ ackSeq: { [taskId]: 0 } });
  again.send(event);
  again.send({ ...event, seq: 2, text: "second" });
  expect(await again.take("ack")).toMatchObject({ seq: 1 });
  expect(await again.take("ack")).toMatchObject({ seq: 2 });
  const transcript = await (await web.read(`/api/tasks/${taskId}/transcript`)).json();
  expect(transcript.items.map((i: { text: string }) => i.text)).toEqual(["keep my events", "owner only", "second"]);
});

it("cancels a queued task and delivers offline steering only to the surviving task", async () => {
  const web = await fixture();
  await web.dispatch("cancel me");
  await web.dispatch("keep me");
  const [first, second] = (await web.state()).tasks;
  await web.call("task_stop", { taskId: first!.taskId });
  await web.call("task_message", { taskId: second!.taskId, message: "offline note" });
  expect((await web.state()).tasks.map(t => t.status)).toEqual(["interrupted", "queued"]);
  const node = await socket(web, web.created.token);
  await node.hello();
  expect(await node.take("task.start")).toMatchObject({ taskId: second!.taskId });
  expect(await node.take("task.message")).toMatchObject({ taskId: second!.taskId, text: "offline note" });
  expect(node.frames.filter(m => m.type === "task.start")).toEqual([]);
});

it("pings after 20 seconds, renews on pong, and disconnects a silent peer after 60 seconds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
  cleanup.push(() => { vi.useRealTimers(); });
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello();
  const seen = (await web.app.nodes.all())[0]!.lastSeen!;
  await vi.advanceTimersByTimeAsync(20_000);
  const ping = await node.take("ping");
  node.send({ type: "pong", at: ping.at });
  await expect.poll(async () => (await web.app.nodes.all())[0]!.lastSeen).toBeGreaterThan(seen);
  await vi.advanceTimersByTimeAsync(45_000);
  expect((await web.app.nodes.all())[0]?.online).toBe(true);
  await vi.advanceTimersByTimeAsync(15_000);
  await node.closed;
  expect((await web.app.nodes.all())[0]?.online).toBe(false);
});

it("accepts reported executor plugin IDs for dispatch and session queries", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  const harness = "custom-executor";
  await node.hello([], { harnesses: [{ id: harness, state: "ready", available: true, sessions: true }] });
  await web.call("dispatch_task", { brief: "Use the registered plugin", runner: { node: web.created.id }, cwd: "/work" });
  expect(await node.take("task.start")).toMatchObject({ harness });
  const query = web.read(`/api/nodes/${web.created.id}/sessions?harness=${harness}`);
  const request = await node.take("sessions.list");
  expect(request).toMatchObject({ harness });
  node.send({ type: "sessions.result", requestId: request.requestId, harness, sessions: [] });
  const response = await query;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([]);
});

it("matches concurrent HTTP and tool session lists to their replies without task acknowledgments", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello();
  const path = `/api/nodes/${web.created.id}/sessions?harness=dsh`;
  const cwd = "/work/目录 & 项目";
  const http = web.read(path + "&cwd=" + encodeURIComponent(cwd));
  const first = await node.take("sessions.list");
  expect(first).toMatchObject({ harness: "dsh", cwd });
  const tool = web.call("node_sessions", { node: device.name, harness: "dsh" });
  const second = await node.take("sessions.list");
  expect(second.requestId).not.toBe(first.requestId);
  expect(second).not.toHaveProperty("cwd");
  const legacy = { title: "迁移工作", sessionId: "native-1", cwd, updatedAt: 12345 };
  const sessions = [{ ...legacy, inRoots: true }];
  node.send({ type: "sessions.result", requestId: second.requestId, harness: "dsh", sessions: [legacy] });
  await tool;
  const toolOutputs = web.modelInputs.flatMap(input => JSON.parse(input)).filter(m => m.role === "tool").map(m => m.content);
  expect(toolOutputs).toContain(JSON.stringify(sessions));
  node.send({ type: "sessions.result", requestId: first.requestId, harness: "dsh", sessions: [] });
  const response = await http;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([]);
  const listed = web.read(path);
  const { requestId } = await node.take("sessions.list");
  node.send({ type: "sessions.result", requestId, harness: "dsh", sessions });
  expect(await (await listed).json()).toEqual(sessions);
  expect(node.frames.filter(m => m.type === "ack")).toEqual([]);
  expect((await web.state()).pending).toEqual([]);
});

it("reports invalid, offline and unsupported session queries directly, and propagates node failures", async () => {
  const web = await fixture();
  const path = `/api/nodes/${web.created.id}/sessions`;
  expect((await fetch(web.base + path + "?harness=dsh")).status).toBe(401);
  expect((await web.read(path)).status).toBe(400);
  expect((await web.read(path + "?harness=typo")).status).toBe(503);
  expect((await web.read("/api/nodes/missing/sessions?harness=dsh")).status).toBe(404);
  const offline = await web.read(path + "?harness=dsh");
  expect(offline.status).toBe(503);
  expect(await offline.json()).toEqual({ error: "电脑不在线" });
  const node = await socket(web, web.created.token);
  await node.hello();
  await web.call("node_sessions", { node: web.created.id, harness: "codex" });
  expect(web.modelInputs.some(m => m.includes("codex 不支持列出已有会话"))).toBe(true);
  expect((await web.read(path + "?harness=codex")).status).toBe(409);
  expect(node.frames).toEqual([]);
  const failed = web.read(path + "?harness=dsh");
  const { requestId } = await node.take("sessions.list");
  node.send({ type: "sessions.result", requestId, harness: "dsh", sessions: [], error: "代理查询失败" });
  const response = await failed;
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "代理查询失败" });
});

it("times out a session query after 25 seconds and ignores its late reply", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = web.app.nodes.sessions(web.created.id, "dsh");
    const expired = expect(pending).rejects.toMatchObject({ status: 504, message: "查询已有会话超时" });
    const { requestId } = await node.take("sessions.list");
    await vi.advanceTimersByTimeAsync(25_000);
    await expired;
    node.send({ type: "sessions.result", requestId, harness: "dsh", sessions: [] });
  } finally { vi.useRealTimers(); }
  const retry = web.app.nodes.sessions(web.created.id, "dsh");
  const { requestId } = await node.take("sessions.list");
  node.send({ type: "sessions.result", requestId, harness: "dsh", sessions: [] });
  expect(await retry).toEqual([]);
  expect(node.frames).toEqual([]);
});

it("queues an explicit native session without cwd and continues with the ID reported at task end", async () => {
  const web = await fixture();
  await web.call("dispatch_task", { brief: "接着做", permission: "restricted", runner: { node: device.name, harness: "dsh", session: "from-tui" } });
  expect((await web.state()).tasks[0]).toMatchObject({ status: "queued", runner: { node: web.created.id, harness: "dsh", session: "from-tui" } });
  const node = await socket(web, web.created.token);
  await node.hello();
  const start = await node.take("task.start");
  expect(start).toMatchObject({ harness: "dsh", resume: "from-tui" });
  expect(start).not.toHaveProperty("cwd");
  node.send({ type: "task.end", taskId: start.taskId, seq: 1, at: Date.now(), status: "completed",
    reportSource: "finish", report: { summary: "完成", refs: [] }, nativeSessionId: "after-task" });
  await node.take("ack");
  await web.app.main.waitForIdle(context);
  await web.call("dispatch_task", { brief: "再检查", continue_from: start.taskId });
  expect(await node.take("task.start")).toMatchObject({ harness: "dsh", resume: "after-task" });
  await web.call("dispatch_task", { brief: "新任务", permission: "restricted", runner: { node: device.name, harness: "dsh" } });
  expect(await node.take("task.start")).not.toHaveProperty("resume");
});

it("retains the originating silent turn when a queued task eventually reports a failure", async () => {
  const web = await fixture();
  await web.dispatch("silent node");
  expect((await web.state()).tasks[0]).toMatchObject({ status: "queued", originSilent: true });
  const node = await socket(web, web.created.token);
  await node.hello();
  const { taskId } = await node.take("task.start");
  node.send({ type: "task.end", seq: 1, at: Date.now(), taskId, status: "failed", reportSource: "failure",
    report: { summary: "代理进程退出", refs: [] } });
  await node.take("ack");
  await web.app.main.waitForIdle(context);
  const state = await web.state();
  expect(state.tasks[0]).toMatchObject({ taskId, status: "failed", failure: "代理进程退出", reportSource: "failure" });
  expect(web.modelInputs.some(m => m.includes("这是静默模式下派遣的任务") && m.includes("代理进程退出"))).toBe(true);
});

it("lists native sessions alongside live Alter tasks and caches each harness independently", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello([], { capabilities: ["sessions.read"], harnesses: [
    { id: "codex", state: "ready", available: true, sessions: true }, { id: "dsh", state: "ready", available: true, sessions: true }, { id: "pi", state: "missing", available: false },
  ] });
  await web.dispatch("Alter 原生工作");
  const { taskId } = await node.take("task.start");
  node.send({ type: "task.event", taskId, seq: 1, at: Date.now(), kind: "status", nativeSessionId: "native/id 中文", cwd: "/work" });
  await node.take("ack");
  node.send({ type: "approval.request", taskId, requestId: "read-approval", seq: 2, at: Date.now(),
    tool: "exec_command", args: { cmd: "pwd" }, effect: "irreversible", summary: "請確認" });
  await node.take("ack");
  await expect.poll(async () => (await web.state()).pending.length).toBe(1);

  const start = await (await web.read("/api/nodes")).json();
  expect(start[0]).toMatchObject({ id: web.created.id, online: true });
  expect((await fetch(web.base + "/api/sessions")).status).toBe(401);
  async function replyLists() {
    const lists = [await node.take("sessions.list"), await node.take("sessions.list")];
    expect(lists.map(r => r.harness).sort()).toEqual(["codex", "dsh"]);
    for (const { requestId, harness, limit } of lists) {
      expect(limit).toBe(30);
      if (harness === "dsh") node.send({ type: "sessions.result", requestId, harness, sessions: [], error: "代理離線" });
      else node.send({ type: "sessions.result", requestId, harness, sessions: [
        { sessionId: "external", title: "TUI 任務", cwd: "/elsewhere", updatedAt: Date.now() + 100_000, inRoots: false },
        { sessionId: "native/id 中文", title: "原生標題", cwd: "/work", updatedAt: 5 },
      ] });
    }
  }
  const first = web.read("/api/sessions");
  const concurrent = web.read("/api/sessions");
  await replyLists();
  const overview = await (await first).json();
  expect(await (await concurrent).json()).toEqual(overview);
  expect(overview.computers).toEqual([
    { node: web.created.id, name: device.name, online: true, harnesses: [
      { harness: "codex", available: true, sessions: [
        { key: expect.stringMatching(/^[\w:-]+$/), node: web.created.id, harness: "codex", sessionId: "native/id 中文",
          title: "原生標題", cwd: "/work", inRoots: true, managed: true, updatedAt: expect.any(Number), taskId, stage: "needs-you", pending: 1, source: "user" },
        { key: expect.any(String), node: web.created.id, harness: "codex", sessionId: "external",
          title: "TUI 任務", cwd: "/elsewhere", inRoots: false, managed: false, updatedAt: expect.any(Number) },
      ] },
      { harness: "dsh", available: true, sessions: [], error: "代理離線" },
      { harness: "pi", available: false, sessions: [] },
    ] },
    { node: null, name: "Brain", online: true, harnesses: [{ harness: "brain", available: true, sessions: [] }] },
  ]);
  const card = (await web.state()).pending[0]!;
  expect((await web.post("/api/permissions/" + card.id, { decision: "deny" })).status).toBe(204);
  await node.take("approval.answer");
  const cached = await (await web.read("/api/sessions")).json();
  expect(cached.computers[0].harnesses[0].sessions[0]).toMatchObject({ taskId, stage: "running", pending: 0 });
  expect(node.frames.some(frame => frame.type === "sessions.list")).toBe(false);

  const refreshed = web.read("/api/sessions?refresh=1");
  await replyLists();
  expect((await refreshed).status).toBe(200);
  const clock = vi.spyOn(web.app, "now").mockReturnValue(Date.now() + 61_000);
  try {
    const expired = web.read("/api/sessions");
    await replyLists();
    expect((await expired).status).toBe(200);
  } finally { clock.mockRestore(); }

  await web.call("task_stop", { taskId });
  await node.take("task.stop");
  node.send({ type: "task.end", taskId, seq: 3, at: Date.now(), status: "interrupted", reportSource: "failure",
    report: { summary: "# 执行报告\n**结果**\n已整理部分輸出。\n后续内容", refs: [] } });
  await node.take("ack");
  const stopped = await (await web.read("/api/sessions")).json();
  expect(stopped.computers[0].harnesses[0].sessions.find((row: { taskId?: string }) => row.taskId === taskId))
    .toMatchObject({ stage: "stopped", source: "user", headline: "已整理部分輸出", title: "已整理部分輸出" });
});

it("reads native history with an exclusive cursor and explains old nodes and read failures", async () => {
  const web = await fixture();
  let node = await socket(web, web.created.token);
  await node.hello();
  const key = `native:${web.created.id}:dsh:${Buffer.from("other/session 中文").toString("base64url")}`;
  const path = `/api/sessions/${key}/transcript`;
  expect((await fetch(web.base + path)).status).toBe(401);
  expect((await web.read(path + "?since=1.2")).status).toBe(400);
  expect((await web.read("/api/sessions/unknown/transcript")).status).toBe(404);
  const old = await web.read(path);
  expect(old.status).toBe(409);
  expect(await old.json()).toEqual({ error: "节点版本不支持读取会话，请更新节点" });
  await node.close();
  node = await socket(web, web.created.token);
  await node.hello([], { capabilities: ["sessions.read"] });

  const transcript = web.read(path + "?since=21");
  const request = await node.take("sessions.read");
  expect(request).toMatchObject({ harness: "dsh", sessionId: "other/session 中文", since: 21 });
  const items = [{ kind: "assistant", at: 22, text: "後續回覆" }];
  node.send({ type: "sessions.read.chunk", requestId: request.requestId, harness: "dsh", data: JSON.stringify(items).slice(0, 20) });
  node.send({ type: "sessions.read.chunk", requestId: request.requestId, harness: "dsh", data: JSON.stringify(items).slice(20) });
  node.send({ type: "sessions.read.result", requestId: request.requestId, harness: "dsh", cwd: "/elsewhere", inRoots: false, items: [] });
  expect(await (await transcript).json()).toEqual({ items, running: false });

  const future = web.read(path);
  const read = await node.take("sessions.read");
  node.send({ type: "sessions.read.result", requestId: read.requestId, harness: "dsh", items: [], error: "找不到原生会话" });
  const failure = await future;
  expect(failure.status).toBe(502);
  expect(await failure.json()).toEqual({ error: "找不到原生会话" });
});

it("rejects a native session message outside the node's roots before dispatch", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello([], { capabilities: ["sessions.read"] });
  const sessionId = "outside";
  const cwd = "/home/ray/其他專案";
  const key = `native:${web.created.id}:dsh:${Buffer.from(sessionId).toString("base64url")}`;
  const pending = web.post(`/api/sessions/${key}/messages`, { text: "接著聊" });
  const read = await node.take("sessions.read");
  expect(read).toMatchObject({ harness: "dsh", sessionId, limit: 0 });
  node.send({ type: "sessions.read.result", requestId: read.requestId, harness: "dsh", cwd, inRoots: false, items: [] });
  const response = await pending;
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: `這個會話在允許的資料夾之外，只能查看。要接著聊，先在電腦設置裡把 ${cwd} 加進允許的資料夾。`,
  });
  expect((await web.state()).tasks).toEqual([]);
  expect(node.frames.some(frame => frame.type === "task.start")).toBe(false);
});

it("continues native sessions verbatim and steers the established task from both message endpoints", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  await node.hello([], { capabilities: ["sessions.read"] });
  const sessionId = "native";
  const path = `/api/sessions/native:${web.created.id}:dsh:${Buffer.from(sessionId).toString("base64url")}/messages`;
  expect((await web.post(path, { text: "  " })).status).toBe(400);
  expect((await web.post("/api/tasks/missing/messages", { text: "hello" })).status).toBe(404);
  const before = web.modelInputs.length;
  const first = web.post(path, { text: "  第一條\n訊息 " });
  const { requestId } = await node.take("sessions.read");
  node.send({ type: "sessions.read.result", requestId, harness: "dsh", cwd: "/work/subdir", items: [] });
  const started = await node.take("task.start");
  expect(started).toMatchObject({ resume: sessionId, cwd: "/work/subdir", brief: "  第一條\n訊息 ", userMessage: true, permission: "restricted" });
  const response = await first;
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ taskId: started.taskId });

  for (const endpoint of [path, `/api/tasks/${started.taskId}/messages`]) {
    const steered = await web.post(endpoint, { text: "  請繼續  " });
    expect(steered.status).toBe(202);
    expect(await steered.json()).toEqual({ taskId: started.taskId });
    expect(await node.take("task.message")).toMatchObject({ taskId: started.taskId, text: "  請繼續  " });
  }
  expect(web.modelInputs.length).toBe(before);
  const history = await (await web.read(`/api/tasks/${started.taskId}/transcript`)).json();
  expect(history.items).toEqual([
    { kind: "user", text: "  第一條\n訊息 ", at: expect.any(Number) },
    { kind: "user", text: "  請繼續  ", at: expect.any(Number) },
    { kind: "user", text: "  請繼續  ", at: expect.any(Number) },
  ]);
  const live = web.read(path.replace(/messages$/, "transcript"));
  const read = await node.take("sessions.read");
  node.send({ type: "sessions.read.result", requestId: read.requestId, harness: "dsh", items: history.items });
  expect(await (await live).json()).toEqual({ items: history.items, running: true, taskId: started.taskId });
  const doc = await web.app.harness.snapshot(Tasks, web.app.main.id, context);
  expect(doc?.byId[started.taskId]).toMatchObject({ context: "fresh", permission: "restricted" });

  node.send({ type: "task.end", taskId: started.taskId, seq: 1, at: Date.now(), status: "completed",
    reportSource: "last_message", report: { summary: "完成", refs: [] }, nativeSessionId: sessionId, cwd: "/work/subdir" });
  await node.take("ack");
  await web.app.main.waitForIdle(context);
  expect(web.modelInputs).toHaveLength(before);
  const finished = await web.state();
  expect(finished.timeline.some(item => item.kind === "report" && item.taskId === started.taskId)).toBe(false);
  expect(finished.notifications.some(item => item.taskId === started.taskId)).toBe(false);
  expect(finished.ledger.some(item => item.taskId === started.taskId)).toBe(false);
  expect(finished.tasks).toEqual([]);
  const completed = web.read(path.replace(/messages$/, "transcript"));
  const completedRead = await node.take("sessions.read");
  const answer = { kind: "assistant", at: Date.now(), text: "這是原生代理的回覆" } as const;
  node.send({ type: "sessions.read.result", requestId: completedRead.requestId, harness: "dsh", items: [...history.items, answer] });
  expect(await (await completed).json()).toMatchObject({ items: expect.arrayContaining([answer]), running: false });
  const overview = web.read("/api/sessions");
  const listing = await node.take("sessions.list");
  node.send({ type: "sessions.result", requestId: listing.requestId, harness: listing.harness,
    sessions: [{ sessionId, title: "原生會話", cwd: "/work/subdir" }] });
  const [row] = (await (await overview).json()).computers[0].harnesses.find((group: { harness: string }) => group.harness === "dsh").sessions;
  expect(row).toMatchObject({ sessionId, title: "原生會話", managed: false });
  expect(row).not.toHaveProperty("taskId");
  const next = web.post(`/api/tasks/${started.taskId}/messages`, { text: "接著做" });
  const meta = await node.take("sessions.read");
  node.send({ type: "sessions.read.result", requestId: meta.requestId, harness: "dsh", cwd: "/work/subdir", inRoots: true, items: [] });
  const continuation = await node.take("task.start");
  expect(await (await next).json()).toEqual({ taskId: continuation.taskId });
  expect(continuation).toMatchObject({ resume: sessionId, cwd: "/work/subdir", brief: "接著做", permission: "restricted" });
  const resumed = await web.app.harness.snapshot(Tasks, web.app.main.id, context);
  expect(resumed?.byId[continuation.taskId]).toMatchObject({ continuedFrom: started.taskId,
    conversationId: doc?.byId[started.taskId]?.conversationId });
});

it("takes over a native session after local folder authorization and reports until cancellation", async () => {
  const web = await fixture();
  let node = await socket(web, web.created.token);
  await node.hello([], { capabilities: ["sessions.read"] });
  const sessionId = "takeover", title = "工作區清單", cwd = "/other/project";
  const key = `native:${web.created.id}:dsh:${Buffer.from(sessionId).toString("base64url")}`;
  const path = `/api/sessions/${key}`;
  const items = [
    { kind: "user", at: 1, text: "看看專案裡有哪些檔案" },
    { kind: "assistant", at: 2, text: "我整理出一份檔案清單" },
  ] as const;
  async function overview(inRoots: boolean) {
    const pending = web.read("/api/sessions");
    const listing = await node.take("sessions.list");
    node.send({ type: "sessions.result", requestId: listing.requestId, harness: "dsh",
      sessions: [{ sessionId, title, cwd, inRoots }] });
    return (await (await pending).json()).computers[0].harnesses.find((group: { harness: string }) => group.harness === "dsh").sessions[0];
  }
  async function replyRead(inRoots: boolean) {
    const read = await node.take("sessions.read");
    expect(read).toMatchObject({ sessionId, harness: "dsh" });
    node.send({ type: "sessions.read.result", requestId: read.requestId, harness: "dsh", cwd, inRoots, items: [...items] });
    return read;
  }
  expect(await overview(false)).toMatchObject({ key, title, managed: false, inRoots: false });
  const takeover = web.post(path + "/managed", { managed: true });
  expect(await replyRead(false)).toMatchObject({ limit: 20 });
  const denied = await takeover;
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({ error: expect.stringContaining("添加会话工作目录") });
  expect(web.modelInputs).toEqual([]);
  expect((await (await web.read("/api/nodes")).json())[0].roots).toEqual(["/work"]);

  await node.close();
  node = await socket(web, web.created.token);
  await node.hello([], { capabilities: ["sessions.read"], roots: ["/work", cwd] });
  const retry = web.post(path + "/managed", { managed: true });
  await replyRead(true);
  const accepted = await retry;
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ managed: true });
  await web.app.main.waitForIdle(context);
  expect(web.modelInputs).toHaveLength(1);
  expect(web.modelInputs[0]).toContain(`用户把 dsh 会话「${title}」（${device.name}，${cwd}）交给你接管`);
  expect(web.modelInputs[0]).toContain("再问用户需要你做什么。用户可能只是想让你知道。不要自行派任务");
  expect(web.modelInputs[0]).toContain(items[1].text);
  expect(node.frames.some(frame => frame.type === "task.start")).toBe(false);
  expect((await (await web.read("/api/nodes")).json())[0].roots).toEqual(["/work", cwd]);
  expect(await overview(true)).toMatchObject({ key, title, managed: true, inRoots: true });

  const repeat = web.post(path + "/managed", { managed: true });
  await replyRead(true);
  expect((await repeat).status).toBe(200);
  await web.app.main.waitForIdle(context);
  expect(web.modelInputs).toHaveLength(1);

  async function start(text: string) {
    const response = web.post(path + "/messages", { text });
    await replyRead(true);
    const run = await node.take("task.start");
    expect(run).toMatchObject({ resume: sessionId, cwd, brief: text, userMessage: true });
    expect(await (await response).json()).toEqual({ taskId: run.taskId });
    return run.taskId;
  }
  async function end(taskId: string, summary: string) {
    node.send({ type: "task.end", taskId, seq: 1, at: Date.now(), status: "completed", reportSource: "last_message",
      report: { summary, refs: [] }, nativeSessionId: sessionId, cwd });
    await node.take("ack");
    await web.app.main.waitForIdle(context);
  }
  const reported = await start("整理清單");
  await end(reported, "整理完畢");
  const reportedState = await web.state();
  expect(reportedState.timeline).toContainEqual(expect.objectContaining({ kind: "report", taskId: reported }));
  expect(reportedState.notifications).toContainEqual(expect.objectContaining({ kind: "message", taskId: reported }));
  expect(web.modelInputs).toHaveLength(2);
  expect(web.modelInputs[1]).toContain("整理完畢");

  const muted = await start("再核對一遍");
  const cancelled = await web.post(path + "/managed", { managed: false });
  expect(await cancelled.json()).toEqual({ managed: false });
  const running = web.read(path + "/transcript");
  await replyRead(true);
  expect(await (await running).json()).toMatchObject({ running: true, taskId: muted });
  await end(muted, "核對完畢");
  expect(web.modelInputs).toHaveLength(2);
  const state = await web.state();
  expect(state.ledger.map(entry => entry.taskId)).toEqual([reported]);
  expect(state.notifications).toEqual(reportedState.notifications);
  expect(state.timeline.some(entry => entry.kind === "report" && entry.taskId === muted)).toBe(false);
  const listing = (await (await web.read("/api/sessions")).json()).computers[0].harnesses.find((group: { harness: string }) => group.harness === "dsh");
  expect(listing.sessions[0]).toMatchObject({ key, title, managed: false });
  expect(listing.sessions[0]).not.toHaveProperty("taskId");
  const transcript = web.read(path + "/transcript");
  await replyRead(true);
  expect(await (await transcript).json()).toMatchObject({ items, running: false });
});

it("validates managed requests and preserves management across hub restarts", async () => {
  const web = await fixture();
  const sessionId = "persisted";
  const key = `native:${web.created.id}:dsh:${Buffer.from(sessionId).toString("base64url")}`;
  const path = `/api/sessions/${key}/managed`;
  const unauthenticated = await fetch(web.base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"managed":true}' });
  expect(unauthenticated.status).toBe(401);
  for (const input of [{}, { managed: "false" }, { managed: null }, { managed: true, cwd: "/other" }, []]) {
    expect((await web.post(path, input)).status).toBe(400);
  }
  expect((await web.post("/api/sessions/native:bad:dsh:bad!/managed", { managed: true })).status).toBe(404);
  expect((await web.post("/api/sessions/task:missing/managed", { managed: false })).status).toBe(404);
  const offline = await web.post(path, { managed: true });
  expect(offline.status).toBe(409);
  expect(await offline.json()).toEqual({ error: "电脑不在线，无法接管会话" });

  const node = await socket(web, web.created.token);
  await node.hello([], { capabilities: ["sessions.read"] });
  const outsideTakeover = web.post(path, { managed: true });
  const outside = await node.take("sessions.read");
  node.send({ type: "sessions.read.result", requestId: outside.requestId, harness: "dsh", cwd: "/elsewhere", inRoots: false, items: [] });
  const failed = await outsideTakeover;
  expect(failed.status).toBe(409);
  expect(await failed.json()).toEqual({ error: "请先在这台电脑本机添加会话工作目录，再接管会话。" });
  expect(web.modelInputs).toEqual([]);

  const takeover = web.post(path, { managed: true });
  const inside = await node.take("sessions.read");
  node.send({ type: "sessions.read.result", requestId: inside.requestId, harness: "dsh", cwd: "/work", inRoots: true, items: [] });
  expect(await (await takeover).json()).toEqual({ managed: true });
  await web.app.main.waitForIdle(context);
  await node.close();
  await web.close();
  let restarted = await web.reopen();
  await restarted.login();
  async function reconnectAndList(expected: boolean) {
    const peer = await socket(restarted, web.created.token);
    await peer.hello([], { capabilities: ["sessions.read"] });
    const overview = restarted.read("/api/sessions");
    const request = await peer.take("sessions.list");
    peer.send({ type: "sessions.result", requestId: request.requestId, harness: "dsh", sessions: [{ sessionId, cwd: "/work" }] });
    const group = (await (await overview).json()).computers[0].harnesses.find((entry: { harness: string }) => entry.harness === "dsh");
    expect(group.sessions[0]).toMatchObject({ key, managed: expected });
    await peer.close();
  }
  await reconnectAndList(true);
  const release = await restarted.post(path, { managed: false });
  expect(await release.json()).toEqual({ managed: false });
  await restarted.close();
  restarted = await web.reopen();
  await restarted.login();
  await reconnectAndList(false);
  expect(web.modelInputs).toHaveLength(1);
});

it("reuses a finished Brain task conversation and returns incremental transcript items under its task key", async () => {
  const web = await fixture();
  await web.call("dispatch_task", { brief: "初始需求", context: "fresh", permission: "full" });
  await expect.poll(async () => (await web.state()).tasks[0]?.status).toBe("completed");
  const previous = (await web.state()).tasks[0]!;
  const key = "task:" + previous.taskId;
  expect((await web.post(`/api/sessions/${key}/managed`, { managed: false })).status).toBe(409);
  expect(await (await web.post(`/api/sessions/${key}/managed`, { managed: true })).json()).toEqual({ managed: true });
  expect((await (await web.read("/api/sessions")).json()).computers.at(-1).harnesses[0].sessions[0])
    .toMatchObject({ key, managed: true });
  const transcript = `/api/sessions/${key}/transcript`;
  const initial = await (await web.read(transcript)).json();
  expect(initial).toMatchObject({ taskId: previous.taskId, running: false,
    items: expect.arrayContaining([expect.objectContaining({ kind: "user", text: "初始需求" })]) });
  const posted = await web.post(`/api/sessions/${key}/messages`, { text: "  使用者續接  " });
  expect(posted.status).toBe(202);
  const { taskId } = await posted.json();
  expect(taskId).not.toBe(previous.taskId);
  await expect.poll(async () => (await web.state()).tasks.find(task => task.taskId === taskId)?.status).toBe("completed");
  const tasks = (await web.state()).tasks;
  expect(tasks.find(task => task.taskId === taskId)).toMatchObject({
    conversationId: previous.conversationId, continuedFrom: previous.taskId, context: "fresh", permission: "restricted",
  });
  const since = Math.max(...initial.items.map((item: { at: number }) => item.at));
  const continued = await (await web.read(transcript + "?since=" + since)).json();
  expect(continued).toMatchObject({ taskId, running: false,
    items: expect.arrayContaining([expect.objectContaining({ kind: "user", text: "  使用者續接  " })]) });
  expect(continued.items.every((item: { at: number }) => item.at > since)).toBe(true);
});

it("protects OTP before plugin startup and merges failures without message text", async () => {
  const web = await fixture({ deferStart: true });
  const phone = await socket(web, web.created.token);
  const sourceId = "phone-messages";
  await phone.hello([], { ...android, plugins: [{ id: "phone", name: "电话", enabled: true, state: "ok", tools: [] }],
    sources: [{ id: sourceId, adapterId: "phone", name: "短信" }] });
  for (const seq of [1, 2]) {
    phone.send({ type: "source.event", sourceId, seq, at: web.app.now(),
      item: { id: String(seq), title: "secret123", type: "phone.otp", ref: "otp" } });
    expect(await phone.take("source.ack")).toMatchObject({ seq, error: { message: "unavailable" } });
  }
  const notices = (await web.state()).notifications.filter(n => n.id.startsWith("source-failure-"));
  expect(notices).toHaveLength(1);
  expect(JSON.stringify([web.modelInputs, notices])).not.toContain("secret123");
  expect((await web.app.harness.snapshot(Events, web.app.main.id, context))?.entries ?? []).toHaveLength(0);
  await phone.close();
});

it("keeps OTP out of triage, updates a live ring across nodes, and reads only the selected phone", async () => {
  const web = await fixture();
  const other = await socket(web, web.created.token);
  await other.hello([], { ...android, capabilities: ["notifications.sync"] });
  expect((await other.take("notifications.sync")).items).toEqual([]);
  const pairing = (await web.app.nodes.create("Phone"))!;
  const phone = await socket(web, pairing.token);
  const sourceId = "phone-messages";
  await phone.hello([], { ...android, plugins: [{ id: "phone", name: "电话短信", enabled: true, state: "ok", tools: [
    ...["phone_sms", "phone_calls"].map(name => ({ name, effect: "read" as const, directCallers: ["adapter" as const],
      inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false } })),
    { name: "phone_send_sms", effect: "irreversible", directCallers: ["adapter"], inputSchema: { type: "object" }, explicitApproval: true },
  ] }], sources: [{ id: sourceId, adapterId: "phone", name: "短信与未接来电" }] });
  const send = async (seq: number, type: string, title: string, ref: string) => {
    phone.send({ type: "source.event", sourceId, seq, at: web.app.now(), item: { id: String(seq), title, type, ref } });
    expect(await phone.take("source.ack")).toEqual({ type: "source.ack", seq });
  };
  await send(1, "phone.ringing", "来电：未知号码", "ring");
  expect((await other.take("notifications.sync")).items).toMatchObject([{ ongoing: true }]);
  const desktop = await web.read("/api/events?native=1");
  const reader = desktop.body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("来电：未知号码");
  } finally { await reader.cancel(); }
  const feed = await stream(web.read);
  await send(2, "phone.silenced", "静音", "ring");
  expect((await other.take("notifications.sync")).items).toMatchObject([{ title: "来电：未知号码（已静音）", state: { muted: true }, ongoing: true }]);
  await send(3, "phone.ringing", "来电：张三", "ring");
  expect((await other.take("notifications.sync")).items).toMatchObject([{ title: "来电：张三（已静音）", ongoing: true }]);
  await feed.seen(e => e.event === "notifications" && e.data.some(n => n.ongoing && n.title === "来电：张三（已静音）"));
  const updated = await web.read("/api/events?native=1");
  const phoneStream = updated.body!.getReader();
  try {
    expect(new TextDecoder().decode((await phoneStream.read()).value)).toContain("来电：张三（已静音）");
  } finally { await phoneStream.cancel(); }
  await send(4, "phone.ended", "结束", "ring");
  expect((await other.take("notifications.sync")).items).toEqual([]);
  await feed.seen(e => e.event === "notifications" && e.data.some(n => n.dismissed && !n.ongoing && n.state?.muted && n.title === "来电已结束 · 张三（已静音）"));
  await send(5, "phone.otp", "短信：银行", "012345");
  expect((await other.take("notifications.sync")).items).toMatchObject([{ title: "验证码：012345" }]);
  expect((await web.app.harness.snapshot(Events, web.app.main.id, context))?.entries ?? []).toEqual([]);
  expect(web.modelInputs).toEqual([]);
  await send(6, "phone.missed", "未接来电：张三", "missed");
  expect((await web.app.harness.snapshot(Events, web.app.main.id, context))?.entries).toMatchObject([{ author: "external" }]);
  expect((await other.take("notifications.sync")).items).toEqual(expect.arrayContaining([expect.objectContaining({ title: "未接来电：张三" })]));
  await send(7, "sms", "短信：张三", "sms");
  // Web delivery receipts can republish the previous snapshot before the SMS arrives.
  await expect.poll(() => other.frames.findLast(frame => frame.type === "notifications.sync")).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ title: "短信：张三", nodeId: pairing.id })]),
  });
  expect((await web.app.harness.snapshot(Events, web.app.main.id, context))?.entries).toHaveLength(2);
  await web.post("/api/plugin-grants", { pluginId: "phone", capability: "notify", granted: false });
  phone.send({ type: "source.event", sourceId, seq: 8, at: web.app.now(), item: { id: "8", title: "仅分流", type: "sms" } });
  expect(await phone.take("source.ack")).toMatchObject({ error: { code: "capability_denied" } });
  expect((await web.state()).notifications.some(n => n.title === "仅分流")).toBe(false);
  expect((await web.app.harness.snapshot(Events, web.app.main.id, context))?.entries).toHaveLength(2);
  const action = web.app.capabilities.toolActions.get(nodeCapability(pairing.id, "phone") + "_phone_send_sms");
  expect(action?.explicitApproval?.({})).toBeDefined();
  const path = "/api/nodes/" + pairing.id + "/plugins/phone/tools/phone_";
  expect((await web.post(path + "calls", { category: "other" })).status).toBe(400);
  expect((await web.post(path + "sms", { limit: 101 })).status).toBe(400);
  for (const resource of ["sms", "calls"]) {
    const response = web.post(path + resource, { limit: 2 });
    const call = await phone.take("tool.call");
    expect(call).toMatchObject({ toolName: "phone_" + resource, expectedEffect: "read", args: { limit: 2 } });
    phone.send({ type: "tool.result", callId: call.callId, ok: true,
      content: JSON.stringify({ status: "empty", message: "状态：空结果", items: [] }) });
    expect(JSON.parse((await (await response).json()).output)).toMatchObject({ status: "empty", items: [] });
  }
  await phone.close();
  await expect.poll(async () => (await web.post(path + "sms", {})).status).toBe(409);
});

it("limits paired clients to user actions, checks effects and separates direct requests from model approvals", async () => {
  const web = await fixture();
  const phone = await socket(web, web.created.token);
  const plugin: NodePluginReport = { id: "phone", name: "电话短信", enabled: true, state: "ok", tools: [
    { name: "phone_contacts", effect: "read", directCallers: ["adapter"], inputSchema: { type: "object",
      properties: { query: { type: "string" }, limit: { type: "integer" } }, additionalProperties: false } },
    { name: "phone_dial", effect: "irreversible", directCallers: ["adapter"], explicitApproval: true,
      inputSchema: { type: "object", properties: { number: { type: "string", pattern: "^[+]?[0-9]+$" } }, required: ["number"] } },
    { name: "phone_send_sms", effect: "irreversible", directCallers: ["adapter"], explicitApproval: true,
      inputSchema: { type: "object", properties: { number: { type: "string" }, text: { type: "string", pattern: "\\S" },
        subscriptionId: { type: "integer" } }, required: ["number", "text"], additionalProperties: false } },
    ...["phone_hangup", "phone_answer", "phone_silence"].map(name => ({ name, effect: "irreversible" as const,
      directCallers: ["adapter" as const, "user" as const], inputSchema: { type: "object", properties: {}, additionalProperties: false },
      explicitApproval: true })),
  ] };
  await phone.hello([], { ...android, plugins: [plugin], sources: [] });
  const path = "/api/nodes/" + web.created.id + "/plugins/phone/tools/phone_";
  const number = "+12345";
  for (const name of ["phone_dial", "phone_send_sms", "phone_hangup", "phone_answer", "phone_silence"]) {
    const action = web.app.capabilities.toolActions.get(nodeCapability(web.created.id, "phone") + "_" + name);
    expect(action?.explicitApproval?.({ number })).toBeDefined();
  }
  expect((await fetch(web.base + path + "send_sms", { method: "POST", headers: { "Content-Type": "application/json",
    Authorization: "Bearer " + web.created.token }, body: JSON.stringify({ number, text: "hello" }) })).status).toBe(403);
  expect((await web.post(path + "send_sms", { number, text: " " })).status).toBe(400);
  expect((await web.post(path + "send_sms", { number, text: "hi", subscriptionId: 0.1 })).status).toBe(400);
  expect((await web.post(path + "dial", { number: "*123#" })).status).toBe(400);
  for (const op of ["hangup", "answer", "silence"]) {
    const invoked = fetch(web.base + path + op, { method: "POST", headers: {
      Authorization: "Bearer " + web.created.token } });
    const action = await phone.take("tool.call");
    expect(action.toolName).toBe("phone_" + op);
    phone.send({ type: "tool.result", callId: action.callId, ok: true, content: "done" });
    expect((await invoked).status).toBe(200);
    expect((await web.post(path + op, { number })).status).toBe(400);
    expect((await fetch(web.base + path + op, { method: "POST", headers: {
      cookie: web.sessionCookie(), origin: "https://other.example" } })).status).toBe(403);
  }
  expect((await web.post(path + "contacts", { since: 1 })).status).toBe(400);
  const contacts = web.post(path + "contacts", { query: "Ray", limit: 1 });
  const lookup = await phone.take("tool.call");
  expect(lookup).toMatchObject({ toolName: "phone_contacts", expectedEffect: "read", args: { query: "Ray", limit: 1 } });
  const page = { status: "ok", message: "成功", items: [{ id: "3", name: "Ray", number }], nextCursor: "0@3" };
  phone.send({ type: "tool.result", callId: lookup.callId, ok: true, content: JSON.stringify(page) });
  expect(JSON.parse((await (await contacts).json()).output)).toEqual(page);
  for (const [resource, toolName, input, args, message] of [
    ["send_sms", "phone_send_sms", { number, text: "hi", subscriptionId: 2 }, { number, text: "hi", subscriptionId: 2 }, "已提交，不代表已送达"],
    ["dial", "phone_dial", { number }, { number }, "通话在手机上进行"],
    ["hangup", "phone_hangup", {}, {}, "已请求挂断"],
    ["answer", "phone_answer", {}, {}, "已在手机上接通并开启免提，声音在手机上"],
    ["silence", "phone_silence", {}, {}, "已请求停止当前来电铃声，未挂断"],
  ] as const) {
    const response = web.post(path + resource, input);
    const call = await phone.take("tool.call");
    expect(call).toMatchObject({ toolName, expectedEffect: "irreversible" });
    expect(call.args).toEqual(args);
    phone.send({ type: "tool.result", callId: call.callId, ok: true, content: message });
    expect(await (await response).json()).toEqual({ output: message, attachmentIds: [] });
  }
  const invalid = web.post(path + "send_sms", { number, text: "hi" });
  const sms = await phone.take("tool.call");
  phone.send({ type: "tool.result", callId: sms.callId, ok: true, content: "" });
  expect((await (await invalid).json()).error).toContain("请先核对手机短信");
  const denied = fetch(web.base + path + "answer", { method: "POST", headers: { cookie: web.sessionCookie() } });
  const request = await phone.take("tool.call");
  expect(request).toMatchObject({ toolName: "phone_answer", args: {} });
  phone.send({ type: "tool.result", callId: request.callId, ok: true, isError: true, content: "已在手机上接通，但未确认免提" });
  const failure = await denied;
  expect(failure.status).toBe(502);
  expect(await failure.json()).toEqual({ error: "已在手机上接通，但未确认免提" });
  phone.send({ type: "plugins.state", plugins: [{ ...plugin, state: "error", detail: "缺少权限", tools: [
    { name: "phone_answer", effect: "irreversible", directCallers: ["adapter"], inputSchema: { type: "object" } },
    { name: "phone_contacts", effect: "read", directCallers: ["user"], inputSchema: { type: "object" } },
    { name: "phone_dial", effect: "read", directCallers: ["adapter"], inputSchema: { type: "object" } },
  ] }] });
  await expect.poll(async () => (await web.app.nodes.all())[0]?.plugins?.[0]?.state).toBe("error");
  expect((await web.post(path + "answer", { caller: "adapter" })).status).toBe(403);
  expect((await web.post(path + "contacts", {})).status).toBe(403);
  expect((await web.post(path + "dial", { number })).status).toBe(502);
  expect(phone.frames.some(f => f.type === "tool.call")).toBe(false);
});

it("relays a single remote call, clears ringing, and releases both ends on disconnect", async () => {
  const web = await fixture();
  const phone = await socket(web, web.created.token);
  await phone.hello([], { ...android, capabilities: ["notifications.sync"],
    plugins: [{ id: "phone", name: "电话短信", enabled: true, state: "ok", streams: [{ id: "audio", kind: "audio", direction: "duplex" }], tools: [] }],
    sources: [{ id: "phone-messages", adapterId: "phone", name: "来电" }] });
  await phone.take("notifications.sync");
  phone.send({ type: "source.event", sourceId: "phone-messages", seq: 1, at: web.app.now(),
    item: { id: "1", title: "来电：张三", type: "phone.ringing", ref: "ring" } });
  await phone.take("source.ack");
  expect((await phone.take("notifications.sync")).items).toMatchObject([{ ongoing: true }]);
  const url = web.base.replace("http:", "ws:") + "/api/nodes/" + web.created.id + "/streams/phone/audio";
  const headers = { cookie: web.sessionCookie(), origin: web.base };
  const wrongPort = { ...headers, cookie: headers.cookie.replace(/^alter_session_\d+=/, "alter_session_1=") };
  for (const [status, auth] of [[401, {}], [401, wrongPort], [403, { ...headers, origin: "https://other.example" }]] as const) {
    const socket = new WebSocket(url, { headers: auth });
    const [, res] = await once(socket, "unexpected-response");
    expect(res.statusCode).toBe(status);
    res.resume();
  }
  function connect() {
    const client = new WebSocket(url, { headers });
    cleanup.push(() => client.terminate());
    client.once("open", () => client.send(JSON.stringify({ type: "stream.start", iceServers })));
    return client;
  }
  const iceServers = [{ urls: "stun:example.org" }];
  const client = connect();
  const start = await phone.take("stream.start");
  const { streamId } = start;
  expect(start).toMatchObject({ iceServers, pluginId: "phone", stream: "audio" });
  const offer = { type: "rtc.signal", signal: { type: "offer", sdp: "offer" } };
  client.send(JSON.stringify(offer));
  const candidate = { type: "rtc.signal", signal: { type: "candidate", candidate: null } } as const;
  client.send(JSON.stringify(candidate));
  const busy = connect();
  const [code, reason] = await once(busy, "close");
  expect([code, reason.toString()]).toEqual([4409, "流已被占用"]);
  expect(phone.frames.some(f => f.type === "rtc.signal")).toBe(false);
  const ready = once(client, "message");
  phone.send({ type: "stream.started", ok: true, streamId });
  expect(JSON.parse((await ready)[0])).toEqual({ type: "stream.ready", streamId });
  expect((await phone.take("notifications.sync")).items).toEqual([]);
  expect(await phone.take("rtc.signal")).toEqual({ ...offer, streamId });
  expect(await phone.take("rtc.signal")).toEqual({ ...candidate, streamId });
  const other = await socket(web, (await web.app.nodes.create("other"))!.token);
  await other.hello([], { nodeId: randomUUID(), name: "other" });
  const down = once(client, "message");
  other.send({ type: "rtc.signal", streamId, signal: { type: "answer", sdp: "foreign" } });
  phone.send({ type: "rtc.signal", streamId, signal: { type: "answer", sdp: "answer" } });
  expect(JSON.parse((await down)[0])).toEqual({ type: "rtc.signal", signal: { type: "answer", sdp: "answer" } });
  client.send(JSON.stringify(candidate));
  expect(await phone.take("rtc.signal")).toEqual({ ...candidate, streamId });
  const ice = once(client, "message");
  phone.send({ ...candidate, streamId });
  expect(JSON.parse((await ice)[0])).toEqual(candidate);
  client.terminate();
  expect(await phone.take("stream.stop")).toEqual({ type: "stream.stop", streamId });
  const next = new WebSocket(url, { headers: { Authorization: "Bearer " + web.created.token } });
  cleanup.push(() => next.terminate());
  next.once("open", () => next.send(JSON.stringify({ type: "stream.start", iceServers })));
  const takeover = await phone.take("stream.start");
  expect(takeover.streamId).not.toBe(streamId);
  const closed = once(next, "close"), ended = once(next, "message");
  phone.send({ type: "stream.ended", streamId, reason: "stale" });
  phone.send({ type: "stream.ended", streamId: takeover.streamId, reason: "对方挂断" });
  expect(JSON.parse((await ended)[0])).toEqual({ type: "stream.ended", reason: "对方挂断" });
  expect((await closed)[0]).toBe(1000);
  const duplicate = connect();
  const rejected = await phone.take("stream.start");
  const rejection = once(duplicate, "close");
  duplicate.send(JSON.stringify(offer));
  duplicate.send(JSON.stringify(offer));
  expect((await rejection)[0]).toBe(1008);
  expect(await phone.take("stream.stop")).toEqual({ type: "stream.stop", streamId: rejected.streamId });
  expect(phone.frames.some(f => f.type === "rtc.signal")).toBe(false);
  const last = connect();
  await phone.take("stream.start");
  const lost = once(last, "message"), failed = once(last, "close");
  await phone.close();
  expect(JSON.parse((await lost)[0])).toEqual({ type: "stream.ended", reason: "节点断开" });
  expect((await failed)[0]).toBe(1011);
});

it("applies approval and direct caller policy on hello and state updates", async () => {
  const web = await fixture();
  const peer = await socket(web, web.created.token);
  const tool = { name: "change", effect: "irreversible", explicitApproval: true } as const;
  await peer.hello([], { ...android, plugins: [{ ...native, tools: [tool] }] });
  const action = () => web.app.capabilities.toolActions.get(nodeCapability(web.created.id, native.id) + "_change");
  expect(action()?.explicitApproval?.({})).toEqual({});
  const path = "/api/nodes/" + web.created.id + "/plugins/reader/tools/change";
  expect((await web.post(path, {})).status).toBe(403);
  peer.send({ type: "plugins.state", plugins: [{ ...native, tools: [{ ...tool, explicitApproval: false, directCallers: ["user"] }] }] });
  await expect.poll(() => action()?.explicitApproval).toBeUndefined();
  expect((await web.post(path, {})).status).toBe(403);
  peer.send({ type: "plugins.state", plugins: [{ ...native, tools: [{ ...tool, directCallers: ["user"],
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "integer" } } } }] }] });
  await expect.poll(() => action()?.explicitApproval?.({})).toEqual({});
  expect((await web.post(path, { id: "1" })).status).toBe(400);
  expect(peer.frames.some(frame => frame.type === "tool.call")).toBe(false);
  const pending = web.post(path, { id: 1 });
  const request = await peer.take("tool.call");
  expect(request).toMatchObject({ expectedEffect: "irreversible", args: { id: 1 } });
  peer.send({ type: "tool.result", callId: request.callId, ok: true, content: "done" });
  expect(await (await pending).json()).toEqual({ output: "done", attachmentIds: [] });
  const capability = nodeCapability(web.created.id, native.id);
  await web.app.main.commit(async tx => {
    (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push(capability);
  }, context);
  await web.call("enable_tool", { capability });
  for (const id of [2, 3]) {
    const call = web.call(capability + "_change", { id });
    await expect.poll(async () => (await web.state()).pending).toMatchObject([{ onceOnly: true, arguments: { id } }]);
    expect(peer.frames.some(frame => frame.type === "tool.call")).toBe(false);
    const [req] = (await web.state()).pending;
    await web.post("/api/permissions/" + req!.id, { decision: "once" });
    const approved = await peer.take("tool.call");
    peer.send({ type: "tool.result", callId: approved.callId, ok: true, content: "done" });
    await call;
  }
  peer.ws.send(JSON.stringify({ type: "plugins.state", plugins: [{ ...native, tools: [{ ...tool, explicitApproval: 1 }] }] }));
  expect((await peer.closed)[0]).toBe(1002);
});

it("rejects undeclared streams and stops a live audio stream when its plugin is disabled", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  const plugin: NodePluginReport = { id: "meter", name: "Meter", enabled: true, state: "ok", tools: [],
    streams: [{ id: "audio", kind: "audio", direction: "send" }] };
  await node.hello([], { desktopPluginVersion: 1, plugins: [plugin] });
  function connect(stream: string) {
    const ws = new WebSocket(web.base.replace("http:", "ws:") + "/api/nodes/" + web.created.id + "/streams/meter/" + stream,
      { headers: { cookie: web.sessionCookie(), origin: web.base } });
    cleanup.push(() => ws.terminate());
    return ws;
  }
  expect((await once(connect("audio"), "close"))[0]).toBe(1008);
  const grant = (granted: boolean) => web.post("/api/plugin-grants", { pluginId: "meter", capability: "stream", granted });
  expect((await grant(true)).ok).toBe(true);
  expect((await once(connect("missing"), "close"))[0]).toBe(1011);
  expect(node.frames.some(f => f.type === "stream.start")).toBe(false);
  for (const message of [Buffer.alloc(1), "bad", JSON.stringify({ type: "rtc.signal", signal: { type: "offer", sdp: "early" } })]) {
    const invalid = connect("audio");
    invalid.once("open", () => invalid.send(message));
    expect([1003, 1007, 1008]).toContain((await once(invalid, "close"))[0]);
  }
  const client = connect("audio");
  client.once("open", () => client.send(JSON.stringify({ type: "stream.start", iceServers: [] })));
  const start = await node.take("stream.start");
  expect(start).toMatchObject({ pluginId: "meter", stream: "audio", iceServers: [] });
  const ready = once(client, "message");
  node.send({ type: "stream.started", streamId: start.streamId, ok: true });
  expect(JSON.parse((await ready)[0]).type).toBe("stream.ready");
  const revoked = once(client, "close");
  expect((await grant(false)).ok).toBe(true);
  expect((await node.take("stream.stop")).streamId).toBe(start.streamId);
  expect((await revoked)[0]).toBe(1008);
  expect((await once(connect("audio"), "close"))[0]).toBe(1008);
  const page = await (await web.read("/api/plugin-grants/ledger?limit=1")).json();
  expect(page.items).toMatchObject([{ pluginId: "meter", nodeId: web.created.id, capability: "stream", result: "deny", reason: "not_granted" }]);
  expect((await (await web.read("/api/plugin-grants/ledger?limit=1&before=" + page.nextBefore)).json()).items)
    .toMatchObject([{ result: "revoke" }]);
  expect((await grant(true)).ok).toBe(true);
  const resumed = connect("audio");
  resumed.once("open", () => resumed.send(JSON.stringify({ type: "stream.start", iceServers: [] })));
  const restarted = await node.take("stream.start");
  const closed = once(resumed, "close");
  node.send({ type: "plugins.state", plugins: [{ ...plugin, enabled: false, state: "off" }] });
  expect((await node.take("stream.stop")).streamId).toBe(restarted.streamId);
  expect((await closed)[0]).toBe(1008);
});

it("revokes live notices across restarts, audits refusal and allows the next ring after regrant", async () => {
  const web = await fixture();
  const phone = await socket(web, web.created.token);
  const sourceId = "phone-messages";
  const hello: Partial<Hello> = { ...android, plugins: [{ id: "phone", name: "电话短信", enabled: true, state: "ok", tools: [] }],
    sources: [{ id: sourceId, adapterId: "phone", name: "来电" }] };
  await phone.hello([], hello);
  const path = "/api/plugin-grants";
  const change = { pluginId: "phone", capability: "notify.live", granted: false };
  expect((await web.post(path, { ...change, capability: "sync" })).status).toBe(200);
  const ring = (seq: number) => ({ type: "source.event" as const, seq, sourceId, at: Date.now(),
    item: { id: String(seq), ref: String(seq), title: "来电：张三", type: "phone.ringing" } });
  phone.send(ring(1));
  await phone.take("source.ack");
  expect((await web.state()).notifications.some(n => n.ongoing)).toBe(true);
  expect((await web.post(path, change)).ok).toBe(true);
  expect((await web.state()).notifications.some(n => n.ongoing)).toBe(false);
  await phone.close();
  await web.close();
  const next = await web.reopen();
  await next.login();
  expect(await (await next.read(path)).json()).toMatchObject([{ pluginId: "phone", hostCapabilities: [
    { capability: "notify", granted: true }, { capability: "notify.live", granted: false }, { capability: "stream", granted: true },
    { capability: "speech.asr", granted: true }, { capability: "model", granted: true },
    { capability: "speech.tts", granted: true }, { capability: "sync", granted: false },
    { capability: "records", granted: true }, { capability: "schedule", granted: true },
  ] }]);
  const peer = await socket(next, web.created.token);
  await peer.hello([], hello);
  peer.send(ring(2));
  expect(await peer.take("source.ack")).toMatchObject({ seq: 2, error: { code: "capability_denied" } });
  expect((await (await next.read(path + "/ledger?limit=1")).json()).items).toMatchObject([
    { pluginId: "phone", nodeId: web.created.id, capability: "notify.live", result: "deny", reason: "not_granted" },
  ]);
  expect((await next.post(path, { ...change, granted: true })).ok).toBe(true);
  peer.send(ring(3));
  expect(await peer.take("source.ack")).toEqual({ type: "source.ack", seq: 3 });
  expect((await next.state()).notifications.some(n => n.ongoing)).toBe(true);
});

it("links an authenticated recording upload to its device and runs online ASR and the task chain", async () => {
  const { installedPlugins } = await import("../src/plugins.ts");
  const { createServer } = await import("node:http");
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url !== "/gateway/llm/v1/audio/transcriptions" || req.headers.authorization !== "Bearer brain.test" ||
        Buffer.concat(chunks).readUInt32LE(40) !== 320) return res.writeHead(400).end();
    res.setHeader("x-alter-speech-usage", "12,4");
    res.end(JSON.stringify({ text: "明天见" }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  cleanup.push(() => { gateway.close(); });
  const address = gateway.address();
  if (!address || typeof address === "string") throw Error();
  const web = await setup(({ model, messages }, res) => say(res,
    model === "offline/task" && JSON.stringify(messages).includes("明天见") ? "约定明天见面" : "unexpected"),
  false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, {
    ALTER_LLM_BASE_URL: "http://127.0.0.1:" + address.port + "/gateway/llm/v1", ALTER_LLM_API_KEY: "brain.test",
  }));
  await web.login();
  const node = (await web.app.nodes.create("recorder"))!;
  const client = await socket(web, node.token);
  await client.hello([], { ...android, sources: [], plugins: [{ ...native, id: "phone" }] });
  const id = randomUUID(), path = "/api/records/phone/" + id;
  const upload = (id: string) => fetch(web.base + "/api/node/plugins/phone/upload", { method: "POST",
    headers: { authorization: "Bearer " + node.token, "Content-Type": "application/json" },
    body: JSON.stringify({ id, start: Date.now(), callId: "1", index: 0, last: true, pcm: Buffer.alloc(960).toString("base64") }) });
  expect((await upload(id)).status).toBe(200);
  expect((await fetch(web.base + path, { headers: { authorization: "Bearer " + node.token } })).status).toBe(401);
  await expect.poll(async () => (await web.read(path)).json()).toMatchObject({ item: { nodeId: node.id, raw: { summary: "约定明天见面" } } });
  expect((await (await web.read(path + "/attachment")).arrayBuffer()).byteLength).toBe(1004);
  const usage = (await web.app.pluginAI.usage()).plugins.find(p => p.pluginId === "phone")!;
  expect(usage.usedCalls).toBe(2);
  expect(usage.inputTokens).toBeGreaterThanOrEqual(12);
  expect(usage.outputTokens).toBeGreaterThanOrEqual(4);
  const owner = { pluginId: "phone", nodeId: node.id, capability: "model" };
  expect((await web.app.nodes.grantLedger(100, 80)).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ ...owner, result: "grant", reason: "default" }),
    expect.objectContaining({ ...owner, capability: "speech.asr", result: "grant", reason: "default" }),
    expect.objectContaining({ ...owner, capability: "speech.asr", result: "allow", usage: expect.objectContaining({ usedCalls: 1 }) }),
    expect.objectContaining({ ...owner, result: "allow", usage: expect.objectContaining({ usedCalls: 2 }) }),
  ]));

  await web.app.nodes.setGrant("phone", "model", false);
  client.send({ type: "plugins.state", plugins: [{ ...native, id: "phone" }] });
  const second = randomUUID(), retry = "/api/records/phone/" + second;
  expect((await upload(second)).status).toBe(200);
  // The transcription queue spaces consecutive uploads by 6.1 seconds.
  await expect.poll(async () => (await web.read(retry)).json(), { timeout: 10000 })
    .toMatchObject({ item: { status: "summary_failed", raw: { transcript: "明天见" } } });
  expect((await web.app.nodes.grantLedger(100, 80)).items.filter(i => i.capability === "model").slice(0, 1)).toMatchObject([
    { ...owner, result: "deny", reason: "not_granted", usage: { usedCalls: 3 } },
  ]);
  await web.app.nodes.setGrant("phone", "model", true);
  await web.app.nodes.setGrant("phone", "sync", true);
  expect((await web.post("/api/plugins/phone/records/" + second + "/retry", {})).status).toBe(202);
  await expect.poll(async () => (await web.read(retry)).json()).toMatchObject({ item: { status: "ready", raw: { summary: "约定明天见面" } } });
  await expect.poll(async () => (await web.app.pluginAI.usage()).plugins).toContainEqual(expect.objectContaining({ pluginId: "phone", usedCalls: 5 }));
  expect(await web.app.nodes.pluginAI(node.id, "phone").sync({ op: "read" })).toEqual({
    version: 1, documents: { latestRecording: { id: second, status: "ready" } },
  });
}, 15000);

it("binds host AI calls to the sending device and enforces grants on each call", async () => {
  const web = await fixture();
  const node = await socket(web, web.created.token);
  const plugin = { ...native, hostCapabilities: [
    { capability: "model" as const, purpose: "摘要" },
  ] };
  await node.hello([], { desktopPluginVersion: 1, plugins: [plugin] });
  await web.app.nodes.setGrant(plugin.id, "model", true);
  const host = web.app.nodes.pluginAI(web.created.id, plugin.id);
  const summarize = () => host.model({ chain: "main", instructions: "只做摘要", prompt: "转写内容" });
  expect(await summarize()).toBe("收到");
  expect(JSON.parse(web.modelInputs.at(-1)!)).toMatchObject([
    { role: "system", content: "只做摘要" }, { role: "user", content: "转写内容" },
  ]);
  node.send({ type: "plugins.state", plugins: [{ ...plugin, enabled: false }] });
  await expect.poll(async () => (await web.app.nodes.all()).find(n => n.id === web.created.id)?.plugins?.[0]?.enabled).toBe(false);
  await expect(summarize()).rejects.toThrow("plugin_disabled");
}, 20000);

it("requires a distinct speech grant and cancels the PCM request on revocation", async () => {
  const { pluginSpeech } = await import("../src/speech.ts");
  const { createServer } = await import("node:http");
  let calls = 0;
  const gateway = createServer((req, res) => {
    req.resume();
    if (req.url !== "/gateway/llm/v1/audio/speech") return res.writeHead(404).end();
    res.setHeader("Trailer", "x-alter-speech-usage");
    res.write(Buffer.from([1, 2]));
    if (++calls === 2) {
      res.addTrailers({ "x-alter-speech-usage": "3,7" });
      res.end();
    }
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  cleanup.push(() => { gateway.closeAllConnections(); gateway.close(); });
  const address = gateway.address();
  if (!address || typeof address === "string") throw Error();
  const web = await fixture();
  const client = await socket(web, web.created.token);
  await client.hello([], { ...android, plugins: [{ ...native, hostCapabilities: [{ capability: "speech.tts", purpose: "朗读" }] }] });
  const speech = pluginSpeech(web.app.nodes, { ALTER_LLM_BASE_URL: "http://127.0.0.1:" + address.port + "/gateway/llm/v1",
    ALTER_LLM_API_KEY: "brain.test" }, native.id);
  const signal = AbortSignal.timeout(3000);
  const grant = (granted: boolean) => web.post("/api/plugin-grants", { pluginId: native.id, capability: "speech.tts", granted });
  await expect(speech.synthesize(web.created.id, { text: "你好" }, signal)).rejects.toThrow("not_granted");
  expect((await grant(true)).ok).toBe(true);
  expect(await web.app.pluginAI.configure(native.id, 2000000, 1)).toBe("ok");
  const received: number[] = [];
  await expect(speech.streamPcm(web.created.id, { text: "你好" }, signal, async bytes => {
    received.push(...bytes);
    await grant(false);
  })).rejects.toThrow("cancelled");
  expect(received).toEqual([1, 2]);
  expect(signal.aborted).toBe(false);
  expect((await grant(true)).ok).toBe(true);
  await expect(speech.synthesize(web.created.id, { text: "你好" }, signal)).rejects.toThrow("quota_exceeded");
  expect((await web.app.nodes.grantLedger(100, 1)).items).toMatchObject([
    { capability: "speech.tts", result: "deny", reason: "quota_exceeded", usage: { dailyCallLimit: 1, usedCalls: 1 } },
  ]);
  expect(await web.app.pluginAI.configure(native.id, 2000000, 2)).toBe("ok");
  await speech.streamPcm(web.created.id, { text: "你好" }, signal, async () => {});
  expect((await web.app.pluginAI.usage()).plugins).toContainEqual(expect.objectContaining({
    pluginId: native.id, dailyCallLimit: 2, usedCalls: 2, inputTokens: 3, outputTokens: 7,
  }));
  expect(calls).toBe(2);
});

it("answers a ring through metered speech, streams the first PCM before EOF and files a tool-free model report", async () => {
  const { installedPlugins } = await import("../src/plugins.ts");
  const { createServer } = await import("node:http");
  const spoken: string[] = [];
  const tone = Buffer.alloc(9600);
  for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(8000 * Math.sin(i * Math.PI / 12)), 2 * i);
  let release: (() => void) | undefined;
  const hub = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const body = Buffer.concat(chunks);
    if (req.url?.endsWith("transcriptions")) {
      if (body.readUInt32LE(24) !== 16000 || (!body.subarray(44).equals(tone) && body.length !== 16044)) return res.writeHead(400).end();
      return res.end(JSON.stringify({ text: "请明天回电" }));
    }
    const { text, stream } = JSON.parse(body.toString());
    if (!stream) return res.writeHead(400).end();
    spoken.push(text);
    res.write(tone.subarray(0, 961));
    if (text === "好的，我会转达。") await new Promise<void>(resolve => { release = resolve; });
    res.end(tone.subarray(961));
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  cleanup.push(() => { release?.(); hub.close(); });
  const address = hub.address();
  if (!address || typeof address === "string") throw Error();
  const toolsSeen: string[][] = [];
  const web = await setup(({ messages, tools }, res) => {
    if (tools?.length) {
      toolsSeen.push(tools.map(t => t.function.name));
      return toolCall(res, "finish", { summary: "要点：请求回电。待办：明天回电。", refs: [] });
    }
    say(res, JSON.stringify(messages).includes("只总结要点") ? "待办：明天回电" : JSON.stringify(messages).includes("请明天回电") ? "好的，我会转达。" : "unexpected");
  }, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, {
    ALTER_LLM_BASE_URL: "http://127.0.0.1:" + address.port + "/gateway/llm/v1", ALTER_LLM_API_KEY: "brain.test",
  }));
  await web.login();
  const node = (await web.app.nodes.create("answer"))!;
  const client = await socket(web, node.token);
  const sourceId = "phone-messages", id = randomUUID();
  await client.hello([], { ...android, sources: [{ id: sourceId, name: "电话", adapterId: "phone" }],
    plugins: [{ ...native, id: "phone", tools: ["phone_ai_answer", "phone_takeover"].map(name => ({
      name, directCallers: ["user"], effect: "irreversible", explicitApproval: true,
      inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
    })) }] });
  client.send({ type: "source.event", seq: 1, sourceId, at: Date.now(),
    item: { id, ref: id, title: "来电：测试", type: "phone.ringing", body: "ai" } });
  await client.take("source.ack");
  expect((await web.state()).notifications.find(n => n.ongoing)?.actions).toContainEqual(expect.objectContaining({
    id: "ai", invoke: { nodeId: node.id, pluginId: "phone", tool: "phone_ai_answer", args: { ref: id } },
  }));
  async function invoke(tool: string) {
    const result = web.post("/api/nodes/" + node.id + "/plugins/phone/tools/" + tool, { ref: id });
    const request = await client.take("tool.call");
    expect(request).toMatchObject({ toolName: tool, args: { ref: id }, expectedEffect: "irreversible" });
    client.send({ type: "tool.result", callId: request.callId, ok: true, content: "ok" });
    expect((await result).ok).toBe(true);
  }
  await invoke("phone_ai_answer");
  const upload = (op: string, extra = {}) => fetch(web.base + "/api/node/plugins/phone/answer", { method: "POST",
    headers: { authorization: "Bearer " + node.token, "Content-Type": "application/json" },
    body: JSON.stringify({ op, id, ...extra }) });
  const input = { ringRef: id, greeting: "请留言。", instructions: "只代为记录" };
  const prepared = await (await upload("prepare", input)).json();
  expect(prepared).toMatchObject({ ok: true, id });
  expect(Buffer.from(prepared.greeting.data, "base64")).toEqual(tone);
  expect(Buffer.from(prepared.apology.data, "base64")).toEqual(tone);
  expect(spoken).toContainEqual(expect.stringMatching(/^你好，我是机主的 AI 助理.*请留言。$/));
  for (let i = 0; i < 2; i++)
    expect((await upload("start", { preparationId: prepared.preparationId, ringRef: id })).status).toBe(200);
  expect((await upload("connected")).status).toBe(200);
  const inputTurn = { turn: 1, pcm: tone.toString("base64") };
  const response = await upload("turn", inputTurn);
  const reader = response.body!.getReader();
  const head = await reader.read();
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  release!();
  const parts = [head.value!];
  for (;;) { const part = await reader.read(); if (part.done) break; parts.push(part.value); }
  const frames = Buffer.concat(parts).toString().trim().split("\n").map(line => JSON.parse(line));
  expect(frames.pop()).toEqual({ type: "end", turn: 1 });
  expect(Buffer.concat(frames.map(f => Buffer.from(f.data, "base64")))).toEqual(tone);
  expect(spoken.at(-1)).toBe("好的，我会转达。");
  expect((await upload("turn", inputTurn)).status).toBe(409);
  expect((await web.state()).notifications.find(n => n.title === "AI 代接中")).toMatchObject({ ongoing: true, body: "请明天回电" });
  await invoke("phone_takeover");
  expect((await upload("finish", { reason: "takeover" })).ok).toBe(true);
  expect((await upload("link", { callId: "7" })).ok).toBe(true);
  await expect.poll(async () => (await web.read("/api/records/phone/" + id)).json()).toMatchObject({
    item: { status: "ready", meta: { callId: "7" }, bytes: 0, raw: {
      transcript: expect.stringContaining("来电：请明天回电"), summary: expect.stringContaining("待办") } },
  });
  expect(toolsSeen).toEqual([]);
  await expect.poll(async () => (await web.state()).notifications.some(n => !n.ongoing && n.body?.includes("待办"))).toBe(true);
  expect((await web.app.pluginAI.usage()).plugins).toContainEqual(expect.objectContaining({ pluginId: "phone", usedCalls: 8 }));
  await web.app.nodes.setGrant("phone", "speech.tts", false);
  expect((await upload("prepare", { ...input, id: randomUUID() })).status).toBe(403);
}, 15000);

it("binds contract routes to authenticated peers and consumes failed worker events before ACK", async () => {
  const { installedPlugins } = await import("../src/plugins.ts");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "off" }));
  await web.login();
  const path = join(web.dir, "contract");
  await mkdir(path);
  await writeFile(join(path, "alter-plugin.json"), JSON.stringify({
    apiVersion: 1, id: "probe", name: "Probe", version: "1", description: "Test node bindings", brain: { entry: "./index.mjs" },
    resources: { memoryMB: 128, storageKB: 4, timeoutMs: 5000 },
    node: { sources: [{ name: "events", sourceId: "inbox" }], routes: [
      { name: "probe", method: "POST", path: "/echo/:key" }, { name: "stream", method: "POST", path: "/stream" },
    ] },
    web: [{ name: "status", method: "GET", path: "/status" }],
  }));
  await writeFile(join(path, "index.mjs"), `export default () => ({
    nodeRoutes: {
      async probe({params}, ctx) { return { status: 200, body: [ctx.nodeId, ctx.pluginId, params.key] }; },
      async stream() { return { status: 200, contentType: "application/octet-stream",
        body: (async function* () { yield Uint8Array.of(1,2); yield Uint8Array.of(3); })() }; },
    },
    web: { async status(_, ctx) { return { status: 200, body: [ctx.nodeId, await ctx.kv.get("count")] }; } },
    nodeSources: { async events(_, ctx) {
      await ctx.kv.set("count", (await ctx.kv.get("count") ?? 0) + 1);
      throw new Error("private event");
    } }
  })`);
  const { sha } = await (await web.post("/api/ext-plugins/install", { path })).json();
  expect((await web.post("/api/ext-plugins/probe/approve", { sha })).status).toBe(204);
  const peer = (await web.app.nodes.create("probe"))!;
  const node = await socket(web, peer.token);
  const id = "ext-probe";
  await node.hello([], { ...android, plugins: [{ ...native, id }], sources: [{ id: "inbox", name: "probe", adapterId: id }] });
  const request = (suffix: string, token = peer.token) => fetch(web.base + "/api/node/plugins/" + id + suffix, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ nodeId: "spoof" }),
  });
  expect((await request("/echo/x", "wrong")).status).toBe(401);
  expect(await (await request("/echo/x")).json()).toEqual([peer.id, id, "x"]);
  expect([...new Uint8Array(await (await request("/stream")).arrayBuffer())]).toEqual([1, 2, 3]);
  const msg = { type: "source.event" as const, sourceId: "inbox", seq: 1, at: web.app.now(), item: { id: "secret", title: "private event" } };
  node.send(msg);
  expect(await node.take("source.ack")).toMatchObject({ seq: 1, error: { code: "capability_denied", message: "unavailable" } });
  node.send({ ...msg, seq: 2 });
  expect(await node.take("source.ack")).toMatchObject({ seq: 2, error: { code: "duplicate_item" } });
  // One initial attempt and one transient retry. The duplicated item runs neither.
  expect(await (await web.read("/api/plugins/ext-probe/status")).json()).toEqual([null, 2]);
  expect(await (await web.read("/api/sources")).json()).toContainEqual(expect.objectContaining({ status: expect.objectContaining({ error: "unavailable" }) }));
  expect((await web.app.harness.snapshot(Events, web.app.main.id, context))?.entries ?? []).toHaveLength(0);
  await web.post("/api/ext-plugins/probe/disable", {});
  expect((await request("/echo/x")).status).toBe(404);
  node.send({ ...msg, seq: 3, item: { id: "after-disable", title: "must not reach triage" } });
  expect(await node.take("source.ack")).toMatchObject({ seq: 3, error: { message: "revoked" } });
  expect((await web.app.harness.snapshot(Events, web.app.main.id, context))?.entries ?? []).toHaveLength(0);
});

it("negotiates desktop plugins separately and clears the web warning on upgrade", async () => {
  const web = await fixture();
  const list = async () => (await (await web.read("/api/nodes")).json())[0];
  const old = await socket(web, web.created.token);
  expect(await old.hello()).toMatchObject({ protocol: 1, requiredDesktopPluginVersion: 1 });
  old.send({ type: "plugins.state", plugins: [native] });
  old.send({ type: "settings.state", settings: phoneSettings() });
  await expect.poll(async () => (await list()).settings).toBeDefined();
  expect(await list()).toMatchObject({ online: true, desktopPlugins: { version: 0, required: 1, upgradeRequired: true } });
  expect((await list()).plugins).toBeUndefined();
  await old.close();
  await expect.poll(async () => (await list()).desktopPlugins).toBeUndefined();
  const current = await socket(web, web.created.token);
  await current.hello([], { desktopPluginVersion: 1, plugins: [native] });
  await expect.poll(async () => (await list()).plugins?.[0]?.id).toBe(native.id);
  expect((await list()).desktopPlugins).toEqual({ version: 1, required: 1, upgradeRequired: false });
  const output = web.app.nodes.invokePluginTool(web.created.id, native.id, "download", {});
  const call = await current.take("tool.call");
  expect(call).toMatchObject({ adapterId: native.id, toolName: "download", expectedEffect: "read" });
  current.send({ type: "tool.result", callId: call.callId, ok: true, content: "fixture" });
  expect(await output).toMatchObject({ output: "fixture" });
  current.send({ type: "plugins.state", plugins: [] });
  await expect.poll(async () => (await list()).plugins).toBeUndefined();
});
