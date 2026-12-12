export type StopFn = () => void | Promise<void>;

/**
 * Tracks started subsystems and stops them in reverse startup (LIFO) order.
 * Named slots allow hot-reloading a single subsystem (e.g. schedule bindings)
 * without losing its shutdown hook.
 */
export function createLifecycle() {
  const ordered: StopFn[] = [];
  const named = new Map<string, StopFn>();

  return {
    add(stop: StopFn) {
      ordered.push(stop);
    },
    set(key: string, stop?: StopFn) {
      if (stop) named.set(key, stop);
      else named.delete(key);
    },
    async stopNamed(key: string) {
      const fn = named.get(key);
      named.delete(key);
      if (fn) await fn();
    },
    async shutdown(finalize?: () => Promise<void>) {
      const errors: unknown[] = [];
      for (const fn of [...named.values()].reverse()) {
        try { await fn(); } catch (error) { errors.push(error); }
      }
      named.clear();
      const settled = await Promise.allSettled([...ordered].reverse().map(async fn => fn()));
      ordered.length = 0;
      for (const result of settled) {
        if (result.status === "rejected") errors.push(result.reason);
      }
      if (finalize) await finalize();
      if (errors.length) throw new AggregateError(errors, "Plugin shutdown failed");
    },
  };
}
