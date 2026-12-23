import "../../../packages/task-workspace/test/fixtures/mock-home.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { context, withAbortSignal, type AlterPlugin } from "@alter/core";
import type { NodeService, ToolCall } from "@alter/node-protocol";
import { expect, it, vi } from "vitest";
import { pair } from "../../node/src/config.ts";
import { runNode } from "../../node/src/connection.ts";
import type { NodePlugin } from "../../node/src/node-plugin.ts";
import { externalPlugins } from "../src/ext-plugins.ts";
import { openSecrets } from "../src/secrets.ts";
import { cleanup, setup } from "./web-fixture.ts";

const operations: NodeService["operations"] = [
  { name: "echo", effect: "read" }, { name: "hang", effect: "read" }, { name: "save", effect: "write" },
  { name: "stuck", effect: "write" }, { name: "setup", effect: "write", management: true },
];
const tool = (name: string, effect: string, timeoutMs?: number) => ({ name, effect, description: name, inputSchema: { type: "object" }, ...(timeoutMs && { timeoutMs }) });
const manifest = {
  apiVersion: 1, id: "box", version: "1", name: "Box", description: "Fixture", brain: { entry: "./index.mjs" },
  tools: [tool("list", "read"), tool("peek", "read"), tool("change", "write", 10_000), tool("file", "read")],
  node: { service: operations.map(op => op.name === "stuck" ? { ...op, timeoutMs: 300 } : op) },
  // The write tool outlives this limit through its own timeout.
  resources: { memoryMB: 128, timeoutMs: 4_000, storageKB: 8 },
};
const source = `
  import { createHash } from "node:crypto";
  const call = async (input, ctx) => {
    const { content, isError } = await ctx.nodes.call(input);
    return { isError, length: content.length, content: content.slice(0, 200), hash: createHash("sha256").update(content).digest("hex") };
  };
  export default () => ({ tools: {
    list: (_, ctx) => ctx.nodes.list(), peek: call, change: call,
    async file(input, ctx) {
      const { name, type, content } = await ctx.nodes.artifact(input);
      return { name, type, length: content.length, hash: createHash("sha256").update(content).digest("hex") };
    },
  } });`;
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function fixture(mode: string) {
  const web = await setup();
  await web.login();
  const root = join(web.dir, "fixtures"), pkg = mode === "worker" ? join(web.dir, "package") : join(root, "box");
  mkdirSync(root);
  mkdirSync(pkg);
  writeFileSync(join(pkg, "alter-plugin.json"), JSON.stringify(manifest));
  writeFileSync(join(pkg, "index.mjs"), source);
  const registered = vi.spyOn(web.app, "replacePlugin");
  const loader = externalPlugins(web.app, root, openSecrets(root), {}, root);
  cleanup.push(loader.close);
  await loader.start();
  if (mode === "worker") await loader.action("box", "approve", { sha: (await loader.install({ path: pkg })).sha });
  const owner = mode === "worker" ? "ext-box" : "box";
  const plugin = registered.mock.calls.findLast(([id, value]) => id === owner && value)![1] as AlterPlugin;

  const created = await (await web.post("/api/nodes", { name: "laptop" })).json() as { id: string; token: string };
  const dir = join(web.dir, "node"), outputDirectory = join(web.dir, "output");
  mkdirSync(outputDirectory);
  const state = { backend: "on", revision: "r1", offered: operations, id: owner };
  const calls: { call: ToolCall; signal: AbortSignal }[] = [];
  let report = () => {};
  const half = (): NodePlugin => ({
    id: state.id, name: "Box", outputDirectory,
    report: () => ({ enabled: state.backend === "on", state: state.backend === "on" ? "ok" : "off", tools: [],
      service: { revision: state.revision, operations: state.offered, capabilities: { backend: state.backend } } }),
    start(fn) { report = fn; }, stop() {},
    async execute(call, signal) {
      calls.push({ call, signal });
      if (call.toolName === "hang" || call.toolName === "stuck") return new Promise(() => {});
      if (call.toolName === "setup") { state.backend = "on"; state.revision = "r2"; report(); }
      const { repeat = 1, text = "", fail = false } = call.args as { repeat?: number; text?: string; fail?: boolean };
      return { content: text.repeat(repeat), isError: fail };
    },
  });
  pair(dir, web.base, created.token, "laptop", [web.dir]);
  const node = runNode(dir, [], { plugins: () => [half()], retryMs: 50, egoRunner: async () => { throw new Error("no ego"); },
    browserRuntime: { detect: () => [] } });
  cleanup.push(node.stop);
  async function run(name: string, args: object = {}, signal = new AbortController().signal) {
    const execute = plugin.tools.find(t => t.name === owner + "_" + name)!.execute;
    const result = await execute(args as never, { conversationId: 1, taskId: 2 } as unknown as Parameters<typeof execute>[1], withAbortSignal(signal, context))
      .catch(error => ({ isError: true, output: [{ type: "text" as const, text: String(error.message) }] }));
    if (!("output" in result) || result.output?.[0]?.type !== "text") throw new Error("Missing tool output");
    const { text } = result.output[0];
    return result.isError ? { error: text } : JSON.parse(text);
  }
  await expect.poll(async () => (await run("list"))[0]?.online, { timeout: 8000 }).toBe(true);
  const invoke = (name: string, operation: string, args: object = {}, revision: string | undefined = state.revision, signal?: AbortSignal) =>
    run(name, { node: created.id, operation, args, revision }, signal);
  const update = async (values: Partial<typeof state>) => {
    Object.assign(state, values);
    report();
    await expect.poll(async () => { const [n] = await run("list"); return [n.revision, n.capabilities.backend]; }).toEqual([state.revision, state.backend]);
  };
  return { web, node, id: created.id, owner, state, calls, outputDirectory, run, invoke, update };
}

