import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Permission } from "@alter/node-protocol";
import { acpAdapter, initializeAcp, listAcpSessions } from "../adapters/acp.ts";
import { opencodeExport } from "../adapters/opencode-history.ts";
import { stdioRpc } from "../adapters/rpc.ts";
import { sessionLocation, sessionQueryDirectory } from "../config.ts";
import { apiVersion, modelSetting, pathSetting, type ExecutorPlugin, type ReadContext } from "../executor-plugin.ts";
import { cliProbe, isFile, ready, setup } from "../executor-probe.ts";
import { atMs, blockText, object, Transcript } from "../session-transcript.ts";

const args = ["acp"];
export function permissionEnv(permission: Permission, base = process.env): NodeJS.ProcessEnv {
  const ask = { restricted: { edit: "ask", bash: "ask", webfetch: "ask" }, auto: { edit: "allow", bash: "ask", webfetch: "ask" },
    full: { edit: "allow", bash: "allow", webfetch: "allow" } }[permission];
  return { ...base, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: ask }) };
}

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

async function read({ executable, roots, signal, onClose, sessionId, metadataOnly }: ReadContext) {
  const startDir = sessionQueryDirectory(roots);
  const exported = await opencodeExport(executable, startDir, sessionId, signal);
  signal.throwIfAborted();
  if (exported) return {
    ...sessionLocation(roots, exported.cwd),
    items: metadataOnly ? [] : exportedTranscript(sessionId, exported.cwd, exported.messages, exported.updatedAt),
  };
  let history: ReturnType<typeof acpTranscript> | undefined;
  const rpc = stdioRpc(executable, args, startDir, true, async (method, params, request) => {
    if (request && method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
    if (!request && method === "session/update") history?.update(params);
  }, permissionEnv("restricted"));
  onClose(() => rpc.close());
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
      if (metadataOnly) return { ...location, items: [] };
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

export const opencode: ExecutorPlugin = {
  apiVersion, id: "opencode", priority: 20, name: "OpenCode", version: "1.0.0", command: "opencode", settings: [modelSetting, pathSetting],
  detect: cliProbe("opencode", async ({ env, home, executable, exec, signal }) => {
    const dir = env.XDG_DATA_HOME || path.join(home, ".local", "share");
    const hasAuth = await isFile(path.join(dir, "opencode", "auth.json")) || !!env.OPENCODE_API_KEY?.trim();
    // Use the CLI's provider resolution, including config and environment, without reading auth.json.
    const { code, stdout } = await exec(executable, ["models"], { env, signal, cwd: home });
    if (code !== 0) return setup("opencode 模型列表探测失败");
    const models = [...new Set(stripVTControlCharacters(stdout).split(/\r?\n/).map(line => line.trim())
      .filter(line => /^[\w.-]+\/[\w.@:+/-]+$/.test(line)))];
    // OpenCode lists its built-in free catalogue even before a provider has been configured.
    const configured = models.length > 0 && (hasAuth || models.some(model => !model.startsWith("opencode/")));
    return { ...(configured ? ready : setup("opencode 未配置可用的模型供应商")), ...(models.length && { models }) };
  }),
  start: acpAdapter(args, permissionEnv),
  sessions: { list: context => listAcpSessions(args, context), read },
};
