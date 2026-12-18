import { loadBrain } from "../brain.ts";
import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { hubPlanModelHeader, nodeModelPath, type NativeSession, type Usage } from "@alter/node-protocol";
import { atomicWrite, inside, serverOrigin, taskDirectory, type Config } from "../config.ts";
import { killTree, spawnTree } from "../spawn.ts";
import { pythonEnv } from "../python.ts";
import type { Input, Outcome, RunningTask, Sink } from "./types.ts";

const tokenEnv = "ALTER_PI_NODE_TOKEN";
const planHeaders = { [hubPlanModelHeader]: "plan" };
const agentDirectory = (dir: string) => path.join(dir, "pi-agent");
export const sessionDirectory = (dir: string) => path.join(agentDirectory(dir), "sessions");
const activeSessions = new Set<string>();

type Block = { type: string; text?: string };
type Message = { role: string; content?: Block[] | string; stopReason?: string; errorMessage?: string;
  usage?: { input: number; output: number; cacheRead: number } };
type Model = { id: string; provider: string; baseUrl: string; api: string };
type PiModel = { id: string; contextWindow?: number; maxTokens?: number; input?: ("text" | "image")[]; reasoning?: boolean };
type State = { sessionId: string; model?: Model };
type Frame = { type: string; id?: string; success?: boolean; data?: unknown; error?: string; aborted?: boolean;
  message?: Message; assistantMessageEvent?: { type: string; contentIndex: number; delta?: string };
  toolName?: string; args?: unknown; result?: { content?: Block[] }; isError?: boolean };

function body(content?: Message["content"]) {
  return typeof content === "string" ? content : content?.flatMap(b => b.type === "text" && b.text ? [b.text] : []).join("\n");
}

