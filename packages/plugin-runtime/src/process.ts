import { interrupted } from "./runner.ts";
import { once } from "node:events";
import type { Scope } from "@alter/plugin-sdk";
import { HostError } from "@alter/core";
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { containsCredential, withholdCredentials } from "./credentials.ts";
import { pluginEnvironment } from "./environment.ts";
import { check, record, type Effect, type Manifest } from "./manifest.ts";

const worker = readFileSync(new URL("./worker.mjs", import.meta.url), "utf8");
let sdk: string | undefined;
export type Invoke = { kind: "channel" | "watchSource" | "ownMessages" | "fileDelivery" | "listTools" | "callTool" | "taskEnd" | "check" | "describe" | "tasks" | "init" | "sources" | "tools" | "nodeRoutes" | "nodeSources" | "validators" | "web"; name: string; args: unknown; nodeId?: string;
  /** What the host settled and approved for a `callTool`. */
  offered?: { effect: Effect; timeoutMs?: number; node: string | null; revision?: string } };
export type HostCall = (method: string, params: unknown, cancel?: AbortSignal, emit?: (value: unknown) => void | Promise<void>) => Promise<unknown>;
const limit = 4 * 1024 * 1024;
function frame(msg: Record<string, unknown>) {
  const line = JSON.stringify({ jsonrpc: "2.0", ...msg });
  check(Buffer.byteLength(line) <= limit, "RPC frame exceeds 4 MiB");
  return line + "\n";
}

type Pending = {
  publicError?: HostError;
  method: string; active: Map<number, AbortController>; host: HostCall; requests: number; methods: number; cancelled: boolean;
  finish(error?: Error, result?: unknown): void;
  timer: NodeJS.Timeout;
};
export class WorkerReset extends Error {
  readonly timeout: boolean;
  constructor(reason: string, timeout = false) { super(reason); this.timeout = timeout; }
}

