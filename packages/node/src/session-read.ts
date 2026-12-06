import { homedir } from "node:os";
import path from "node:path";
import type { SessionsRead, SessionsReadResult } from "@alter/node-protocol";
import { acpArgs, initializeAcp, permissionEnv } from "./adapters/acp.ts";
import { sessionDirectory } from "./adapters/pi.ts";
import { stdioRpc } from "./adapters/rpc.ts";
import { loadConfig, taskDirectory } from "./config.ts";
import { atMs, blockText, fileTranscript, object, Transcript } from "./session-transcript.ts";
import type { Detected } from "./spawn.ts";

const acpKinds = new Map<string, "user" | "assistant" | "thinking">([
  ["user_message_chunk", "user"], ["agent_message_chunk", "assistant"], ["agent_thought_chunk", "thinking"],
]);

// OpenCode encodes the low 48 bits of epoch milliseconds * 4096.
function opencodeTimestamp(hex: string, reference: number, descending = false) {
  const period = 2 ** 36, low = parseInt(hex, 16);
  if (!Number.isFinite(low)) return;
  const relative = Math.floor((descending ? 2 ** 48 - 1 - low : low) / 4096);
  return relative + Math.round((reference - relative) / period) * period;
}

export function acpTranscript(sessionId: string, reference = Date.now()) {
  const log = new Transcript();
  const tools = new Map<string, Record<string, unknown>>();
  const sessionTime = /^ses_([0-9a-f]{12})/.exec(sessionId)?.[1];
  let at = sessionTime ? opencodeTimestamp(sessionTime, reference, true) : undefined;
  let previous: { id: string; kind: string } | undefined;
  return {
    items: log.items,
    update(params: unknown) {
      const notification = object(params);
      if (notification.sessionId !== sessionId) return;
      const u = object(notification.update);
      const id = typeof u.messageId === "string" ? u.messageId : "";
      const encoded = /^msg_([0-9a-f]{12})/.exec(id)?.[1];
      at = atMs(u.timestamp) ?? (encoded ? opencodeTimestamp(encoded, reference) : undefined) ?? at;
      const kind = typeof u.sessionUpdate === "string" ? acpKinds.get(u.sessionUpdate) : undefined;
      const content = object(u.content);
      const text = blockText(content);
      if (kind && text) {
        const last = log.items.at(-1);
        if (content.type === "text" && id && previous?.id === id && previous.kind === kind && last?.kind === kind) last.text += text;
        else log.text(kind, text, at);
        previous = content.type === "text" ? { id, kind } : undefined;
      }
      if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
      previous = undefined;
      if (typeof u.toolCallId !== "string") return;
      const callId = u.toolCallId;
      const prior = tools.get(callId);
      const call = { ...prior, ...u };
      tools.set(callId, call);
      if (!prior) log.call(callId, call.name ?? call.title ?? call.kind, call.rawInput, at);
      if ((call.status === "completed" || call.status === "failed") && call.status !== prior?.status) {
        const content = Array.isArray(call.content) ? call.content.map(part => object(part).content).filter(Boolean) : undefined;
        log.result(callId, undefined, content?.length ? content : call.rawOutput, call.status === "failed", at);
      }
    },
  };
}

export async function readSession(dir: string, harnesses: Detected[], request: SessionsRead, signal: AbortSignal): Promise<SessionsReadResult> {
  const { harness, requestId, sessionId, limit, since } = request;
  const result = { type: "sessions.read.result", requestId, harness } as const;
  let rpc: ReturnType<typeof stdioRpc> | undefined;
  async function read() {
    signal.throwIfAborted();
    const agent = harnesses.find(h => h.id === harness && h.available && h.sessions);
    if (!agent?.executable) throw new Error("代理不可用或不支持读取会话");
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256 || /[\x00-\x1f]/.test(sessionId)) throw new Error("无效的会话 ID");
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error("limit 需要非负整数");
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new Error("since 需要非负整数");
    const { roots } = loadConfig(dir);
    if (!roots.length) throw new Error("没有已授权的工作目录");
    if (harness !== "opencode") {
      const codex = process.env.CODEX_HOME || path.join(homedir(), ".codex");
      const stores = {
        "claude-code": [path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "projects")],
        codex: [path.join(codex, "sessions"), path.join(codex, "archived_sessions")],
        dsh: [path.join(process.env.DSH_HOME || path.join(homedir(), ".dsh"), "sessions")],
        pi: [sessionDirectory(dir)],
      };
      return fileTranscript(harness, stores[harness], sessionId, roots, signal, limit === 0);
    }

    const startDir = roots.find(root => {
      try { taskDirectory(roots, root); return true; } catch { return false; }
    });
    if (!startDir) throw new Error("没有可用的工作目录");
    let history: ReturnType<typeof acpTranscript> | undefined;
    rpc = stdioRpc(agent.executable, acpArgs(harness), startDir, true, async (method, params, request) => {
      if (request && method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
      if (!request && method === "session/update") history?.update(params);
    }, permissionEnv(harness, "restricted"));
    const capabilities = await initializeAcp(rpc);
    if (!capabilities.sessionCapabilities?.list) throw new Error("代理不支持 session/list");
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      signal.throwIfAborted();
      const page: { sessions: { sessionId: string; cwd: string; updatedAt?: string }[]; nextCursor?: string } = await rpc.request("session/list", { cursor });
      const session = page.sessions.find(row => row.sessionId === sessionId);
      if (session) {
        const cwd = taskDirectory(roots, session.cwd);
        if (limit === 0) return { cwd, items: [] };
        if (!capabilities.loadSession) throw new Error("代理不支持 session/load");
        history = acpTranscript(sessionId, atMs(session.updatedAt));
        await rpc.request("session/load", { sessionId, cwd, mcpServers: [] });
        return { cwd, items: history.items };
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("代理返回重复分页游标");
      if (cursor) seen.add(cursor);
    } while (cursor);
    throw new Error("找不到原生会话 " + sessionId);
  }

  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(new Error(signal.reason?.name === "TimeoutError" ? "读取会话超时" : "查询已取消"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    try {
      const { cwd, items } = await Promise.race([read(), aborted.promise]);
      const newer = since === undefined ? items : items.filter(item => item.at > since);
      return { ...result, cwd, items: limit === undefined || limit === 0 ? newer : newer.slice(-limit) };
    } finally {
      signal.removeEventListener("abort", abort);
      await rpc?.close();
    }
  } catch (err) {
    return { ...result, items: [], error: err instanceof Error ? err.message : String(err) };
  }
}
