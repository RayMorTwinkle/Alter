import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { codex as adapter, codexEnvironment } from "../adapters/codex.ts";
import { stdioRpc } from "../adapters/rpc.ts";
import { sessionQueryDirectory } from "../config.ts";
import { apiVersion, modelSetting, pathSetting, type ExecutorPlugin, type ReadContext } from "../executor-plugin.ts";
import { cliProbe, isFile, ready, setup } from "../executor-probe.ts";
import { atMs, contentText, findTranscript, object, Transcript, transcriptLocation } from "../session-transcript.ts";

async function codexModel(file: string, signal: AbortSignal) {
  if (!await isFile(file)) return;
  // Only inspect top-level model, which precedes the first TOML table.
  const input = createReadStream(file, { encoding: "utf8", end: 64 * 1024 - 1, signal });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (/^\s*\[/.test(line)) break;
      if (!/^\s*model\s*=/.test(line)) continue;
      const value = /^\s*model\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
      if (!value) throw new Error("无效的 Codex model 配置");
      const model: string = value[2] ?? JSON.parse('"' + value[1] + '"');
      return model.trim() || undefined;
    }
  } finally { input.destroy(); }
}

function codexItem(log: Transcript, row: Record<string, unknown>) {
  if (row.type !== "response_item") return;
  const part = object(row.payload);
  const at = atMs(row.timestamp);
  switch (part.type) {
    case "message": {
      const content = contentText(part.content);
      if (part.role === "user" && /^(?:<environment_context>|# AGENTS\.md instructions)/.test(content)) return;
      log.message(part, at);
      break;
    }
    case "agent_message":
      log.text("assistant", contentText(part.content ?? part.message), at);
      break;
    case "reasoning":
      log.text("thinking", contentText(part.summary) || contentText(part.content), at);
      break;
    case "function_call":
    case "custom_tool_call":
    case "local_shell_call":
    case "tool_search_call":
    case "image_generation_call":
    case "web_search_call":
      log.call(part.call_id ?? part.id, part.name ?? part.type, part.arguments ?? part.input ?? part.action, at);
      break;
    case "function_call_output":
    case "tool_search_output":
    case "custom_tool_call_output": {
      const output = object(part.output);
      log.result(part.call_id, undefined, output.content ?? part.output, output.success === false || part.is_error === true, at);
      break;
    }
  }
}

function read(context: ReadContext) {
  const { roots, sessionId, metadataOnly } = context;
  const config = process.env.CODEX_HOME || path.join(homedir(), ".codex");
  const stores = [path.join(config, "sessions"), path.join(config, "archived_sessions")];
  return findTranscript(context, stores, 3, name => name.startsWith("rollout-") && name.endsWith("-" + sessionId + ".jsonl"), async rows => {
    for await (const row of rows) {
      if (row.type !== "session_meta") continue;
      const meta = object(row.payload);
      if (meta.id !== sessionId) break;
      const log = new Transcript();
      let reportedCwd = meta.cwd;
      let location = transcriptLocation(roots, reportedCwd);
      for await (const message of rows) {
        if (message.type === "turn_context") {
          const cwd = object(message.payload).cwd;
          if (typeof cwd === "string" && cwd !== reportedCwd) {
            location = transcriptLocation(roots, cwd);
            reportedCwd = cwd;
          }
        }
        if (!metadataOnly) codexItem(log, message);
      }
      return { ...location, items: log.items };
    }
  });
}

type Thread = { id: string; cwd: string; name?: string; preview?: string; updatedAt: number };

export const codex: ExecutorPlugin = {
  reviewable(tool, args) {
    if (tool !== "exec_command" || !args || typeof args !== "object") return false;
    const { command, kind, networkApprovalContext, additionalPermissions } = args as Record<string, unknown>;
    return typeof command === "string" && !!command.trim() && (kind == null || kind === "command") &&
      networkApprovalContext == null && additionalPermissions == null;
  },
  apiVersion, id: "codex", priority: 30, name: "Codex", version: "1.0.0", command: "codex", settings: [modelSetting, pathSetting],
  detect: cliProbe("codex", async ({ env, home, signal }) => {
    const config = env.CODEX_HOME || path.join(home, ".codex");
    const hasAuth = env.OPENAI_API_KEY?.trim() || await isFile(path.join(config, "auth.json"));
    const model = await codexModel(path.join(config, "config.toml"), signal);
    return { ...(hasAuth ? ready : setup("未登录 Codex")), ...(model && { models: [model] }) };
  }),
  start: adapter.start,
  sessions: {
    async list(context) {
      const { roots, cwd, executable, signal, onClose, add, results, limit } = context;
      const rpc = stdioRpc(executable, ["app-server", "--listen", "stdio://"], sessionQueryDirectory(roots), false, undefined, codexEnvironment(executable));
      onClose(() => rpc.close());
      await rpc.request("initialize", { clientInfo: { name: "alter-node", version: "1" }, capabilities: { experimentalApi: true } });
      rpc.notify("initialized");
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        signal.throwIfAborted();
        const page: { data: Thread[]; nextCursor?: string } = await rpc.request("thread/list", { cwd, cursor, sortKey: "updated_at", limit: 100, modelProviders: [] });
        for (const t of page.data) await add({ sessionId: t.id, cwd: t.cwd, title: t.name || t.preview, updatedAt: t.updatedAt * 1000 });
        if (context.size >= limit) break; // thread/list is ordered by updated_at descending.
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error("代理返回重复分页游标");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return results();
    },
    read,
  },
};