export function createWorkerHost(directory: string, resources: Manifest["resources"], secrets: string[], secretNames: string[] = [], entry = "./index.mjs", report?: (method: string, error: Error) => void) {
  sdk ??= JSON.stringify(Object.fromEntries(["@alter/plugin-sdk","@alter/plugin-sdk/calendar-time","@alter/plugin-sdk/poller"]
    .map(name => [name,"data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(
      readFileSync(new URL(import.meta.resolve(name)), "utf8"))).toString("base64")])));
  const child = spawn(process.execPath, ["--max-old-space-size=" + resources.memoryMB,
    "--input-type=module", "-e", worker, "--", sdk, String(resources.memoryMB), entry], {
    cwd: realpathSync(directory), env: pluginEnvironment(secretNames, secrets), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const calls = new Map<string, Pending>();
  let seq = 0, available = true, memoryExceeded = false;
  let grace: NodeJS.Timeout | undefined;
  const exited = new Promise<void>(resolve => child.once("close", () => {
    shutdown(new Error(memoryExceeded ? "Plugin memory limit exceeded" : "Plugin process exited"));
    clearTimeout(grace);
    resolve();
  }));
  function finish(id: string, error?: Error, result?: unknown) {
    const call = calls.get(id);
    if (!call) return;
    calls.delete(id);
    for (const controller of call.active.values()) controller.abort();
    clearTimeout(call.timer);
    call.finish(error, result);
  }
  function shutdown(error: Error) {
    available = false;
    for (const id of calls.keys()) finish(id, error);
  }
  function kill(error: Error) {
    shutdown(error);
    child.kill("SIGKILL");
  }
  function close() {
    if (available) {
      shutdown(new WorkerReset("Plugin invocation stopped"));
      child.stdin.write(frame({ method: "close" }));
      grace = setTimeout(() => child.kill("SIGKILL"), 500);
    }
    return exited;
  }
  async function receive(line: string) {
    const m: unknown = JSON.parse(line);
    check(record(m) && m.jsonrpc === "2.0" && typeof m.callId === "string", "Invalid RPC frame");
    const call = calls.get(m.callId);
    check(call, "Unknown invocation");
    if (!("method" in m)) {
      if (record(m.error)) report?.(call.method, new Error(String(m.error.message)));
      if (record(m.error) && typeof m.error.code === "string" &&
          ["revoked", "quota", "timeout", "upstream", "unavailable", "invalid"].includes(m.error.code)) {
        // Never trust arbitrary exception text from a worker. Only echo a host-issued diagnostic.
        const issued = call.publicError;
        finish(m.callId, issued && issued.code === m.error.code && issued.message === m.error.message
          ? issued : new HostError("Plugin invocation failed", m.error.code as HostError["code"], m.error.retryable === true));
      } else if (m.error || !Object.hasOwn(m, "result")) finish(m.callId, new Error("Plugin invocation failed"));
      else {
        try { withholdCredentials(m.result, secrets); }
        catch { finish(m.callId, new Error("Credential withheld")); return; }
        if (call.method === "init.init") {
          clearTimeout(call.timer);
          call.finish(undefined, m.result);
        } else finish(m.callId, undefined, m.result);
      }
      return;
    }
    if (m.method === "host.cancel" && typeof m.id === "number") {
      call.active.get(m.id)?.abort();
      return;
    }
    check(typeof m.method === "string" && m.id === ++call.requests && (m.method === "route.write" || call.method === "init.init" || ++call.methods <= 512) && call.active.size < 8, "Invalid RPC request");
    const controller = new AbortController();
    call.active.set(call.requests, controller);
    let response: string;
    try {
      check(!call.cancelled, "Invocation stopped");
      if (m.method !== "secrets.get") withholdCredentials(m.params, secrets);
      let text = "";
      const result = (await call.host(m.method, m.params, controller.signal, event => {
        if (call.cancelled || !available || controller.signal.aborted) return;
        if (typeof event === "string" && secrets.length) {
          text += event;
          withholdCredentials(text, secrets);
          text = text.slice(-Math.max(...secrets.map(s => s.length)));
        } else withholdCredentials(event, secrets);
        if (!child.stdin.write(frame({ callId: m.callId, id: m.id, event })) && (["attachments.read", "speech.tts", "nodes.call", "nodes.artifact"].includes(String(m.method)) ||
            m.method === "records.invoke" && record(m.params) && m.params.method === "speech.tts"))
          return once(child.stdin, "drain", { signal: controller.signal }).then(() => {});
      })) ?? null;
      if (m.method === "secrets.get") {
        check(record(m.params) && typeof m.params.name === "string" && secretNames.includes(m.params.name)
          && (result === null || typeof result === "string"), "Undeclared secret");
      } else withholdCredentials(result, secrets);
      response = frame({ callId: m.callId, id: m.id, result });
    } catch (error) {
      const fault = error instanceof HostError ? error : new HostError("Host request refused", "invalid");
      // Node diagnostics are fixed by the host. They tell the user whether a write may have happened.
      if (error instanceof HostError && (error.code === "invalid" || m.method.startsWith("nodes.")) && !containsCredential(error.message,secrets))
        call.publicError = error;
      response = frame({ callId: m.callId, id: m.id, error: { code: fault.code, message: fault.message, retryable: fault.retryable } });
    } finally { call.active.delete(m.id as number); }
    if (available && calls.has(m.callId)) child.stdin.write(response);
  }
  let bytes = 0, chunks: Buffer[] = [];
  child.stdout.on("data", (data: Buffer) => {
    let pos = 0;
    while (available && pos < data.length) {
      const nl = data.indexOf(10, pos);
      const chunk = data.subarray(pos, nl < 0 ? data.length : nl);
      bytes += chunk.length;
      if (bytes > limit) { kill(new Error("RPC frame exceeds 4 MiB")); return; }
      chunks.push(chunk);
      if (nl < 0) break;
      void receive(Buffer.concat(chunks, bytes).toString("utf8")).catch(() => kill(new Error("Plugin protocol or execution failed")));
      chunks = []; bytes = 0; pos = nl + 1;
    }
  });
  child.stderr.on("data", (data: Buffer) => {
    if (data.includes("ALTER_PLUGIN_RSS_LIMIT") || data.includes("heap out of memory")) memoryExceeded = true;
  });
  // A spawned CLI can inherit these descriptors and outlive the worker.
  // Release our pipes after exit so shutdown never waits for that CLI to exit.
  child.once("exit", () => setImmediate(() => {
    child.stdout.destroy();
    child.stderr.destroy();
  }));
  child.on("error", () => kill(new Error("Unable to start plugin process")));
  child.stdin.on("error", () => child.kill("SIGKILL"));
  function invoke(call: Invoke, host: HostCall, signal: AbortSignal, scope: Scope = { pluginId: "test", nodeId: null }, expected?: Record<string, string[]>,
    { write = false, timeoutMs = resources.timeoutMs } = {}) {
    signal.throwIfAborted();
    check(available, "Worker closed");
    withholdCredentials(call, secrets);
    const callId = String(++seq);
    // A full channel snapshot can aggregate many notices. Keep the RPC frame budget
    // and deliver a single handler invocation only after the final part arrives.
    const payload = call.kind === "channel" ? Buffer.from(JSON.stringify(call.args)) : undefined;
    const parts = payload && payload.length > limit / 2 ? payload : undefined;
    const first = frame({ callId, method: "invoke", params: parts ? {...call,args:null} : call, scope, expected });
    return new Promise<unknown>((resolve, reject) => {
      // A cancelled plugin can still execute native/user code. Revoke its RPCs
      // immediately and retain its original deadline until it actually returns.
      const abort = () => {
        const pending = calls.get(callId)!;
        pending.cancelled = true;
        child.stdin.write(frame({ callId, method: "cancel" }));
        reject(interrupted(write,signal.reason?.name === "TimeoutError"));
      };
      const timer = setTimeout(() => {
        finish(callId, interrupted(write,true));
        kill(new WorkerReset("Plugin worker reset after invocation timeout",true));
      }, timeoutMs);
      calls.set(callId, { method: call.kind + "." + call.name, active: new Map(), host, requests: 0, methods: 0, timer, cancelled: false, finish(error, result) {
        signal.removeEventListener("abort", abort);
        if (write && error instanceof WorkerReset) reject(interrupted(true,error.timeout));
        else if (error) reject(error); else resolve(result);
      } });
      signal.addEventListener("abort", abort, { once: true });
      if (parts) for (let at=0; at<parts.length; at+=524288) {
        child.stdin.write(frame({callId,method:"snapshot",data:parts.subarray(at,at+524288).toString("base64")}));
      }
      child.stdin.write(first);
    });
  }
  return { invoke, close, exited, get available() { return available; } };
}

export function run(directory: string, resources: Manifest["resources"], call: Invoke, host: HostCall,
  signal: AbortSignal, secrets: string[], secretNames: string[] = []): Promise<unknown> {
  signal.throwIfAborted();
  withholdCredentials(call, secrets);
  const worker = createWorkerHost(directory, resources, secrets, secretNames);
  try { return worker.invoke(call, host, signal).finally(() => { void worker.close(); }); }
  catch (error) { void worker.close(); throw error; }
}
