import { HostError, permitsBorrow } from "@alter/core";
import { createContext, dispatchMessage, messageKinds, validateHandlers, sendRoute, type Plugin, type Scope } from "@alter/plugin-sdk";
import { readFileSync, readdirSync, realpathSync, existsSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { check, parseManifest, type Manifest } from "./manifest.ts";
import type { HostCall, Invoke } from "./process.ts";

export type Builtin = { manifest: Manifest; entry: string; skills?: string[] };
export function discover(root: string, failed?: (id: string, cause: unknown) => void): Builtin[] {
  const ids = new Set<string>();
  const found: Builtin[] = [];
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith("_")) continue;
    let id = dir.name;
    try {
      const base = realpathSync(join(root, dir.name)), file = join(base, "alter-plugin.json");
      if (!existsSync(file)) continue;
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (typeof raw?.id === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(raw.id)) id = raw.id;
      const manifest = parseManifest(raw, "builtin");
      check(!ids.has(manifest.id) && !manifest.id.startsWith("ext-"), "Duplicate or reserved plugin id " + manifest.id);
      ids.add(manifest.id);
      const entry = realpathSync(join(base, manifest.brain.entry));
      check(entry.startsWith(base + sep), "Entry escapes plugin");
      const skills = manifest.skills?.map(name => {
        const folder = realpathSync(join(base, "skills", name));
        check(folder.startsWith(base + sep), "Skill escapes plugin");
        return folder;
      });
      found.push({ manifest, entry, skills });
    } catch (cause) {
      if (!failed) throw cause;
      failed(id, cause);
      if (id !== dir.name) failed(dir.name, cause);
    }
  }
  return found;
}

export function declarations(m: Manifest) {
  return {
    channel: m.channel ? ["notifications","approvals"] : [],
    watchSource: m.watchSource ? ["authorize","poll"] : [],
    handlers: [...(m.ownMessages ? ["ownMessages"] : []), ...(m.fileDelivery ? ["fileDelivery"] : []),
      ...(m.dynamicTools ? ["listTools", "callTool"] : []), ...(m.taskEnd ? ["taskEnd"] : [])],
    tasks: m.tasks?.map(t => t.name) ?? [],
    tools: m.tools.map(t => t.name), sources: m.sources.map(s => s.name),
    nodeSources: m.node?.sources?.map(s => s.name) ?? [],
    nodeRoutes: m.node?.routes?.map(r => r.name) ?? [], web: m.web?.map(r => r.name) ?? [],
    validators: [...new Set(m.node?.tools?.flatMap(t => t.validator ? [t.validator] : []))],
  };
}

// The manifest bounds what a tool chosen at runtime may do.
export function toolOf({ kind, name, offered }: Invoke, m: Pick<Manifest, "tools" | "dynamicTools">) {
  if (kind === "tools") return m.tools.find(t => t.name === name);
  if (kind !== "callTool") return;
  check(offered && m.dynamicTools && permitsBorrow(m.dynamicTools.effect, offered.effect), "Tool exceeds the approved effect");
  return offered;
}

export function deadline(call: Invoke, m: Pick<Manifest, "tools" | "dynamicTools" | "resources">) {
  const { kind } = call;
  const fallback = toolOf(call, m)?.timeoutMs ?? m.resources.timeoutMs;
  return kind === "tasks" ? 900_000 : kind === "web" || kind === "nodeRoutes" ? 120_000 : fallback;
}

// Expiry cannot roll back an external side effect, even when the worker is killed.
export function interrupted(write: boolean, timeout: boolean) {
  const reason = timeout ? "Plugin timeout" : "Plugin invocation stopped";
  return new HostError(write ? reason + ". Delivery uncertain. 结果未确认，请先核实操作是否已完成，勿直接重试。" : reason,
    timeout ? "timeout" : "revoked", timeout && !write);
}

export function inProcess({ manifest, entry }: Builtin) {
  const lifetime = new AbortController();
  let loading: Promise<Plugin> | undefined;
  async function invoke(call: Invoke, host: HostCall, signal: AbortSignal, scope: Scope) {
    const stop = new AbortController();
    const timer = AbortSignal.timeout(deadline(call, manifest));
    const active = AbortSignal.any([signal, stop.signal, lifetime.signal, timer]);
    const write = call.kind === "fileDelivery" || (toolOf(call, manifest)?.effect ?? "read") !== "read";
    active.throwIfAborted();
    const ctx = createContext(scope, call.kind === "init" ? lifetime.signal : active, async (...args) => {
      try { return await host(...args); }
      catch (error) { throw error instanceof HostError ? error : new HostError("Host request refused", "invalid"); }
    });
    const execute = async () => {
      loading ??= import(pathToFileURL(entry).href).then(async module => {
        const plugin: Plugin = module.default();
        validateHandlers(plugin,declarations(manifest));
        try { await plugin.init?.(ctx); } catch (error) { await plugin.close?.(); throw error; }
        return plugin;
      });
      const plugin = await loading;
      active.throwIfAborted();
      if (call.kind === "init") return;
      if (messageKinds.includes(call.kind)) return dispatchMessage(plugin, call.kind, call.name, call.args, ctx);
      if (call.kind === "check") return plugin.check?.(ctx, call.args !== false) ?? { state: "ok" };
      if (call.kind === "describe") return plugin.describe?.(call.args as Parameters<NonNullable<Plugin["describe"]>>[0], ctx);
      const group = plugin[call.kind];
      check(group && Object.hasOwn(group, call.name), "Undeclared handler");
      const handler = Reflect.get(group as object, call.name);
      const result = call.kind === "sources" ? await handler(ctx) : await handler(call.args, ctx);
      return call.kind === "web" || call.kind === "nodeRoutes" ? sendRoute(result, host, active) : result;
    };
    try {
      return await Promise.race([execute(), new Promise<never>((_, reject) =>
        active.addEventListener("abort", () => {
          const timeout = active.reason?.name === "TimeoutError";
          reject(write || timeout ? interrupted(write,timeout) : active.reason);
        }, { once: true }))]);
    } finally { stop.abort(); }
  }
  return { invoke, async close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([loading?.then(plugin => plugin.close?.(), () => {}),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("Plugin close timeout")), 3000); })]);
    } finally { clearTimeout(timer); }
  } };
}