async function* sessionFiles(dir: string, signal: AbortSignal) {
  const folder = sessionDirectory(dir);
  const files = await readdir(folder, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const buffer = Buffer.alloc(64 * 1024);
  for (const file of files) {
    signal.throwIfAborted();
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    const filename = path.join(folder, file.name);
    const row = await open(filename).then(async handle => {
      try {
        const { bytesRead } = await handle.read(buffer);
        const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
        lines.pop(); // The last record might be incomplete.
        const header = JSON.parse(lines.shift() ?? "");
        if (header?.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") return;
        let title: string | undefined;
        for (const line of lines) {
          const entry = JSON.parse(line);
          if (entry?.type === "message" && entry.message?.role === "user") {
            title = body(entry.message.content)?.trim().slice(0, 200);
            break;
          }
        }
        return { sessionId: header.id, cwd: header.cwd, title, updatedAt: Math.trunc((await handle.stat()).mtimeMs) };
      } finally { await handle.close(); }
    }).catch(() => undefined); // Pi may still be writing the session, or the user may have deleted it.
    if (row) yield { ...row, filename };
  }
}

export async function* piSessions(dir: string, signal: AbortSignal): AsyncGenerator<NativeSession> {
  for await (const { filename: _, ...row } of sessionFiles(dir, signal)) yield row;
}

function quotaReason(reason: string) {
  // pi-ai wraps the OpenAI error body as e.g. '429: {"message":"…"}'.
  const json = /^429\b[^\n{]*(\{[\s\S]*\})\s*$/.exec(reason)?.[1];
  if (json) {
    try {
      const error = JSON.parse(json);
      const message = error?.error?.message ?? error?.message;
      if (typeof message === "string" && message) return message;
    } catch { /* Keep the original diagnostic. */ }
  }
  return reason;
}

class ModelListError extends Error {
  readonly unavailable: boolean;
  constructor(message: string, unavailable = false) {
    super(message);
    this.unavailable = unavailable;
  }
}

async function fetchModelList(baseUrl: string, token: string, signal: AbortSignal, headers?: Record<string, string>) {
  let response: Response, payload: { data?: PiModel[]; error?: { message?: string } | string } | null;
  try {
    response = await fetch(baseUrl + "/models", { headers: { ...headers, Authorization: "Bearer " + token }, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    payload = await response.json().catch(() => null);
  } catch { throw new ModelListError("无法连接模型服务以获取内置 pi 的模型列表", true); }
  const error = payload?.error;
  if (response.status === 429 && typeof error === "object" && typeof error?.message === "string" && error.message) {
    throw new ModelListError(error.message);
  }
  if (!response.ok) {
    // Old gateways forward ordinary API calls only with a browser session. Old local Brains require gateway trust.
    const legacy = response.status === 401 && (error === "Login required" || error === "Gateway authentication required");
    throw new ModelListError("获取内置 pi 模型列表失败（HTTP " + response.status + "）",
      legacy || [404, 405, 501, 502, 503, 504].includes(response.status));
  }
  if (!Array.isArray(payload?.data)) throw new ModelListError("模型服务未返回有效的内置 pi 模型列表");
  const models = new Map<string, PiModel>();
  for (const model of payload.data) {
    if (typeof model?.id !== "string" || !model.id.trim() || models.has(model.id)) continue;
    const { id, contextWindow, maxTokens, input, reasoning } = model;
    models.set(id, { id, contextWindow, maxTokens, input, reasoning });
  }
  return models;
}

async function piModelSource(config: Config, brain: ReturnType<typeof loadBrain>, signal: AbortSignal) {
  const origin = serverOrigin(config.server);
  const baseUrl = origin + nodeModelPath;
  try { return { baseUrl, token: config.token, models: await fetchModelList(baseUrl, config.token, signal), hub: false }; }
  catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ModelListError) || !error.unavailable) throw error;
  }
  const { server, token } = brain && origin === `http://127.0.0.1:${brain.port}` ? brain : config;
  const hubUrl = serverOrigin(server) + "/gateway/llm/v1";
  return { baseUrl: hubUrl, token, models: await fetchModelList(hubUrl, token, signal, planHeaders), hub: true };
}

export async function piModelIds(config: Config, brain: ReturnType<typeof loadBrain>, signal: AbortSignal) {
  return config.token ? [...(await piModelSource(config, brain, signal)).models.keys()] : [];
}

function privateDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("内置 pi 的配置或会话目录无效");
  if (process.platform !== "win32") chmodSync(dir, 0o700);
}

function skillArguments(config: Config) {
  const configured = process.env.ALTER_NODE_SKILLS_DIR?.trim() || config.skillsDir?.trim();
  if (!configured) return ["--no-skills"];
  const root = path.resolve(configured);
  const current = path.join(root, "current");
  try {
    if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      const exported = lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink();
      const dir = exported ? current : root;
      if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        // Explicit --skill paths still load with discovery disabled in pi 1.8.
        return ["--no-skills", "--skill", dir];
      }
    }
  } catch { /* An unavailable optional export leaves skill discovery disabled. */ }
  return ["--no-skills"];
}

