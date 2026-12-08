import { homedir } from "node:os";
import path from "node:path";
import { harnessState, type SessionsRead, type SessionsReadResult } from "@alter/node-protocol";
import { acpArgs, initializeAcp, permissionEnv } from "./adapters/acp.ts";
import { opencodeExport } from "./adapters/opencode-history.ts";
import { sessionDirectory } from "./adapters/pi.ts";
import { stdioRpc } from "./adapters/rpc.ts";
import { loadConfig, sessionLocation, sessionQueryDirectory } from "./config.ts";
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

function exportedTranscript(sessionId: string, cwd: string, messages: Record<string, unknown>[], updatedAt: unknown) {
  // Use the same message IDs and grouping as ACP replay so existing since cursors still work.
  const history = acpTranscript(sessionId, atMs(updatedAt));
  const update = (u: Record<string, unknown>) => history.update({ sessionId, update: u });
  for (const message of messages) {
    const messageId = message.id;
    if (message.type === "user") {
      update({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: message.text } });
      for (const file of Array.isArray(message.files) ? message.files.map(object) : []) {
        const uri = object(file.source).uri;
        const image = typeof uri === "string" ? uri.startsWith("data:image/")
          : typeof file.mime === "string" && file.mime.startsWith("image/") && typeof file.data === "string";
        const content = typeof uri === "string" && uri.startsWith("file://")
          ? { type: "resource_link", uri, name: file.name ?? "file" } : image ? { type: "image" } : undefined;
        if (content) update({ sessionUpdate: "user_message_chunk", messageId, content });
      }
    }
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue;
    let reasoning = 0;
    for (const part of message.content.map(object)) {
      const content = { type: "text", text: part.text };
      if (part.type === "text") update({ sessionUpdate: "agent_message_chunk", messageId, content });
      if (part.type === "reasoning") {
        update({ sessionUpdate: "agent_thought_chunk", messageId: messageId + ":reasoning:" + reasoning++, content });
      }
      if (part.type !== "tool" || typeof part.name !== "string") continue;
      const state = object(part.state);
      const toolCallId = part.id, input = object(state.input);
      const shell = /^(shell|bash)$/i.test(part.name);
      const rawInput = shell && !input.cwd && !input.workdir ? { ...input, cwd } : input;
      update({ sessionUpdate: "tool_call", toolCallId, name: part.name, rawInput });
      if (state.status === "completed" || state.status === "error") {
        const content = Array.isArray(state.content) ? state.content.map(object).flatMap(block => {
          if (block.type === "text") return [{ content: block }];
          if (typeof block.uri === "string" && block.uri.startsWith("data:image/")) return [{ content: { type: "image" } }];
          return [];
        }) : [];
        if (state.status === "error") content.push({ content: { type: "text", text: object(state.error).message } });
        update({ sessionUpdate: "tool_call_update", toolCallId, status: state.status === "error" ? "failed" : "completed",
          content, rawOutput: { metadata: state.metadata } });
      }
    }
  }
  return history.items;
}

export async function readSession(dir: string, harnesses: Detected[], request: SessionsRead, signal: AbortSignal): Promise<SessionsReadResult> {
  const { harness, requestId, sessionId, limit, since } = request;
  const result = { type: "sessions.read.result", requestId, harness } as const;
  let rpc: ReturnType<typeof stdioRpc> | undefined;
  async function read() {
    signal.throwIfAborted();
    const agent = harnesses.find(h => h.id === harness && harnessState(h) !== "missing" && h.sessions);
    if (!agent?.executable) throw new Error("代理不可用或不支持读取会话");
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256 || /[\x00-\x1f]/.test(sessionId)) throw new Error("无效的会话 ID");
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error("limit 需要非负整数");
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new Error("since 需要非负整数");
    const { roots } = loadConfig(dir);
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

    const startDir = sessionQueryDirectory(roots);
    const exported = await opencodeExport(agent.executable, startDir, sessionId, signal);
    signal.throwIfAborted();
    if (exported) return {
      ...sessionLocation(roots, exported.cwd),
      items: limit === 0 ? [] : exportedTranscript(sessionId, exported.cwd, exported.messages, exported.updatedAt),
    };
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
        const location = sessionLocation(roots, session.cwd);
        if (limit === 0) return { ...location, items: [] };
        if (!capabilities.loadSession) throw new Error("代理不支持 session/load");
        history = acpTranscript(sessionId, atMs(session.updatedAt));
        await rpc.request("session/load", { sessionId, cwd: location.cwd, mcpServers: [] });
        return { ...location, items: history.items };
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
      const { cwd, inRoots, items } = await Promise.race([read(), aborted.promise]);
      const newer = since === undefined ? items : items.filter(item => item.at > since);
      return { ...result, cwd, inRoots, items: limit === undefined || limit === 0 ? newer : newer.slice(-limit) };
    } finally {
      signal.removeEventListener("abort", abort);
      await rpc?.close();
    }
  } catch (err) {
    return { ...result, items: [], error: err instanceof Error ? err.message : String(err) };
  }
}