it.each(["repository", "worker"])("lets only the %s plugin's own Brain half call its node half", async mode => {
  const f = await fixture(mode);
  expect(await f.run("list")).toEqual([{ id: f.id, name: "laptop", platform: process.platform, online: true,
    enabled: true, state: "ok", revision: "r1", capabilities: { backend: "on" } }]);
  expect(await f.invoke("peek", "echo", { text: "你好" })).toMatchObject({ isError: false, content: "你好" });
  expect(await f.invoke("peek", "echo", { text: "页面不存在", fail: true })).toMatchObject({ isError: true, content: "页面不存在" });
  expect(await f.invoke("change", "save", { text: "saved" })).toMatchObject({ content: "saved" });

  // A read tool runs without approval, so it cannot reach a write.
  expect((await f.invoke("peek", "save")).error).toContain("exceeds calling effect");
  expect((await f.invoke("change", "missing")).error).toContain("Undeclared node operation");
  expect(f.calls).toHaveLength(3);

  // Nothing about the service reaches the model, the generic tool route or the web list.
  expect([...f.web.app.capabilities.toolActions.keys()].filter(name => name.startsWith("node-"))).toEqual([]);
  expect((await f.web.post(`/api/nodes/${f.id}/plugins/${f.owner}/tools/echo`, {})).status).toBeGreaterThanOrEqual(400);
  expect((await (await f.web.read("/api/nodes")).json())[0].plugins).toEqual([expect.not.objectContaining({ service: expect.anything() })]);
  await expect(f.web.app.nodes.plugins.callService(f.id, "other", { operation: operations[0]!, revision: "r1", args: null,
    signal: new AbortController().signal })).rejects.toThrow("没有提供此插件的服务");
  expect(await f.web.app.nodes.pluginNodes("other")).toEqual([]);
  expect(f.calls).toHaveLength(3);
}, 30_000);

it.each(["repository", "worker"])("pins the revision and keeps management available with the backend off via %s", async mode => {
  const f = await fixture(mode);
  // The device switched its backend while a call was running, then the caller retries with what it knew before.
  const running = f.invoke("peek", "hang");
  await expect.poll(() => f.calls.length).toBe(1);
  await f.update({ revision: "r1b" });
  expect((await running).error).toContain("节点能力在执行中变化");
  expect(f.calls[0]!.signal.aborted).toBe(true);
  expect((await f.invoke("change", "save", {}, "r1")).error).toContain("未执行");

  await f.update({ backend: "off" });
  expect((await f.invoke("change", "save")).error).toContain("未启用");
  expect(f.calls).toHaveLength(1);
  expect(await f.invoke("change", "setup", { text: "ready" }, undefined)).toMatchObject({ content: "ready" });
  await expect.poll(async () => (await f.run("list"))[0].revision).toBe("r2");
  expect(await f.invoke("change", "save", { text: "after" })).toMatchObject({ content: "after" });

  // The node offers the operation with another effect than the manifest approved.
  await f.update({ revision: "r3", offered: operations.map(op => op.name === "echo" ? { ...op, effect: "write" as const } : op) });
  expect((await f.invoke("peek", "echo")).error).toContain("没有提供此操作");
}, 30_000);