export function startPi(task: Input, sink: Sink, dir: string, config: Config, env: NodeJS.ProcessEnv = process.env): RunningTask {
  const shutdown = new AbortController();
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  let child: ReturnType<typeof spawnTree> | undefined;
  let stopping = false, serial = 0, stderr = "", sessionKey: string | undefined, prompting = false, failed = false;
  let last: Message | undefined, usage: Usage = {};
  const streamed = new Map<number, number>();
  function fail(reason: string) {
    if (stopping || failed) return;
    failed = true;
    sink.turn({ status: "failed", reason, usage });
  }
  function rpc<T = unknown>(type: string, params?: object) {
    const running = child!;
    return new Promise<T>((resolve, reject) => {
      const id = String(++serial);
      pending.set(id, { resolve: value => resolve(value as T), reject });
      running.stdin.write(JSON.stringify({ id, type, ...params }) + "\n");
    });
  }
  async function message(text: string) {
    last = undefined; usage = {}; streamed.clear(); prompting = true;
    const { disposition } = await rpc<{ disposition: string }>("prompt", { message: text });
    if (!stopping && disposition !== "started") throw new Error("内置 pi 未开始处理任务");
  }
  function receive(frame: Frame) {
    if (frame.type === "response" && frame.id !== undefined) {
      const request = pending.get(frame.id);
      pending.delete(frame.id);
      if (frame.success) request?.resolve(frame.data);
      else request?.reject(new Error(frame.error || "内置 pi 拒绝了 RPC 请求"));
      return;
    }
    if (stopping || failed || !prompting) return;
    const update = frame.assistantMessageEvent, msg = frame.message;
    if (frame.type === "message_start" && msg?.role === "assistant") streamed.clear();
    if (frame.type === "message_update" && update?.delta) {
      if (update.type === "text_delta") {
        streamed.set(update.contentIndex, (streamed.get(update.contentIndex) ?? 0) + update.delta.length);
        sink.event({ kind: "text", text: update.delta });
      } else if (update.type === "thinking_delta") sink.event({ kind: "thinking", text: update.delta });
    } else if (frame.type === "message_end" && msg?.role === "assistant") {
      last = msg;
      const text = body(msg.content);
      if (text?.trim()) sink.assistant(text);
      if (typeof msg.content === "string" && msg.content && !streamed.size) sink.event({ kind: "text", text: msg.content });
      if (Array.isArray(msg.content)) msg.content.forEach((b, i) => {
        const remaining = b.type === "text" && b.text?.slice(streamed.get(i) ?? 0);
        if (remaining) sink.event({ kind: "text", text: remaining });
      });
      if (msg.usage) usage = { inputTokens: (usage.inputTokens ?? 0) + msg.usage.input,
        outputTokens: (usage.outputTokens ?? 0) + msg.usage.output, cacheReadTokens: (usage.cacheReadTokens ?? 0) + msg.usage.cacheRead };
    } else if (frame.type === "tool_execution_start") {
      sink.event({ kind: "tool_call", tool: frame.toolName, args: frame.args });
    } else if (frame.type === "tool_execution_end") {
      sink.event({ kind: "tool_result", tool: frame.toolName, text: body(frame.result?.content), isError: frame.isError });
    } else if (frame.type === "agent_settled") {
      prompting = false;
      const outcome: Outcome = frame.aborted || last?.stopReason === "aborted" ? { status: "interrupted", reason: "内置 pi 已中断本轮" }
        : last?.stopReason === "error" ? { status: "failed", reason: quotaReason(last.errorMessage || "内置 pi 模型调用失败") }
        : last?.stopReason === "length" ? { status: "failed", reason: "内置 pi 达到模型输出长度上限" }
        : last ? { status: "completed" } : { status: "failed", reason: "内置 pi 未返回助手消息" };
      sink.turn({ ...outcome, usage });
    }
  }

  void (async () => {
    const signal = shutdown.signal;
    const { baseUrl, token, models, hub } = await piModelSource(config, loadBrain(dir), signal);
    signal.throwIfAborted();
    if (!models.size) throw new Error("没有可用的内置 pi 模型，请在 Brain 的模型池启用模型");
    const modelId = task.model ?? models.keys().next().value!;
    if (!models.has(modelId)) throw new Error("节点配置的内置 pi 模型不在可用列表中：" + modelId);
    const root = agentDirectory(dir), sessions = sessionDirectory(dir);
    // Concurrent launches can choose different endpoints. Keep their model files separate and reuse the session directory.
    const agent = hub ? path.join(root, "hub") : root;
    privateDirectory(root);
    if (hub) privateDirectory(agent);
    privateDirectory(sessions);
    let resumeFile: string | undefined;
    const claim = (id: string) => {
      const key = path.join(sessions, id);
      if (activeSessions.has(key)) throw new Error("内置 pi 会话正在另一个节点任务中使用");
      activeSessions.add(key);
      sessionKey = key;
    };
    if (task.resume) {
      for await (const row of sessionFiles(dir, signal)) {
        if (row.sessionId !== task.resume) continue;
        const cwd = taskDirectory(config.roots, row.cwd);
        if (!inside(cwd, task.cwd) || !inside(task.cwd, cwd)) throw new Error("内置 pi 会话的工作目录与任务目录不一致");
        resumeFile = row.filename;
        break;
      }
      if (!resumeFile) throw new Error("找不到内置 pi 会话");
      claim(task.resume);
    }
    signal.throwIfAborted();
    atomicWrite(path.join(agent, "models.json"), JSON.stringify({ providers: { alter: {
      baseUrl, api: "openai-completions", apiKey: "$" + tokenEnv, ...(hub && { headers: planHeaders }), models: [...models.values()],
    } } }, null, 2) + "\n");
    // Pi RPC has no built-in tool approvals. --no-approve disables project trust.
    const tools = task.permission === "restricted" ? "read,grep,find,ls,edit,write" : "read,grep,find,ls,bash,edit,write";
    const args = ["--mode", "rpc", "--offline", "--no-approve", "--no-extensions", "--no-mcp", ...skillArguments(config), "--no-prompt-templates",
      "--session-dir", sessions, "--tools", tools, ...(resumeFile ? ["--session", resumeFile] : ["--provider", "alter", "--model", modelId])];
    const running = child = spawnTree(task.executable, args, task.cwd,
      { ...pythonEnv(dir, env), PI_CODING_AGENT_DIR: agent, [tokenEnv]: token });
    running.stderr.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-2000); });
    let remaining = "";
    // Pi frames are delimited by LF only. readline also splits at Unicode separators.
    running.stdout.setEncoding("utf8").on("data", chunk => {
      const lines = (remaining + chunk).split("\n");
      remaining = lines.pop()!;
      for (const line of lines) if (line.trim()) {
        try { receive(JSON.parse(line)); }
        catch { fail("内置 pi 返回无效 JSON 事件"); }
      }
    });
    running.stdin.on("error", err => fail(err.message));
    running.on("error", err => fail(err.message));
    const exited = () => fail(["内置 pi 消息流在轮结束前关闭", stderr.trim()].filter(Boolean).join("\n"));
    running.once("close", exited);
    running.once("exit", () => setTimeout(exited, 100).unref());

    const state = await rpc<State>("get_state");
    if (stopping) return;
    if (!state.sessionId || (task.resume && state.sessionId !== task.resume)) throw new Error("内置 pi 返回了无效的会话 ID");
    if (!sessionKey) claim(state.sessionId);
    sink.session(state.sessionId);
    const isGatewayModel = (model?: Model) => model?.provider === "alter" && model.api === "openai-completions" &&
      model.baseUrl === baseUrl && models.has(model.id);
    if (!isGatewayModel(state.model) || (!resumeFile && state.model?.id !== modelId)) {
      const model = await rpc<Model>("set_model", { provider: "alter", modelId });
      if (!isGatewayModel(model) || model.id !== modelId) throw new Error("内置 pi 未选中网关提供的模型");
    }
    if (stopping) return;
    await rpc("set_auto_retry", { enabled: false });
    if (!stopping) await message(task.brief);
  })().catch(error => fail(error instanceof Error ? error.message : String(error)));

  return { message, async stop(interrupt) {
    stopping = true; shutdown.abort();
    try {
      if (child) await killTree(child, interrupt && prompting && child.exitCode === null && child.signalCode === null ? rpc("abort") : undefined);
    } finally {
      for (const { reject } of pending.values()) reject(new Error("任务已结束"));
      pending.clear();
      if (sessionKey) activeSessions.delete(sessionKey);
    }
  } };
}
