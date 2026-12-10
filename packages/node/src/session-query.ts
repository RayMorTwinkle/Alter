import { harnessState, type HarnessId } from "@alter/node-protocol";
import type { Detected, ExecutorPlugin, ExecutorRegistry, SessionContext } from "./executor-plugin.ts";

export function sessionQuery<T>(dir: string, registry: ExecutorRegistry, harnesses: Detected[], id: HarnessId, signal: AbortSignal,
  unsupported: string, timeout: string, query: (sessions: NonNullable<ExecutorPlugin["sessions"]>, context: SessionContext) => Promise<T>) {
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(new Error(signal.reason?.name === "TimeoutError" ? timeout : "查询已取消"));
  const cleanup: (() => Promise<void>)[] = [];
  signal.addEventListener("abort", abort, { once: true });
  async function run() {
    signal.throwIfAborted();
    const agent = harnesses.find(h => h.id === id && harnessState(h) !== "missing" && h.sessions);
    const sessions = registry.get(id)?.sessions;
    if (!agent?.executable || !sessions) throw new Error(unsupported);
    return query(sessions, {
      dir, executable: agent.executable, signal,
      onClose(close) { signal.throwIfAborted(); cleanup.push(close); },
    });
  }
  return Promise.race([run(), aborted.promise]).finally(async () => {
    signal.removeEventListener("abort", abort);
    // Cleanup must preserve the query's result or original error.
    await Promise.allSettled(cleanup.map(async close => close()));
  });
}
