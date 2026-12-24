import type { SessionsRead, SessionsReadResult } from "@alter/node-protocol";
import { loadConfig } from "./config.ts";
import type { Detected } from "./executor-plugin.ts";
import { executors } from "./executors.ts";
import { sessionQuery } from "./session-query.ts";

export async function readSession(dir: string, harnesses: Detected[], request: SessionsRead, signal: AbortSignal, registry = executors): Promise<SessionsReadResult> {
  const { harness, requestId, sessionId, limit, since } = request;
  const result = { type: "sessions.read.result", requestId, harness } as const;
  try {
    const { cwd, inRoots, items } = await sessionQuery(dir, registry, harnesses, harness, signal, "代理不可用或不支持读取会话", "读取会话超时", async (plugin, context) => {
      if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256 || /[\x00-\x1f]/.test(sessionId)) throw new Error("无效的会话 ID");
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error("limit 需要非负整数");
      if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new Error("since 需要非负整数");
      return plugin.read({ ...context, roots: loadConfig(dir).roots, sessionId, metadataOnly: limit === 0 });
    });
    const newer = since === undefined ? items : items.filter(item => item.at > since);
    return { ...result, cwd, inRoots, items: limit === undefined || limit === 0 ? newer : newer.slice(-limit) };
  } catch (err) {
    return { ...result, items: [], error: err instanceof Error ? err.message : String(err) };
  }
}
