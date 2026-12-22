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
const sdk = JSON.parse(process.argv[1]);
registerHooks({
  resolve(name, context, next) {
    if (Object.hasOwn(sdk, name)) return { url: sdk[name], shortCircuit: true };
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
  const work = start();
  if (!(method === "sync" && params.op === "subscribe")) {
    call.running.add(work);
    work.then(() => call.running.delete(work), () => call.running.delete(work));
  }
  return work;
}
const { createContext, dispatchMessage, validateHandlers, sendRoute } = await import(sdk["@alter/plugin-sdk"]);
function cancel(call) {
  call.cancelled = true;
  call.controller.abort();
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
const snapshots = new Map();
lines.once("close", close);
lines.on("line", async line => {
  const msg = JSON.parse(line);
  if (closing) return;
  if (msg.method === "close") return close();
  if (msg.method === "snapshot") {
    if (!snapshots.has(msg.callId)) snapshots.set(msg.callId,[]);
    snapshots.get(msg.callId).push(Buffer.from(msg.data,"base64"));
    return;
  }
  if (msg.method === "invoke") {
    if (snapshots.has(msg.callId)) {
      msg.params.args = JSON.parse(Buffer.concat(snapshots.get(msg.callId)).toString("utf8"));
      snapshots.delete(msg.callId);
    }
    const call = { callId: msg.callId, seq: 0, waiters: new Map(), running: new Set(), controller: new AbortController(), cancelled: false };
    calls.set(msg.callId, call);
    await current.run(call, async () => {
      const ctx = createContext(msg.scope, call.controller.signal, (...args) => current.run(call, () => rpc(...args)));
      try {
        loading ??= import(pathToFileURL(process.cwd() + "/" + process.argv[3])).then(async ({ default: create }) => {
          const plugin = create();
          validateHandlers(plugin,msg.expected ?? {});
          try { await plugin.init?.(ctx); } catch (error) { await plugin.close?.(); throw error; }
          return plugin;
        });
        const plugin = await loading;
        if (closing || call.cancelled) throw new Error();
        const { kind, name, args } = msg.params;
        const message = ["watchSource","ownMessages","fileDelivery"].includes(kind);
        if (!message && !["init","check","describe"].includes(kind) && !Object.hasOwn(plugin[kind], name)) throw new Error();
        let result = kind === "init" ? null : message ? await dispatchMessage(plugin,kind,name,args,ctx) : kind === "check" ? await plugin.check?.(ctx,args !== false) ?? { state: "ok" }
          : kind === "describe" ? await plugin.describe?.(args, ctx) : kind === "sources" ? await plugin.sources[name](ctx) : await plugin[kind][name](args, ctx);
        if (kind === "web" || kind === "nodeRoutes") result = await sendRoute(result, rpc, ctx.signal);
        await Promise.allSettled(call.running);
        call.keep = kind === "init";
        write({ callId: msg.callId, result: result ?? null });
      } catch (error) {
        await Promise.allSettled(call.running);
        write({ callId: msg.callId, error: { code: error?.code, retryable: error?.retryable, message: String(error?.message ?? "Plugin invocation failed").slice(0, 1024) } });
      } finally {
        if (call.keep) return;
        for (const waiter of call.waiters.values()) waiter.clear();
        calls.delete(msg.callId);
        call.controller.abort();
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
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message), msg.error));
      else waiter.resolve(msg.result);
    }
  }
});
