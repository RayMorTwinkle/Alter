import { harnessState, type HarnessId } from "@alter/node-protocol";
import { executorEnv, type Detected, type ExecutorPlugin, type ExecutorRegistry, type SessionContext } from "./executor-plugin.ts";

export function sessionQuery<T>(dir: string, registry: ExecutorRegistry, harnesses: Detected[], id: HarnessId, signal: AbortSignal,
  unsupported: string, timeout: string, query: (sessions: NonNullable<ExecutorPlugin["sessions"]>, context: SessionContext) => Promise<T>) {
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(new Error(signal.reason?.name === "TimeoutError" ? timeout : "查询已取消"));
  const cleanup: (() => Promise<void>)[] = [];
  signal.addEventListener("abort", abort, { once: true });
  async function run() {
    signal.throwIfAborted();
    const agent = harnesses.find(h => h.id === id && harnessState(h) !== "missing" && h.sessions);
    const plugin = registry.get(id);
    if (!agent?.executable || !plugin?.sessions) throw new Error(unsupported);
    return query(plugin.sessions, {
      dir, executable: agent.executable, env: executorEnv(plugin, agent.nodeBin), signal,
      onClose(close) { signal.throwIfAborted(); cleanup.push(close); },
    });
  }
  return Promise.race([run(), aborted.promise]).finally(async () => {
    signal.removeEventListener("abort", abort);
    // Cleanup must preserve the query's result or original error.
    await Promise.allSettled(cleanup.map(async close => close()));
  });
}
