import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, expect, test, vi } from "vitest";
import { nodeModelPath, protocolMismatch, protocolVersion, protocolVersionHeader, type ApprovalRequest, type HarnessId, type Hello, type HubMessage, type NodeMessage, type TaskEnd, type TaskStart } from "@alter/node-protocol";
import { brainCloseReason, brainOfflineCloseCode } from "@alter/node-protocol";
import type { EgoRunner } from "@alter/plugin-browser/ego";
import type { NodePlugin } from "../src/node-plugin.ts";
import { runNode } from "../src/connection.ts";
import { configDir, directory, loadConfig, loadRunConfig, pair, readNodeStatus, saveConfig, unpair } from "../src/config.ts";
import { script, workspace, until } from "./helpers.ts";
import { desktopRun, requestDesktopStop } from "../src/desktop-control.ts";
import { detectGh, killTree } from "../src/spawn.ts";
import { apiVersion, ExecutorRegistry, modelSetting, type ExecutorPlugin } from "../src/executor-plugin.ts";
import { dsh } from "../src/executor-plugins/dsh.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
function processExited(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw err;
  }
}
const noEgo: EgoRunner = async () => { throw new Error("ego-browser unavailable"); };
async function setup(timeoutMs?: number, retryMs = 30, listTimeoutMs?: number, prepare?: (dir: string) => void, egoRunner = noEgo, ghVersion?: string, registry?: ExecutorRegistry,
  desktop?: { plugins: () => NodePlugin[]; required: number }) {
  const f = workspace();
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(hub, "listening");
  const config = pair(f.dir, "http://127.0.0.1:" + (hub.address() as AddressInfo).port, "user.fake-secret", "测试电脑", [f.root]);
  let client: WebSocket, ackSeq: Record<string, number> = {};
  const messages: NodeMessage[] = [];
  const connections: { path?: string; auth?: string }[] = [];
  const send = (m: HubMessage) => client.send(JSON.stringify(m));
  hub.on("connection", (socket, req) => {
    client = socket;
    connections.push({ path: req.url, auth: req.headers.authorization });
    socket.on("message", raw => {
      const m: NodeMessage = JSON.parse(raw.toString()); messages.push(m);
      if (m.type === "hello") send({ type: "welcome", protocol: 1, userId: "user", nodeId: "brain-id", ackSeq, browserRpc: true, requiredDesktopPluginVersion: desktop?.required });
    });
  });
  prepare?.(f.dir);
  const node = runNode(f.dir, registry ? undefined : f.harnesses, { retryMs, timeoutMs, listTimeoutMs, egoRunner, ghVersion, registry, plugins: desktop?.plugins });
  cleanup.push(async () => {
    await node.stop();
    for (const s of hub.clients) s.terminate();
    await new Promise<void>(r => hub.close(() => r()));
    rmSync(f.base, { recursive: true, force: true });
  });
  const hello = await until(() => messages.find((m): m is Hello => m.type === "hello"));
  const start = (taskId: string, brief: string, harness: HarnessId = "codex", rest: Partial<TaskStart> = {}) =>
    send({ type: "task.start", taskId, harness, permission: "restricted", brief, ...rest });
  const end = (id: string) => until(() => messages.find((m): m is TaskEnd => m.type === "task.end" && m.taskId === id));
  const approval = (id: string) => until(() => messages.find((m): m is ApprovalRequest => m.type === "approval.request" && m.taskId === id));
  return { ...f, node, messages, config, connections, send, start, end, approval, hello,
    reconnect(acks: Record<string, number>) { ackSeq = acks; client.terminate(); } };
}

test("hello, ping, roots and unavailable harness", async () => {
  const f = await setup();
  expect(f.connections).toEqual([{ path: "/api/node/connect", auth: "Bearer user.fake-secret" }]);
  expect(f.hello).toMatchObject({ protocol: 1, nodeId: f.config.nodeId, roots: f.config.roots, tasks: [] });
  expect(f.hello.capabilities).toEqual(["sessions.read", "browser.files"]);
  expect(JSON.stringify(f.hello)).not.toContain("executable");
  f.send({ type: "ping", at: 123 }); await until(() => f.messages.find(m => m.type === "pong" && m.at === 123));
  f.start("escape", "run", "codex", { cwd: f.base });
  expect(await f.end("escape")).toMatchObject({ status: "failed", reportSource: "failure", report: { summary: expect.stringContaining("roots") } });
  const missing = f.harnesses.find(h => h.id === "opencode")!;
  missing.state = "missing";
  missing.available = false;
  f.start("missing", "run", "opencode");
  expect((await f.end("missing")).report.summary).toContain("不可用");
  expect(existsSync(path.join(f.root, "trace.jsonl"))).toBe(false);
});

