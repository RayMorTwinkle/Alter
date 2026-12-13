export type StopFn = () => void | Promise<void>;

// Stop producers first, then drain the live stack, including resources
// registered while a previous cleanup was awaiting a rebind.
export function createLifecycle() {
  const stops = new Map<string | symbol, StopFn>();
  const producers: StopFn[] = [];
  return {
    beforeShutdown(stop: StopFn) { producers.push(stop); },
    add(stop: StopFn) { stops.set(Symbol(), stop); },
    set(key: string, stop?: StopFn) {
      if (stop) stops.set(key, stop);
      else stops.delete(key);
    },
    async stopNamed(key: string) {
      const fn = stops.get(key);
      stops.delete(key);
      await fn?.();
    },
    async shutdown(finalize?: StopFn) {
      const errors: unknown[] = [];
      async function run(stop: StopFn) {
        try { await stop(); } catch (error) { errors.push(error); }
      }
      while (producers.length || stops.size) {
        if (producers.length) await run(producers.pop()!);
        else {
          const key = [...stops.keys()].at(-1)!;
          const stop = stops.get(key)!;
          stops.delete(key);
          await run(stop);
        }
      }
      if (finalize) await run(finalize);
      if (errors.length) throw new AggregateError(errors, "Plugin shutdown failed");
    },
  };
}
