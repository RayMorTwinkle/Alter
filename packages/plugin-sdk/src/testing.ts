import type { Context } from "./index.ts";

/** Fail closed on unmocked calls so a test never contacts a live service. */
export function mockContext(overrides: Partial<Context> = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  function wrap(value: object, path: string): object {
    return new Proxy(value, { get(target, key) {
      const name = path + String(key);
      if (!Object.hasOwn(target, key)) throw new Error("Unmocked Context member " + name);
      const member = Reflect.get(target, key);
      if (typeof member === "function") return (...args: unknown[]) => {
        calls.push({ method: name, args });
        return member(...args);
      };
      return member && typeof member === "object" && !(member instanceof AbortSignal) ? wrap(member, name + ".") : member;
    } });
  }
  const ctx = wrap({ pluginId: "test", nodeId: null, signal: new AbortController().signal, ...overrides }, "") as Context;
  return { ctx, calls };
}
