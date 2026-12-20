import type { NativeSession, SessionsList, SessionsResult } from "@alter/node-protocol";
import { inside, loadConfig, sessionLocation } from "./config.ts";
import type { Detected } from "./executor-plugin.ts";
import { executors } from "./executors.ts";
import { sessionQuery } from "./session-query.ts";

export async function listSessions(dir: string, harnesses: Detected[], request: SessionsList, signal: AbortSignal, registry = executors): Promise<SessionsResult> {
  const { harness, requestId, limit = 20 } = request;
  const result = { type: "sessions.result", requestId, harness } as const;
  try {
    const sessions = await sessionQuery(dir, registry, harnesses, harness, signal, "代理不可用或不支持列出会话", "列出会话超时", async (plugin, context) => {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("limit 需要非负整数");
      const { roots } = loadConfig(dir);
      const cwd = request.cwd === undefined ? undefined : sessionLocation(roots, request.cwd).cwd;
      if (!limit) return [];
      const found = new Map<string, NativeSession>();
      return plugin.list({
        ...context, roots, cwd, limit,
        get size() { return found.size; },
        async add(row, prepare) {
          signal.throwIfAborted();
          if (!row?.cwd || !row.sessionId || found.has(row.sessionId)) return;
          let location: ReturnType<typeof sessionLocation>;
          try { location = sessionLocation(roots, row.cwd); } catch { return; }
          if (cwd && !(inside(cwd, location.cwd) && inside(location.cwd, cwd))) return;
          await prepare?.(row);
          found.set(row.sessionId, { ...row, ...location });
        },
        results: () => [...found.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, limit),
      });
    });
    return { ...result, sessions };
  } catch (err) {
    return { ...result, sessions: [], error: err instanceof Error ? err.message : String(err) };
  }
}
