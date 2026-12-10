import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeModelPath, type Harness } from "@alter/node-protocol";
import { expect, test } from "vitest";
import { directory, saveConfig } from "../src/config.ts";
import { listSessions } from "../src/sessions.ts";
import { executors } from "../src/executors.ts";
import { Tasks } from "../src/tasks.ts";
import { until, workspace } from "./helpers.ts";

const token = "user.fake-pi-token";
const quota = "本月额度已用完。\n请联系管理员。";
const script = fileURLToPath(new URL("./fixtures/pi.mjs", import.meta.url));
const firstModel = { id: "proxy/first", contextWindow: 1_000_000, maxTokens: 131_072, input: ["text", "image"] };
const brainModels = nodeModelPath + "/models";
const hubModels = "/gateway/llm/v1/models";

async function setup(onTestFinished: (fn: () => Promise<void>) => void) {
  const f = workspace();
  const root = directory(f.root);
  const win = process.platform === "win32";
  const executable = path.join(f.bin, win ? "pi.cmd" : "pi");
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  writeFileSync(executable, win ? '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n'
    : "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(script) + ' "$@"\n', { mode: 0o700 });
  const modelRequests: { url?: string; authorization?: string; source?: string }[] = [];
  let brainStatus = 200, hubStatus = 200, hold = false, disconnected = false, empty = false;
  const server = createServer((req, res) => {
    const source = req.headers["x-alter-model-source"];
    modelRequests.push({ url: req.url, authorization: req.headers.authorization, ...(typeof source === "string" && { source }) });
    if (hold) { res.once("close", () => { disconnected = true; }); return; }
    const brain = req.url === brainModels;
    const status = brain ? brainStatus : hubStatus;
    const data = brain ? empty ? [] : [firstModel, { id: "proxy/second" }] : [{ id: "plan/first" }];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { data } : { error: { message: quota } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Missing server address");
  const config = { server: "http://127.0.0.1:" + address.port, token, nodeId: "node", name: "node", roots: [root] };
  saveConfig(f.dir, config);
  const agent = path.join(f.dir, "pi-agent"), tracePath = path.join(agent, "test-trace.jsonl");
  const trace = () => existsSync(tracePath) ? readFileSync(tracePath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  const [harness] = (await executors.detect({ HOME: f.base, PATH: f.bin, PATHEXT: ".CMD", ANTHROPIC_API_KEY: "fake" }, undefined, {},
    { desktop: async () => [], config })).filter(h => h.id === "pi");
  expect(harness).toMatchObject({ id: "pi", state: "ready", available: true, sessions: true, version: "1.8.0", executable,
    models: ["proxy/first", "proxy/second"] } satisfies Harness & { executable: string });
  expect(modelRequests.splice(0)).toEqual([{ url: brainModels, authorization: "Bearer " + token }]);
  const tasks = new Tasks(f.dir, [harness!], () => {});
  onTestFinished(async () => {
    await tasks.shutdown();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    rmSync(f.base, { force: true, recursive: true });
  });
  const entries = (id: string) => tasks.box.journals.get(id) ?? [];
  return { ...f, root, agent, config, tasks, harness, modelRequests, trace, entries,
    end: (id: string) => until(() => entries(id).find(entry => entry.type === "task.end")),
    mockStatus: (brain: number, hub = 200) => { brainStatus = brain; hubStatus = hub; }, emptyBrain: () => { empty = true; },
    holdModels: () => { hold = true; }, disconnected: () => disconnected };
}

test("discovers pi, refreshes model config, streams progress and resumes a saved session", async ({ onTestFinished }) => {
  const f = await setup(onTestFinished);
  f.tasks.start({ type: "task.start", taskId: "first", harness: "pi", cwd: f.root, brief: "查看笔记", permission: "restricted" });
  const first = await f.end("first");
  expect(first).toMatchObject({ status: "completed", reportSource: "last_message", report: { summary: "完成\u2028查看笔记" },
    usage: { inputTokens: 7, outputTokens: 4, cacheReadTokens: 2 } });
  const events = f.entries("first").filter(row => row.type === "task.event");
  expect(events.slice(1)).toMatchObject([
    { kind: "status", nativeSessionId: first.nativeSessionId, cwd: f.root },
    { kind: "tool_call", tool: "read", args: { path: "note.txt" } },
    { kind: "tool_result", tool: "read", text: "笔记", isError: false },
    { kind: "thinking", text: "检查" }, { kind: "text", text: "完成\u2028查看笔记" },
  ]);
  const modelsFile = path.join(f.agent, "models.json");
  const models = readFileSync(modelsFile, "utf8");
  expect(models).not.toContain(token);
  expect(JSON.parse(models)).toEqual({ providers: { alter: { baseUrl: f.config.server + nodeModelPath, api: "openai-completions",
    apiKey: "$ALTER_PI_NODE_TOKEN", models: [firstModel, { id: "proxy/second" }] } } });
  if (process.platform !== "win32") {
    expect(statSync(f.agent).mode & 0o777).toBe(0o700);
    expect(statSync(modelsFile).mode & 0o777).toBe(0o600);
  }
  const session = first.nativeSessionId!;
  const list = () => listSessions(f.dir, [f.harness!], { type: "sessions.list", requestId: "list", harness: "pi" }, AbortSignal.timeout(1000));
  expect(await list()).toMatchObject({ sessions: [{ sessionId: session, cwd: f.root, title: "查看笔记", inRoots: true }] });
  saveConfig(f.dir, { ...f.config, roots: [] });
  expect(await list()).toMatchObject({ sessions: [{ sessionId: session, cwd: f.root, inRoots: false }] });
  saveConfig(f.dir, f.config);
  f.tasks.start({ type: "task.start", taskId: "next", harness: "pi", brief: "接着做", permission: "auto", resume: session });
  await until(() => f.entries("next").find(row => row.type === "task.event" && row.kind === "tool_call"));
  f.tasks.active.get("next")!.queue.push("补充要求");
  expect(await f.end("next")).toMatchObject({ status: "completed", nativeSessionId: session, cwd: f.root, report: { summary: "完成\u2028补充要求" } });

  saveConfig(f.dir, { ...f.config, models: { pi: "proxy/second" } });
  f.tasks.start({ type: "task.start", taskId: "full", harness: "pi", cwd: f.root, brief: "写文件", permission: "full" });
  expect(await f.end("full")).toMatchObject({ status: "completed" });
  expect(f.modelRequests).toEqual(Array.from({ length: 3 }, () => ({ url: brainModels, authorization: "Bearer " + token })));
  const launches = f.trace().filter(row => row.type === "launch");
  expect(launches).toMatchObject([
    { agent: f.agent, tokenReceived: true, args: expect.arrayContaining(["--mode", "rpc", "--no-approve", "--no-extensions", "--no-mcp", "read,grep,find,ls,edit,write", "--model", "proxy/first"]) },
    { cwd: f.root, args: expect.arrayContaining(["--session", "--no-approve", "read,grep,find,ls,bash,edit,write"]) },
    { args: expect.arrayContaining(["--no-approve", "read,grep,find,ls,bash,edit,write", "--model", "proxy/second"]) },
  ]);
  expect(launches[1].args).not.toContain("--model");
  expect(f.trace()).toContainEqual({ type: "set_auto_retry", enabled: false });
});

test.for(["restricted", "auto"] as const)("runs pi in %s without approval requests", async (permission, { onTestFinished }) => {
  const f = await setup(onTestFinished);
  f.tasks.start({ type: "task.start", taskId: "tools", harness: "pi", cwd: f.root, brief: "tools", permission });
  const restricted = permission === "restricted";
  expect(await f.end("tools")).toMatchObject({ status: "completed", report: { summary: "完成\u2028tools" } });
  const entries = f.entries("tools");
  expect(entries.filter(row => row.type === "task.event" && row.kind === "tool_result")).toMatchObject([
    { tool: "write", isError: false }, { tool: "edit", isError: false },
    { tool: "bash", isError: restricted, text: restricted ? "Tool bash not found" : "hello" },
  ]);
  expect(readFileSync(path.join(f.root, "note.txt"), "utf8")).toBe("完成");
  expect(entries.filter(row => row.type === "approval.request")).toHaveLength(0);
});

test("preserves quota messages from completion and model discovery and localizes other discovery failures", async ({ onTestFinished }) => {
  const f = await setup(onTestFinished);
  const start = (id: string) => f.tasks.start({ type: "task.start", taskId: id, harness: "pi", cwd: f.root, brief: "quota", permission: "restricted" });
  start("completion");
  expect(await f.end("completion")).toMatchObject({ status: "failed", report: { summary: quota } });
  f.mockStatus(429); start("models");
  expect(await f.end("models")).toMatchObject({ status: "failed", report: { summary: quota } });
  f.mockStatus(503, 503); start("unavailable");
  expect(await f.end("unavailable")).toMatchObject({ status: "failed", report: { summary: "获取内置 pi 模型列表失败（HTTP 503）" } });
  expect(f.trace().filter(row => row.type === "launch")).toHaveLength(1);
});

test("uses the hub model list and credentials only when Brain model discovery is unavailable", async ({ onTestFinished }) => {
  const f = await setup(onTestFinished);
  const start = (id: string) => f.tasks.start({ type: "task.start", taskId: id, harness: "pi", cwd: f.root, brief: "test", permission: "restricted" });
  f.mockStatus(404);
  const [harness] = (await executors.detect({ HOME: f.base, PATH: f.bin, PATHEXT: ".CMD" }, undefined, {},
    { desktop: async () => [], config: f.config })).filter(h => h.id === "pi");
  expect(harness?.models).toEqual(["plan/first"]);
  start("legacy");
  const completed = await f.end("legacy");
  expect(completed).toMatchObject({ status: "completed" });
  expect(JSON.parse(readFileSync(path.join(f.agent, "hub", "models.json"), "utf8")).providers.alter)
    .toMatchObject({ baseUrl: f.config.server + "/gateway/llm/v1", headers: { "x-alter-model-source": "plan" }, models: [{ id: "plan/first" }] });
  expect(f.modelRequests.splice(0).map(req => [req.url, req.source])).toEqual([
    [brainModels, undefined], [hubModels, "plan"], [brainModels, undefined], [hubModels, "plan"],
  ]);
  f.mockStatus(200);
  f.tasks.start({ type: "task.start", taskId: "resume", harness: "pi", brief: "test", permission: "restricted", resume: completed.nativeSessionId });
  expect(await f.end("resume")).toMatchObject({ status: "completed", nativeSessionId: completed.nativeSessionId });
  expect(JSON.parse(readFileSync(path.join(f.agent, "models.json"), "utf8")).providers.alter.baseUrl).toBe(f.config.server + nodeModelPath);
  f.mockStatus(401); start("unauthorized");
  expect(await f.end("unauthorized")).toMatchObject({ status: "failed", report: { summary: expect.stringContaining("HTTP 401") } });
  f.mockStatus(200); f.emptyBrain(); start("empty");
  expect(await f.end("empty")).toMatchObject({ status: "failed", report: { summary: expect.stringContaining("模型池启用模型") } });
  expect(f.modelRequests.map(req => req.url)).toEqual([brainModels, brainModels, brainModels]);
});

test("interrupts pi, kills its process tree and settles once", async ({ onTestFinished }) => {
  const f = await setup(onTestFinished);
  f.tasks.start({ type: "task.start", taskId: "stop", harness: "pi", cwd: f.root, brief: "hold", permission: "auto" });
  const { pid } = await until(() => f.trace().find(row => row.type === "descendant"));
  const leader = f.trace().find(row => row.type === "launch").pid;
  await f.tasks.active.get("stop")!.stop({ status: "interrupted", reason: "用户停止任务" });
  expect(await f.end("stop")).toMatchObject({ status: "interrupted", report: { summary: "用户停止任务" } });
  await expect.poll(() => {
    try { process.kill(leader, 0); return true; } catch { return false; }
  }).toBe(false);
  // A dead child may briefly be a zombie on POSIX, and not every Windows taskkill delivers abort.
  if (process.platform === "darwin") await expect.poll(() => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }).toBe(false);
  expect(f.entries("stop").filter(row => row.type === "task.end")).toHaveLength(1);
});

test("cancels model discovery without starting pi", async ({ onTestFinished }) => {
  const f = await setup(onTestFinished);
  f.holdModels();
  f.tasks.start({ type: "task.start", taskId: "stop", harness: "pi", cwd: f.root, brief: "hold", permission: "restricted" });
  await until(() => f.modelRequests[0]);
  await f.tasks.active.get("stop")!.stop({ status: "interrupted" });
  await expect.poll(f.disconnected).toBe(true);
  expect(await f.end("stop")).toMatchObject({ status: "interrupted" });
  expect(existsSync(f.agent)).toBe(false);
});

test("loads only explicit skills from node settings or the mounted Brain generation", async ({ onTestFinished }) => {
  const f = await setup(onTestFinished);
  const configured = path.join(f.dir, "configured"), mounted = path.join(f.dir, "mount");
  mkdirSync(configured);
  mkdirSync(path.join(mounted, ".versions", "example"), { recursive: true });
  symlinkSync(path.join(".versions", "example"), path.join(mounted, "current"), "dir");
  saveConfig(f.dir, { ...f.config, skillsDir: configured });
  const original = process.env.ALTER_NODE_SKILLS_DIR;
  onTestFinished(() => {
    if (original === undefined) delete process.env.ALTER_NODE_SKILLS_DIR;
    else process.env.ALTER_NODE_SKILLS_DIR = original;
  });
  async function launch(taskId: string, dir?: string) {
    if (dir === undefined) delete process.env.ALTER_NODE_SKILLS_DIR;
    else process.env.ALTER_NODE_SKILLS_DIR = dir;
    f.tasks.start({ type: "task.start", taskId, harness: "pi", cwd: f.root, brief: "skills", permission: "restricted" });
    expect(await f.end(taskId)).toMatchObject({ status: "completed" });
    return f.trace().filter(row => row.type === "launch").at(-1)!.args as string[];
  }
  const configuredArgs = await launch("configured");
  expect(configuredArgs.slice(configuredArgs.indexOf("--no-skills"), configuredArgs.indexOf("--no-skills") + 3))
    .toEqual(["--no-skills", "--skill", configured]);
  const mountedArgs = await launch("mounted", mounted);
  expect(mountedArgs.slice(mountedArgs.indexOf("--skill"), mountedArgs.indexOf("--skill") + 2))
    .toEqual(["--skill", path.join(mounted, "current")]);
  const missing = await launch("missing", path.join(f.dir, "missing"));
  expect(missing).toContain("--no-skills");
  expect(missing).not.toContain("--skill");
});