it.each(["repository", "worker"])("moves large results and output files, and stays inside the output directory via %s", async mode => {
  const f = await fixture(mode);
  // Multi-byte text so chunk boundaries fall inside characters.
  const text = "浏览器😀", repeat = 300_000;
  expect(await f.invoke("peek", "echo", { text, repeat })).toMatchObject({ length: text.length * repeat, hash: sha(text.repeat(repeat)) });
  expect((await f.invoke("peek", "echo", { text: "x".repeat(1024), repeat: 10 * 1024 + 1 })).error).toContain("超过 10 MB");

  const bytes = randomBytes(6 * 1024 * 1024 + 7);
  mkdirSync(join(f.outputDirectory, "shots"));
  writeFileSync(join(f.outputDirectory, "shots", "页面.bin"), bytes);
  writeFileSync(join(f.outputDirectory, "empty.txt"), "");
  writeFileSync(join(f.outputDirectory, ".private"), "hidden");
  writeFileSync(join(f.web.dir, "outside.txt"), "outside");
  symlinkSync(join(f.web.dir, "outside.txt"), join(f.outputDirectory, "link.txt"));
  writeFileSync(join(f.outputDirectory, "huge.bin"), Buffer.alloc(25 * 1024 * 1024 + 1));
  const file = (name: string) => f.run("file", { node: f.id, name });
  expect(await file("shots/页面.bin")).toEqual({ name: "页面.bin", type: "application/octet-stream", length: bytes.length, hash: sha(bytes) });
  expect(await file("empty.txt")).toMatchObject({ length: 0 });
  for (const name of ["../outside.txt", "shots/../../outside.txt", join(f.web.dir, "outside.txt"), ".private", "..\\outside.txt", ""]) {
    expect((await file(name)).error, name).toContain("文件引用无效");
    // An installed plugin pauses after five failures in a row.
    expect(await file("empty.txt")).toMatchObject({ length: 0 });
  }
  for (const name of ["link.txt", "missing.txt"]) expect((await file(name)).error, name).toContain("不在此插件的输出目录");
  expect((await file("shots")).error).toContain("普通文件");
  expect((await file("huge.bin")).error).toContain("超过 25 MB");
}, 40_000);

it.each(["repository", "worker"])("cancels on the device and never presents an unanswered write as safe to retry via %s", async mode => {
  const f = await fixture(mode);
  const stop = new AbortController();
  const cancelled = f.invoke("peek", "hang", {}, "r1", stop.signal);
  await expect.poll(() => f.calls.length).toBe(1);
  stop.abort();
  expect((await cancelled).error).toBeTruthy();
  await expect.poll(() => f.calls[0]!.signal.aborted).toBe(true);

  expect((await f.invoke("change", "stuck")).error).toMatch(/超时.*结果未确认/);
  expect(f.calls[1]!.signal.aborted).toBe(true);

  // The connection drops during a write. The call ends once and is not sent again after the node reconnects.
  const lost = f.web.app.nodes.plugins.callService(f.id, f.owner, { operation: operations[3]!, revision: "r1", args: null, signal: new AbortController().signal });
  const outcome = expect(lost).rejects.toMatchObject({ code: "unavailable", retryable: false, message: expect.stringMatching(/断开.*结果未确认/) });
  await expect.poll(() => f.calls.length).toBe(3);
  await f.node.stop();
  await outcome;
  await expect.poll(async () => (await f.run("list"))[0].online).toBe(false);
  // An offline computer never pauses an installed plugin.
  for (let i = 0; i < 6; i++) expect((await f.invoke("peek", "echo")).error).toContain("离线");
  expect(f.calls).toHaveLength(3);
}, 30_000);
