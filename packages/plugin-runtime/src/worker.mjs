import { AsyncLocalStorage } from "node:async_hooks";
import { createInterface } from "node:readline";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

// Sample process-wide RSS even when the plugin blocks its own event loop.
const monitor = new Worker(`
  const { workerData } = require("node:worker_threads");
  const { writeSync } = require("node:fs");
  setInterval(() => {
    if (process.memoryUsage.rss() > workerData) {
      writeSync(2, "ALTER_PLUGIN_RSS_LIMIT\\n");
      process.kill(process.pid, "SIGKILL");
    }
  }, 100);
`, { eval: true, execArgv: [], workerData: Number(process.argv[2]) * 1024 * 1024 });
monitor.unref();
const sdk = process.argv[1];
registerHooks({
  resolve(name, context, next) {
    if (name === "@alter/plugin-sdk") return { url: sdk, shortCircuit: true };
    return next(name, context);
  }
});
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const current = new AsyncLocalStorage();
const calls = new Map();
let loading, closing = false;
function write(value) {
  const line = JSON.stringify({ jsonrpc: "2.0", ...value });
  if (Buffer.byteLength(line) > 4194304) throw new Error("Frame too large");
  process.stdout.write(line + "\n");
}
function rpc(method, params, signal, onEvent) {
  const call = current.getStore();
  if (!call || call.cancelled || !calls.has(call.callId)) return Promise.reject(new Error("Invocation stopped"));
  function start() {
    return new Promise((resolve, reject) => {
      if (call.cancelled || signal?.aborted) return reject(new Error("cancelled"));
      const id = ++call.seq;
      const abort = () => {
        if (calls.has(call.callId)) write({ callId: call.callId, id, method: "host.cancel" });
      };
      call.waiters.set(id, { resolve, reject, abort, signal, onEvent, clear: () => signal?.removeEventListener("abort", abort) });
      signal?.addEventListener("abort", abort, { once: true });
      write({ callId: call.callId, id, method, params });
    });
  }
  // A subscription must not block writes from its own invocation.
  if (method === "sync" && params.op === "subscribe") return start();
  const work = call.queue.then(start);
  call.queue = work.catch(() => {});
  return work;
}
const ctx = {
  model: (input, signal, chunk) => rpc("model", chunk ? { ...input, stream: true } : input, signal, chunk),
  sync: (input, signal, snapshot) => rpc("sync", input, signal, snapshot),
  notifications: { publish: item => rpc("notifications.publish", item), end: id => rpc("notifications.end", { id }) },
  secrets: { get: async name => (await rpc("secrets.get", { name })) ?? undefined, list: () => rpc("secrets.list", {}) },
  http: { request: request => rpc("http.request", request) },
  kv: {
    get: key => rpc("kv.get", { key }), set: (key, value) => rpc("kv.set", { key, value }),
    delete: key => rpc("kv.delete", { key }), list: () => rpc("kv.list", {})
  },
  borrow: (tool, args) => rpc("borrow", { tool, args }), log: message => rpc("log", { message }),
};
function cancel(call) {
  call.cancelled = true;
  for (const waiter of call.waiters.values()) waiter.reject(new Error("Invocation stopped"));
}
async function close() {
  if (closing) return;
  closing = true;
  for (const call of calls.values()) cancel(call);
  // EOF also stops long-lived plugins if the parent disappears.
  setTimeout(() => process.exit(1), 500).unref();
  try { await (await loading)?.close?.(); }
  finally { process.exit(0); }
}
lines.once("close", close);
lines.on("line", async line => {
  const msg = JSON.parse(line);
  if (closing) return;
  if (msg.method === "close") return close();
  if (msg.method === "invoke") {
    const call = { callId: msg.callId, seq: 0, waiters: new Map(), queue: Promise.resolve(), cancelled: false };
    calls.set(msg.callId, call);
    await current.run(call, async () => {
      try {
        loading ??= import(pathToFileURL(process.cwd() + "/" + process.argv[3])).then(async ({ default: create }) => {
          const plugin = create();
          await plugin.init?.(ctx);
          return plugin;
        }).catch(() => process.exit(1));
        const plugin = await loading;
        if (closing || call.cancelled) throw new Error();
        const { kind, name, args } = msg.params;
        if (!Object.hasOwn(plugin[kind], name)) throw new Error();
        const result = kind === "tools" ? await plugin.tools[name](args, ctx) : await plugin.sources[name](ctx);
        await call.queue;
        write({ callId: msg.callId, result: result ?? null });
      } catch {
        await call.queue;
        write({ callId: msg.callId, error: { code: -32000, message: "Plugin invocation failed" } });
      } finally {
        for (const waiter of call.waiters.values()) waiter.clear();
        calls.delete(msg.callId);
      }
    });
  } else {
    const call = calls.get(msg.callId);
    if (!call) return;
    if (msg.method === "cancel") cancel(call);
    else {
      const waiter = call.waiters.get(msg.id);
      if (!waiter) return;
      if ("event" in msg) {
        if (waiter.signal?.aborted) return;
        try { current.run(call, () => waiter.onEvent(msg.event)); }
        catch (error) { waiter.abort(); waiter.reject(error); }
        return;
      }
      waiter.clear();
      call.waiters.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    }
  }
});