test.skipIf(process.platform === "win32")("dsh uses a compatible fnm Node for version, ACP history and tasks under the Electron helper", async () => {
  const { base, bin } = workspace();
  const shim = path.join(base, "tools bin"), alias = path.join(base, "alias"), nodeBin = path.join(base, "system bin");
  const fnmBin = path.join(base, ".local", "share", "fnm", "node-versions", "v24.9.0", "installation", "bin");
  cleanup.push(async () => { vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });
  mkdirSync(shim); mkdirSync(alias); mkdirSync(nodeBin);
  mkdirSync(fnmBin, { recursive: true });
  writeFileSync(path.join(shim, "node"), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/usr/bin/false' "$@"\n`, { mode: 0o700 });
  symlinkSync(path.join(shim, "node"), path.join(alias, "node"));
  writeFileSync(path.join(nodeBin, "node"), '#!/bin/sh\n[ "$1" = "--version" ] && echo v22.16.0\n', { mode: 0o700 });
  writeFileSync(path.join(fnmBin, "node"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v24.9.0; exit 0; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o700 });
  writeFileSync(path.join(base, "package.json"), JSON.stringify({ engines: { node: ">=24.9.0" } }));
  writeFileSync(path.join(bin, "dsh"), `#!/bin/sh\n[ -z "\${ELECTRON_RUN_AS_NODE+x}" ] || exit 91\nexec /usr/bin/env node ${JSON.stringify(script)} dsh "$@"\n`);
  vi.stubEnv("PATH", [shim, alias, bin, nodeBin, "/usr/bin", "/bin"].join(path.delimiter));
  vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
  vi.stubEnv("HOME", base);
  vi.stubEnv("ALTER_TEST_FINISH_ELECTRON", "1");
  const f = await setup(undefined, 30, undefined, undefined, noEgo, undefined, new ExecutorRegistry([dsh]));
  expect(f.hello.harnesses).toMatchObject([{ id: "dsh", priority: 10, state: "ready", version: "1.2.3", sessions: true }]);
  expect(f.hello.harnesses[0]).not.toHaveProperty("nodeBin");

  const cwd = directory(f.root);
  writeFileSync(path.join(cwd, "pages.json"), JSON.stringify([[{ cwd, sessionId: "saved" }]]));
  f.send({ type: "sessions.list", requestId: "dsh-list", harness: "dsh" });
  expect(await until(() => f.messages.find(m => m.type === "sessions.result" && m.requestId === "dsh-list")))
    .toMatchObject({ sessions: [{ cwd, sessionId: "saved" }] });

  f.start("dsh-task", "finish-ok", "dsh", { cwd });
  expect(await f.end("dsh-task")).toMatchObject({ status: "completed", report: { summary: "结构化报告" } });
});

test("a registered executor supplies hello, settings, native history and task execution", async () => {
  const registry = new ExecutorRegistry();
  const plugin: ExecutorPlugin = {
    apiVersion, id: "test-executor", name: "Test executor", version: "1.0.0", settings: [modelSetting],
    async detect() {
      return { available: true, state: "ready", executable: process.execPath, version: "2.3.4" };
    },
    start(task, sink) {
      sink.session("test-session");
      sink.assistant(`${task.model}: ${task.brief}`);
      sink.turn({ status: "completed" });
      return { message() {}, async stop() {} };
    },
    sessions: {
      async list({ roots, add, results }) {
        await add({ cwd: roots[0]!, sessionId: "test-session", title: "Example" });
        return results();
      },
      async read({ roots, sessionId, metadataOnly }) {
        if (sessionId !== "test-session") throw new Error("Unknown session");
        return { cwd: roots[0]!, inRoots: true, items: metadataOnly ? [] : [{ at: 1, kind: "assistant", text: "Example" }] };
      },
    },
  };
  registry.register(plugin);
  expect(() => registry.register(plugin)).toThrow("Duplicate executor plugin");
  const incompatible = { ...plugin, apiVersion: apiVersion + 1 } as ExecutorPlugin;
  expect(() => registry.register(incompatible)).toThrow("Unsupported executor plugin API version");
  const f = await setup(undefined, 30, undefined, undefined, noEgo, undefined, registry);

  expect(f.hello.harnesses).toEqual([{ id: plugin.id, available: true, state: "ready", version: "2.3.4", sessions: true }]);
  const settings = await until(() => f.messages.find(m => m.type === "settings.state"));
  expect(settings.settings.groups.find(group => group.id === "harness")?.items).toMatchObject([
    { id: "harness.test-executor.model", title: "Test executor 模型", control: { type: "text", value: "" } },
  ]);
  f.send({ type: "settings.apply", seq: 1, item: "harness.test-executor.model", value: "test-model" });
  expect(await until(() => f.messages.find(m => m.type === "settings.result" && m.seq === 1))).toMatchObject({ ok: true });
  expect(loadConfig(f.dir).models).toEqual({ [plugin.id]: "test-model" });

  f.start("plugin-task", "run", plugin.id, { cwd: f.root });
  expect(await f.end("plugin-task")).toMatchObject({ status: "completed", nativeSessionId: "test-session",
    reportSource: "last_message", report: { summary: "test-model: run" } });
  f.send({ type: "sessions.list", requestId: "plugin-list", harness: plugin.id });
  expect(await until(() => f.messages.find(m => m.type === "sessions.result" && m.requestId === "plugin-list")))
    .toMatchObject({ sessions: [{ cwd: directory(f.root), inRoots: true, sessionId: "test-session" }] });
  f.send({ type: "sessions.read", requestId: "plugin-read", harness: plugin.id, sessionId: "test-session" });
  expect(await until(() => f.messages.find(m => m.type === "sessions.read.result" && m.requestId === "plugin-read")))
    .toMatchObject({ items: [{ at: 1, kind: "assistant", text: "Example" }] });
});

test("reports a saved profile in the handshake and detection", async () => {
  const selection = { backend: "profile", browser: "msedge" } as const;
  const f = await setup(undefined, 30, undefined, dir => saveConfig(dir, { ...loadConfig(dir), browser: selection }));
  expect(f.hello).toMatchObject({ browser: selection });
  f.send({ type: "browser.call", callId: "profile-detect", timeoutMs: 5000, operation: { command: "manage", request: { action: "detect" } } });
  const result = await until(() => f.messages.find(m => m.type === "browser.result" && m.callId === "profile-detect"));
  expect(result).toMatchObject({ output: expect.any(String) });
  if (!result || !("output" in result)) throw new Error("Missing detection result");
  const report = JSON.parse(result.output);
  expect(report).toMatchObject(selection);
  expect(loadConfig(f.dir).browser).toEqual(selection);
  expect(f.connections).toHaveLength(1);
});

test("rejects adding a root through settings and picks up local authorization on reconnect", async () => {
  const f = await setup();
  const project = directory(f.base);
  f.send({ type: "settings.apply", seq: 1, item: "workspace.add", value: project });
  expect(await until(() => f.messages.find(m => m.type === "settings.result" && m.seq === 1))).toMatchObject({ ok: false });
  expect(loadConfig(f.dir).roots).toEqual(f.config.roots);

  const roots = [...f.config.roots, project];
  saveConfig(f.dir, { ...loadConfig(f.dir), roots });
  f.reconnect({});
  const hello = await until(() => f.messages.filter(m => m.type === "hello")[1]);
  expect(hello.roots).toEqual(roots);
});

test.each([true, false])("mentions gh only when detected (%s)", async available => {
  const probe = workspace();
  try {
    const win = process.platform === "win32";
    if (available) writeFileSync(path.join(probe.bin, win ? "gh.cmd" : "gh"),
      win ? "@echo gh version 2.61.0\r\n" : "#!/bin/sh\necho gh version 2.61.0\n", { mode: 0o700 });
    const version = await detectGh({ ...process.env, PATH: probe.bin });
    expect(version).toBe(available ? "2.61.0" : undefined);
    const f = await setup(undefined, 30, undefined, undefined, noEgo, version);
    f.start("gh-hint", "检查仓库", "opencode", { cwd: f.root });
    const result = await f.end("gh-hint");
    const hint = "环境里有 gh（GitHub CLI），需要时直接用；不熟悉的子命令先 `gh <命令> --help`。";
    expect(result.report.summary).toBe("正文 检查仓库" + (available ? "\n\n" + hint : ""));
  } finally { rmSync(probe.base, { recursive: true, force: true }); }
});

test("an online node stops as unpaired when its token is removed", async () => {
  const f = await setup();
  unpair(f.dir);
  await f.node.done;
  const status = JSON.parse(readFileSync(path.join(f.dir, "status.json"), "utf8"));
  expect(status.state).toBe("未配对");
  expect(loadConfig(f.dir)).toMatchObject({ roots: f.config.roots, nodeId: f.config.nodeId, token: "", server: "" });
});

test("bootstraps cloud config once and sends cloud hello without probing a browser", async () => {
  vi.stubEnv("ALTER_NODE_CLOUD", "1");
  cleanup.unshift(async () => { vi.unstubAllEnvs(); });
  const ego = vi.fn<EgoRunner>().mockResolvedValue("ALTER_EGO_READY true\n");
  const f = await setup(undefined, 30, undefined, dir => {
    const old = loadConfig(dir);
    rmSync(path.join(dir, "config.json"));
    const env = { ALTER_NODE_CLOUD: "1", ALTER_NODE_SERVER: old.server, ALTER_NODE_TOKEN: old.token };
    const created = loadRunConfig(dir, env);
    expect(loadConfig(dir, {})).toMatchObject({ name: "云端节点", roots: ["/work"], token: old.token, server: old.server });
    expect(loadRunConfig(dir, { ...env, ALTER_NODE_TOKEN: "user.different" })).toEqual(created);
    if (process.platform !== "win32") expect(statSync(path.join(dir, "config.json")).mode & 0o777).toBe(0o600);
  }, ego);
  expect(f.hello).toMatchObject({ cloud: true, name: "云端节点", roots: ["/work"] });
  expect(f.hello.capabilities).toEqual(["sessions.read"]);
  expect(ego).not.toHaveBeenCalled();
});

test("advertises ego on hello and executes a browser call on the node", async () => {
  const ego = vi.fn<EgoRunner>().mockResolvedValueOnce("ALTER_EGO_READY true\n").mockResolvedValueOnce("guide from this node");
  const f = await setup(undefined, 30, undefined, undefined, ego);
  expect(f.hello.capabilities).toEqual(["sessions.read", "browser.files", "browser"]);
  f.send({ type: "browser.call", callId: "guide", timeoutMs: 1000, operation: { command: "skill", script: "" } });
  expect(await until(() => f.messages.find(msg => msg.type === "browser.result"))).toEqual({
    type: "browser.result", callId: "guide", output: "guide from this node",
  });
  expect(ego).toHaveBeenLastCalledWith("", { command: "skill", timeoutMs: 1000, signal: expect.any(AbortSignal) });
});

test("Codex bridges approval, replays the pending request with its original seq, queues the next turn and resumes", async () => {
  const f = await setup();
  f.start("task", "ask", "codex", { resume: "previous" });
  const req = await f.approval("task");
  expect(req).toMatchObject({ tool: "exec_command", reviewable: true, effect: "irreversible", args: { command: "echo hi" } });
  f.send({ type: "ack", taskId: "task", seq: req.seq });
  f.reconnect({ task: req.seq });
  await until(() => f.messages.filter(m => m.type === "approval.request")[1]);
  expect(f.messages.filter(m => m.type === "approval.request")).toEqual([req, req]);
  expect(f.messages.filter(m => m.type === "hello").at(-1)).toMatchObject({ tasks: [{ taskId: "task", state: "running", lastSeq: req.seq }] });
  f.send({ type: "task.message", taskId: "task", text: "补充" });
  f.send({ type: "approval.answer", taskId: "task", requestId: req.requestId, decision: "always" });
  const end = await f.end("task");
  expect(end).toMatchObject({ status: "completed", nativeSessionId: "previous", reportSource: "last_message", report: { summary: "正文 补充" } });
  const trace = readFileSync(path.join(f.root, "trace.jsonl"), "utf8");
  expect(trace).toContain('"method":"thread/resume"'); expect(trace).toContain('"sandbox":"read-only"');
  expect(trace).toContain('"approvalPolicy":"untrusted"'); expect(trace).toContain('"decision":"accept"');
  const before = f.messages.length;
  f.reconnect({ task: req.seq });
  await until(() => f.messages.slice(before).find(m => m.type === "task.end"));
  const replay = f.messages.slice(before).filter(m => "seq" in m);
  expect(replay.map(m => m.seq)).toEqual(Array.from({ length: end.seq - req.seq }, (_, i) => i + req.seq + 1));
  f.send({ type: "ack", taskId: "task", seq: end.seq });
  await until(() => existsSync(path.join(f.dir, "outbox/task.done")) || undefined);
  f.start("task", "duplicate");
  f.send({ type: "ping", at: 77 }); await until(() => f.messages.find(m => m.type === "pong" && m.at === 77));
  expect(existsSync(path.join(f.dir, "outbox/task.jsonl"))).toBe(false);
  expect(new Set(f.messages.filter(m => m.type === "task.end").map(m => m.seq)).size).toBe(1);
});

test.each(["codex", "claude-code"] as const)("%s drives native stdio, denial, finish MCP, and a crash", async harness => {
  const f = await setup();
  f.start("denied", "ask-edit", harness, { resume: "old", permission: "auto" });
  const req = await f.approval("denied");
  f.send({ type: "approval.answer", taskId: "denied", requestId: req.requestId, decision: "deny", note: "不要执行" });
  const denied = await f.end("denied");
  expect(denied).toMatchObject({ nativeSessionId: "old", reportSource: "last_message" });
  expect(denied.report.summary.trim()).toBe(harness === "codex" ? "decline" : "deny 不要执行");
  const trace = readFileSync(path.join(f.root, "trace.jsonl"), "utf8");
  expect(trace).toContain(harness === "codex" ? '"method":"turn/steer"' : "acceptEdits");
  expect(trace).toContain("不要执行");
  f.start("report", "finish-ok", harness, { permission: "full" });
  expect(await f.end("report")).toMatchObject({ status: "completed", reportSource: "finish",
    report: { summary: "结构化报告", refs: [{ kind: "file", ref: "a.txt" }] } });
  f.start("crash", "finish-crash", harness);
  expect(await f.end("crash")).toMatchObject({ status: "failed", reportSource: "failure", report: { summary: expect.stringContaining("正文 finish-crash") } });
});

test("Claude uses streaming input for a follow-up and checks error flags on success results", async () => {
  const f = await setup();
  f.start("a", "ask", "claude-code");
  const r = await f.approval("a");
  f.send({ type: "task.message", taskId: "a", text: "第二轮" });
  f.send({ type: "approval.answer", taskId: "a", requestId: r.requestId, decision: "once" });
  expect(await f.end("a")).toMatchObject({ status: "completed", report: { summary: "正文 第二轮" } });
  f.start("bad", "api-error", "claude-code");
  expect(await f.end("bad")).toMatchObject({ status: "failed", reportSource: "failure", report: { summary: expect.stringContaining("HTTP 429") } });
});

test.each(["codex", "claude-code", "dsh", "opencode"] as const)("stop kills the %s process tree before the report", async harness => {
  const f = await setup();
  f.start("long", "hold", harness, { cwd: f.root });
  await until(() => f.messages.find(m => m.type === "task.event" && m.text === "等待"));
  const pids: number[] = JSON.parse(readFileSync(path.join(f.root, "pids.json"), "utf8"));
  expect(pids).toHaveLength(process.platform === "win32" ? 3 : 2);
  for (const pid of pids) { expect(pid).toBeGreaterThan(0); process.kill(pid, 0); }
  f.send({ type: "task.stop", taskId: "long", reason: "手动停止" });
  expect(await f.end("long")).toMatchObject({ status: "interrupted", reportSource: "failure", report: { summary: "手动停止\n等待" } });
  if (process.platform !== "win32") expect(readFileSync(path.join(f.root, "trace.jsonl"), "utf8"))
    .toContain(harness === "codex" ? '"method":"turn/interrupt"' : harness === "claude-code" ? '"subtype":"interrupt"' : '"method":"session/cancel"');
  await until(() => pids.every(processExited) || undefined);
});

test("timeout settles exactly once", async () => {
  const f = await setup(250);
  f.start("slow", "ask");
  const end = await f.end("slow");
  expect(end).toMatchObject({ status: "failed", reportSource: "failure", report: { summary: expect.stringContaining("超时") } });
  expect(f.messages.filter(m => m.type === "task.end")).toHaveLength(1);
});

test("an offline terminal report is persisted before welcome and replayed from the hub cursor", async () => {
  const f = await setup(undefined, 400);
  f.start("off", "offline", "codex", { cwd: f.root });
  const prefix = await until(() => f.messages.find(m => m.type === "task.event" && m.text === "即将断网"));
  if (!("seq" in prefix)) throw Error("缺少序号");
  f.reconnect({ off: prefix.seq });
  writeFileSync(path.join(f.root, "continue"), "");
  const result = await f.end("off");
  const hello = f.messages.filter(m => m.type === "hello").at(-1)!;
  expect(hello.tasks).toEqual([{ taskId: "off", state: "ended", lastSeq: result.seq }]);
  const deployed = f.messages.filter(m => "taskId" in m && m.taskId === "off");
  expect(deployed.map(m => "seq" in m && m.seq)).toEqual(Array.from({ length: result.seq }, (_, i) => i + 1));
  expect(result.report.summary).toBe("正文 offline");
});

test("node shutdown interrupts a task and persists the terminal report", async () => {
  const f = await setup();
  f.start("exit", "hold", "codex", { cwd: f.root });
  await until(() => f.messages.find(m => m.type === "task.event" && m.text === "等待"));
  await f.node.stop();
  const entries = readFileSync(path.join(f.dir, "outbox/exit.jsonl"), "utf8").trimEnd().split("\n").map(s => JSON.parse(s));
  expect(entries.filter(e => e.type === "task.end")).toMatchObject([{ status: "interrupted", reportSource: "failure" }]);
  const pids: number[] = JSON.parse(readFileSync(path.join(f.root, "pids.json"), "utf8"));
  await until(() => pids.every(processExited) || undefined);
});

test("silent hub triggers reconnect and rejection terminates without leaking the supplied reason", async () => {
  const f = workspace();
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(hub, "listening");
  try {
    pair(f.dir, "http://127.0.0.1:" + (hub.address() as AddressInfo).port, "user.secret");
    let handshakes = 0;
    hub.on("connection", socket => socket.once("message", () => {
      if (++handshakes === 2) socket.send(JSON.stringify({ type: "rejected", reason: "user.secret" }));
    }));
    const node = runNode(f.dir, f.harnesses, { retryMs: 10, idleMs: 50, egoRunner: noEgo });
    const failure = await node.done.then(() => "", err => String(err));
    expect(failure).toContain("拒绝"); expect(failure).not.toContain("user.secret");
    expect(handshakes).toBe(2);
  } finally {
    for (const socket of hub.clients) socket.terminate();
    await new Promise<void>(resolve => hub.close(() => resolve()));
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("reports Brain offline with metadata and clears it when the same node reconnects", async () => {
  const f = workspace();
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(hub, "listening");
  pair(f.dir, "http://127.0.0.1:" + (hub.address() as AddressInfo).port, "user.fixture");
  const brain = { location: "local", online: false, name: "工作 Mac", platform: "darwin", lastSeenAt: 1760000000000 } as const;
  let brainOnline = false;
  hub.on("connection", socket => {
    if (!brainOnline) return socket.close(brainOfflineCloseCode, brainCloseReason(brain));
    socket.once("message", () => socket.send(JSON.stringify({ type: "welcome", protocol: protocolVersion, userId: "user", nodeId: "brain-id", ackSeq: {} })));
  });
  const node = runNode(f.dir, f.harnesses, { retryMs: 40, egoRunner: noEgo });
  cleanup.push(async () => {
    await node.stop();
    for (const socket of hub.clients) socket.terminate();
    await new Promise<void>(resolve => hub.close(() => resolve()));
    rmSync(f.base, { recursive: true, force: true });
  });
  const offline = await until(() => readNodeStatus(f.dir)?.failure);
  expect(offline).toMatchObject({ code: "BRAIN_OFFLINE", brain });
  brainOnline = true;
  await until(() => readNodeStatus(f.dir)?.state === "在线" || undefined);
  expect(readNodeStatus(f.dir)?.failure).toBeUndefined();
});

test.each([401, 403, 502])("takes the appropriate action for HTTP %i during upgrade", async status => {
  const f = workspace();
  const server = createServer();
  server.on("upgrade", (_req, socket) => socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  pair(f.dir, "http://127.0.0.1:" + (server.address() as AddressInfo).port, "user.fixture");
  const node = runNode(f.dir, f.harnesses, { retryMs: 10, egoRunner: noEgo });
  cleanup.push(async () => {
    await node.stop().catch(() => {});
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(f.base, { recursive: true, force: true });
  });
  const auth = status === 401 || status === 403;
  if (auth) await expect(node.done).rejects.toThrow(`HTTP ${status}`);
  expect(await until(() => readNodeStatus(f.dir)?.failure)).toMatchObject({ code: auth ? "PAIRING_REJECTED" : "CONNECTION_ERROR", detailCode: status });
});

test("distinguishes a refused Hub connection from a Brain outage", async () => {
  const f = workspace();
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  pair(f.dir, "http://127.0.0.1:" + port, "user.fixture");
  const node = runNode(f.dir, f.harnesses, { retryMs: 20, egoRunner: noEgo });
  cleanup.push(async () => { await node.stop(); rmSync(f.base, { recursive: true, force: true }); });
  expect(await until(() => readNodeStatus(f.dir)?.failure)).toMatchObject({ code: "HUB_UNREACHABLE", detailCode: "ECONNREFUSED" });
});

test.each([0, protocolVersion + 1])("surfaces the upgrade instruction when the server requires protocol %i", async serverVersion => {
  const f = workspace();
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const mismatch = protocolMismatch(serverVersion, protocolVersion);
  let version: string | string[] | undefined;
  server.on("upgrade", (req, socket) => {
    version = req.headers[protocolVersionHeader];
    const body = JSON.stringify({ ...mismatch, error: "user.secret" });
    socket.end(`HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  try {
    pair(f.dir, "http://127.0.0.1:" + (server.address() as AddressInfo).port, "user.secret");
    const node = runNode(f.dir, f.harnesses, { egoRunner: noEgo });
    try {
      await expect(node.done).rejects.toThrow(mismatch.error);
      expect(version).toBe(String(protocolVersion));
      expect(JSON.parse(readFileSync(path.join(f.dir, "status.json"), "utf8"))).toMatchObject({ state: mismatch.error, upgrade: mismatch.upgrade });
      const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const status = execFileSync(process.execPath, [cli, "status"], {
        env: { ...process.env, ALTER_NODE_HOME: f.dir }, encoding: "utf8",
      });
      expect(JSON.parse(status)).toMatchObject({ state: mismatch.error, upgrade: mismatch.upgrade });
    } finally { await node.stop().catch(() => {}); }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(f.base, { recursive: true, force: true });
  }
});

test.each(["frame", "close"] as const)("keeps a protocol rejection from the %s without reconnecting", async kind => {
  const f = workspace();
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(hub, "listening");
  let handshakes = 0;
  hub.on("connection", socket => {
    handshakes++;
    socket.once("message", () => {
      if (kind === "frame") socket.send(JSON.stringify({
        type: "rejected", code: "PROTOCOL_VERSION_MISMATCH", upgrade: "server",
      }));
      socket.close(1008, kind === "close" ? "PROTOCOL_VERSION_MISMATCH:server" : "");
    });
  });
  try {
    pair(f.dir, "http://127.0.0.1:" + (hub.address() as AddressInfo).port, "user.secret");
    const node = runNode(f.dir, f.harnesses, { retryMs: 10, egoRunner: noEgo });
    try {
      await expect(node.done).rejects.toMatchObject({ upgrade: "server", message: "Alter 服务器版本较旧，请升级服务器" });
      expect(handshakes).toBe(1);
    } finally { await node.stop().catch(() => {}); }
  } finally {
    for (const socket of hub.clients) socket.terminate();
    await new Promise<void>(resolve => hub.close(() => resolve()));
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("CLI run advertises detected shims, reports live status and drains on shutdown", async () => {
  const f = workspace(), cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const env = { ...process.env, HOME: f.base, USERPROFILE: f.base, APPDATA: f.base,
    PATH: f.bin + path.delimiter + path.dirname(process.execPath),
    TEST_LOGIN_PATH: [f.bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    ANTHROPIC_API_KEY: "fake", OPENAI_API_KEY: "fake" };
  if (process.platform === "darwin") {
    const shell = path.join(f.base, "login-shell");
    writeFileSync(shell, "#!/bin/sh\nprintf 'startup noise\\n\\0%s\\0' \"$TEST_LOGIN_PATH\"\n",
      { mode: 0o700 });
    Object.assign(env, { SHELL: shell, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
  }
  const server = createServer((req, res) => {
    if (req.url !== nodeModelPath + "/models" || req.method !== "GET" || req.headers.authorization !== "Bearer user.fake-secret") {
      res.writeHead(404).end(); return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "test/pi" }] }));
  });
  const hub = new WebSocketServer({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = configDir(process.platform, f.base, f.base);
  pair(dir, "http://127.0.0.1:" + (server.address() as AddressInfo).port, "user.fake-secret", "CLI", [f.root]);
  const tools = path.join(dir, "tools", "bin"), win = process.platform === "win32";
  mkdirSync(tools, { recursive: true });
  writeFileSync(path.join(tools, win ? "pi.cmd" : "pi"), win ? "@echo 1.8.0\r\n" : "#!/bin/sh\necho 1.8.0\n", { mode: 0o700 });
  const wire: NodeMessage[] = [];
  hub.on("connection", socket => socket.on("message", raw => {
    const m: NodeMessage = JSON.parse(raw.toString()); wire.push(m);
    if (m.type === "hello") {
      socket.send(JSON.stringify({ type: "welcome", protocol: 1, userId: "user", nodeId: "brain-id", ackSeq: {} }));
      socket.send(JSON.stringify({ type: "task.start", taskId: "cli", harness: "codex", brief: "hold", permission: "auto" }));
    }
  }));
  const child = spawn(process.execPath, [cli, "run"], { env: { ...env, ...(win && { ALTER_DESKTOP_HELPER: "1" }) }, stdio: "pipe" });
  const exited = once(child, "exit");
  try {
    await until(() => wire.find(m => m.type === "task.event" && m.text === "等待"));
    expect(wire[0]).toMatchObject({ type: "hello", harnesses: [{ state: "ready", available: true, version: "1.2.3" },
      { available: true, version: "1.2.3" }, { available: true, sessions: true, version: "1.2.3" }, { available: true, sessions: true, version: "1.2.3" },
      { id: "pi", state: "ready", available: true, sessions: true, version: "1.8.0", models: ["test/pi"] }] });
    expect(JSON.parse(execFileSync(process.execPath, [cli, "status"], { env, encoding: "utf8" })).state).toBe("在线");
    // Windows child.kill is a hard termination. Use the same stop request as the desktop app.
    if (win) requestDesktopStop(dir, (await until(() => desktopRun(dir))).id);
    else child.kill("SIGTERM");
    expect((await exited)[0]).toBe(0);
    expect(readFileSync(path.join(dir, "outbox/cli.jsonl"), "utf8")).toContain('"status":"interrupted"');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") await killTree(child); else child.kill("SIGTERM");
      await exited;
    }
    for (const s of hub.clients) s.terminate();
    await new Promise<void>(resolve => hub.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(f.base, { recursive: true, force: true });
  }
});

test.each(["dsh", "opencode"] as const)("%s maps ACP updates, reports and stop reasons", async harness => {
  const f = await setup();
  const model = harness === "dsh" ? '["zen","deepseek-v4-flash"]' : "zen/deepseek-v4-flash";
  saveConfig(f.dir, { ...f.config, models: { [harness]: model } });
  f.reconnect({});
  const hello = await until(() => f.messages.filter(m => m.type === "hello")[1]);
  expect(hello.harnesses.find(h => h.id === harness)).toMatchObject({ sessions: true, model });
  f.start("text", "流式回复", harness, { thinking: "medium", cwd: f.root });
  expect(await f.end("text")).toMatchObject({ nativeSessionId: "new-acp", status: "completed", reportSource: "last_message", report: { summary: "正文 流式回复" } });
  expect(f.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "thinking", text: "思考" }), expect.objectContaining({ kind: "tool_call", tool: "读文件", args: { path: "a" } }),
    expect.objectContaining({ kind: "tool_result", tool: "读文件", text: "文件内容" }),
  ]));
  const trace = readFileSync(path.join(f.root, "trace.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
  expect(trace.filter(m => m.method === "session/set_config_option").map(m => m.params)).toEqual([
    { sessionId: "new-acp", configId: "model", value: model }, { sessionId: "new-acp", configId: "reasoning_effort", value: "low" },
  ]);
  for (const brief of ["finish-ok", "finish-crash", "refusal", "max_tokens", "cancelled"]) {
    f.start(brief, brief, harness);
    const e = await f.end(brief);
    if (brief === "finish-ok") expect(e).toMatchObject({ status: "completed", reportSource: "finish", report: { summary: "结构化报告", refs: [{ kind: "file", ref: "a.txt" }] } });
    else expect(e).toMatchObject({ status: brief === "cancelled" ? "interrupted" : "failed", reportSource: "failure",
      report: { summary: expect.stringContaining("正文 " + brief) } });
  }
}, 30000);

test("ACP resume, load replay, follow-up and occupied sessions", async () => {
  const f = await setup();
  saveConfig(f.dir, { ...f.config, models: { dsh: "仅新会话" } });
  for (const method of ["resume", "load"]) {
    if (method === "load") writeFileSync(path.join(f.root, "load-only"), "");
    f.start(method, "finish-ask", "dsh", { resume: "saved" });
    const req = await f.approval(method);
    f.send({ type: "task.message", taskId: method, text: "续写" });
    f.send({ type: "approval.answer", taskId: method, requestId: req.requestId, decision: "always" });
    expect(await f.end(method)).toMatchObject({ status: "completed", nativeSessionId: "saved", reportSource: "last_message", report: { summary: "正文 续写" } });
    expect(f.messages.filter(m => m.type === "task.end" && m.taskId === method)).toHaveLength(1);
    expect(readFileSync(path.join(f.root, "trace.jsonl"), "utf8")).toContain('"method":"session/' + method + '"');
    expect(f.messages.some(m => m.type === "task.event" && m.text === "旧会话正文")).toBe(false);
  }
  f.start("busy", "run", "dsh", { resume: "busy" });
  expect(await f.end("busy")).toMatchObject({ status: "failed", reportSource: "failure", report: { summary: expect.stringContaining("该会话正在原界面打开，关掉后再试") } });
  expect(readFileSync(path.join(f.root, "trace.jsonl"), "utf8")).not.toContain("session/set_config_option");
}, 30000);

test.each([
  ["restricted", "read", "read", "deny", "no"],
  ["restricted", "search", "read", "once", "yes"],
  ["auto", "read", null, null, "yes"], ["auto", "edit", null, null, "yes"], ["auto", "fetch", null, null, "yes"],
  ["auto", "move", "write", "once", "yes"], ["auto", "delete", "irreversible", "deny", "no"],
  ["auto", "execute", "irreversible", "always", "yes"],
  ["full", "execute", null, null, "yes"], ["full", "missing", null, null, "cancelled"],
] as const)("ACP permissions %s / %s", async (permission, kind, effect, decision, outcome) => {
  const f = await setup();
  f.start("ask", "ask-" + kind, "opencode", { permission });
  if (decision) {
    const req = await f.approval("ask");
    expect(req).toMatchObject({ effect, tool: "原生工具", args: { command: "test" } });
    f.send({ type: "approval.answer", taskId: "ask", requestId: req.requestId, decision });
  }
  expect(await f.end("ask")).toMatchObject({ status: "completed", report: { summary: outcome } });
  expect(f.messages.filter(m => m.type === "approval.request")).toHaveLength(decision ? 1 : 0);
});

test("sessions.list paginates across roots, marks real cwd and keeps an exact cwd filter", async () => {
  const f = await setup();
  const root = directory(f.root), sub = path.join(root, "子目录"), escape = path.join(root, "link");
  mkdirSync(sub); symlinkSync(f.bin, escape, process.platform === "win32" ? "junction" : "dir");
  const row = (id: number, cwd = root) => ({ sessionId: String(id), cwd, updatedAt: new Date(1740000000000 + id).toISOString(), title: "会话 " + id });
  const second = path.join(f.base, "第二个 root");
  mkdirSync(second);
  saveConfig(f.dir, { ...f.config, roots: [path.join(f.base, "missing"), root, directory(second)] });
  const pages = [[row(21, second), row(1001, "."), row(1000, escape), row(999, f.base), row(0)], [row(23, sub), ...Array.from({ length: 22 }, (_, i) => row(i + 1)).filter(r => r.sessionId !== "21")]];
  writeFileSync(path.join(root, "pages.json"), JSON.stringify(pages));
  async function list(requestId: string, harness: HarnessId, cwd?: string, limit?: number) {
    f.send({ type: "sessions.list", requestId, harness, cwd, limit });
    return until(() => f.messages.filter(m => m.type === "sessions.result").find(m => m.requestId === requestId));
  }
  const all = await list("all", "opencode");
  expect(all.error).toBeUndefined();
  expect(all.sessions.map(s => s.sessionId)).toEqual(["1000", "999", ...Array.from({ length: 18 }, (_, i) => String(23 - i))]);
  expect(all.sessions[0]).toMatchObject({ cwd: directory(f.bin), inRoots: false });
  expect(all.sessions.find(s => s.sessionId === "21")).toMatchObject({ cwd: directory(second), inRoots: true });
  expect(all.sessions[2]).toEqual({ sessionId: "23", cwd: sub, updatedAt: 1740000000023, title: "会话 23", inRoots: true });
  expect((await list("exact", "opencode", root, 1)).sessions.map(s => s.sessionId)).toEqual(["22"]);
  expect(await list("outside", "opencode", escape)).toMatchObject({ sessions: [{ sessionId: "1000", cwd: directory(f.bin), inRoots: false }] });
  expect(await list("relative", "opencode", ".")).toMatchObject({ sessions: [], error: expect.stringContaining("绝对工作目录") });
  expect(await list("threads", "codex", root)).toMatchObject({ sessions: [{ sessionId: "codex-1", cwd: root, title: "保存的线程", updatedAt: 1790000000000, inRoots: true }] });
  expect(readFileSync(path.join(root, "trace.jsonl"), "utf8")).not.toContain("session/new");
});

test("sessions.read loads ACP history outside roots and rejects an invalid cwd before loading", async () => {
  const f = await setup();
  const cwd = directory(f.bin);
  writeFileSync(path.join(f.root, "pages.json"), JSON.stringify([
    [{ sessionId: "relative", cwd: "." }], [{ sessionId: "opencode-history", cwd }],
  ]));
  async function read(requestId: string, sessionId: string, since?: number) {
    f.send({ type: "sessions.read", requestId, harness: "opencode", sessionId, since });
    return until(() => f.messages.filter(m => m.type === "sessions.read.result").find(m => m.requestId === requestId));
  }
  expect(await read("relative", "relative")).toMatchObject({ error: expect.stringContaining("绝对工作目录"), items: [] });
  const trace = () => readFileSync(path.join(f.root, "trace.jsonl"), "utf8");
  expect(trace()).not.toContain("session/load");
  const since = Date.parse("2026-02-01T00:00:00.003Z");
  const items = [{ kind: "assistant", text: "完成", at: since + 1 }];
  expect(await read("outside", "opencode-history", since)).toMatchObject({ cwd, inRoots: false, items });
  expect(trace()).not.toContain("session/prompt");

  vi.stubEnv("HOME", f.base); vi.stubEnv("USERPROFILE", f.base);
  cleanup.unshift(async () => { vi.unstubAllEnvs(); });
  writeFileSync(path.join(f.base, "pages.json"), JSON.stringify([[{ sessionId: "opencode-history", cwd }]]));
  saveConfig(f.dir, { ...f.config, roots: [] });
  expect(await read("no-roots", "opencode-history", since)).toMatchObject({ cwd, inRoots: false, items });
  expect(readFileSync(path.join(f.base, "trace.jsonl"), "utf8")).toContain("session/load");
});

test("a timed out sessions.list replies with an error and releases its process", async () => {
  const f = await setup(undefined, 30, process.platform === "win32" ? 4000 : 1400);
  writeFileSync(path.join(f.root, "hang"), "");
  f.send({ type: "sessions.list", requestId: "slow", harness: "opencode" });
  const pid = await until(() => existsSync(path.join(f.root, "listing.pid")) ? Number(readFileSync(path.join(f.root, "listing.pid"), "utf8")) : undefined);
  expect(await until(() => f.messages.find(m => m.type === "sessions.result"))).toMatchObject({ requestId: "slow", sessions: [], error: "列出会话超时" });
  await until(() => processExited(pid) || undefined);
});

function desktopConnection(plugins: () => NodePlugin[], required = 1) {
  return setup(undefined, 30, undefined, undefined, noEgo, undefined, undefined, { plugins, required });
}

test("desktop registry exchanges shared frames, cancels once and isolates reconnects", async () => {
  const frames = JSON.parse(readFileSync(new URL("../../../packages/node-protocol/test/fixtures/plugin-frames.json", import.meta.url), "utf8"));
  const signals: AbortSignal[] = [];
  const pending = Promise.withResolvers<{ content: string }>();
  const stop = vi.fn();
  const reports: (() => void)[] = [];
  const f = await desktopConnection(() => {
    let ready = false;
    return [{
      id: "probe", name: "探针",
      report: () => ({ state: ready ? "ok" : "connecting", enabled: true,
        tools: [{ name: "echo", effect: "read", defaultEffect: "read", description: "Echo" }] }),
      start(report) { reports.push(report); ready = true; report(); },
      async execute(call, signal) {
        signals.push(signal);
        if (call.callId !== "sample") return pending.promise;
        return { content: (call.args as { text: string }).text };
      },
      stop,
    }];
  });
  expect(f.hello).toMatchObject({ desktopPluginVersion: 1, plugins: [{ id: "probe", state: "connecting" }] });
  const states = () => f.messages.filter(m => m.type === "plugins.state");
  expect(await until(() => states()[0])).toEqual(frames.inventory);
  const results = () => f.messages.filter(m => m.type === "tool.result");
  f.send(frames.call);
  expect(await until(() => results()[0])).toEqual(frames.result);
  f.send({ ...frames.call, callId: "bad", expectedEffect: "write" });
  expect(await until(() => results()[1])).toMatchObject({ isError: true });
  expect(signals).toHaveLength(1);
  const call = { ...frames.call, callId: "pending" };
  f.send(call);
  f.send(call);
  f.send(frames.cancel);
  expect(await until(() => results()[2])).toEqual(frames.cancelled);
  expect(signals).toHaveLength(2);
  expect(signals[1]!.aborted).toBe(true);
  f.send({ ...call, callId: "lost" });
  await until(() => signals[2]);
  f.reconnect({});
  await until(() => states()[1]);
  expect(signals[2]!.aborted).toBe(true);
  expect(stop).toHaveBeenCalledTimes(1);
  reports[0]!();
  pending.resolve({ content: "too late" });
  reports[1]!();
  await until(() => states()[2]);
  f.send({ type: "ping", at: 123 });
  await until(() => f.messages.find(m => m.type === "pong"));
  expect(results()).toHaveLength(3);
  expect(states()).toHaveLength(3);
  await f.node.stop();
  expect(stop).toHaveBeenCalledTimes(2);
});

test("desktop plugin upgrade warning keeps the session online without executing tools", async () => {
  const start = vi.fn(), execute = vi.fn();
  const f = await desktopConnection(() => [{ id: "probe", name: "Probe", start, execute, stop() {},
    report: () => ({ enabled: true, state: "ok", tools: [{ name: "echo", effect: "read" }] }) }], 2);
  await until(() => f.messages.find(m => m.type === "settings.state"));
  expect(readNodeStatus(f.dir)).toMatchObject({ upgrade: "node", state: "本机在线，桌面插件需要升级节点" });
  f.send({ type: "tool.call", callId: "c", adapterId: "probe", toolName: "echo", expectedEffect: "read", args: {} });
  expect(await until(() => f.messages.find(m => m.type === "tool.result"))).toMatchObject({ ok: false });
  expect(start).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  f.send({ type: "ping", at: 123 });
  await until(() => f.messages.find(m => m.type === "pong"));
});

test("one plugin failing to start does not block its peer and disabled tools stop executing", async () => {
  let enabled = true;
  let report!: () => void;
  const execute = vi.fn(async () => ({ content: "done" }));
  const f = await desktopConnection(() => ["broken", "working"].map(id => ({
    id, name: id, execute, stop() {},
    report: () => ({ enabled, state: enabled ? "ok" : "off", tools: [{ name: "run", effect: "read" }] }),
    start(notify) {
      if (id === "broken") throw new Error("initialization failed");
      report = notify;
    },
  })));
  const states = () => f.messages.filter(m => m.type === "plugins.state");
  expect(await until(() => states()[0])).toMatchObject({ plugins: [{ state: "error" }, { state: "ok" }] });
  const call = (adapterId: string) => f.send({ type: "tool.call", adapterId, toolName: "run",
    callId: adapterId + enabled, expectedEffect: "read", args: {} });
  call("broken");
  call("working");
  const results = () => f.messages.filter(m => m.type === "tool.result");
  expect(await until(() => results()[1])).toMatchObject({ content: "done" });
  enabled = false;
  report();
  expect(await until(() => states()[1])).toMatchObject({ plugins: [{ state: "error" }, { state: "off" }] });
  call("working");
  expect(await until(() => results()[2])).toMatchObject({ isError: true });
  expect(execute).toHaveBeenCalledTimes(1);
});
