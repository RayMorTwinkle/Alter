import {
  defaultServiceTimeoutMs, resultChunkBytes, resultTextMaxBytes, serviceTimeoutMaxMs, validNodePluginId, validNodePluginTool, validNodeService,
  type ArtifactRead, type NodePluginReport, type ToolCall, type ToolChunk, type ToolResult,
} from "@alter/node-protocol";
import { ArtifactError, openArtifact } from "./artifacts.ts";

type Output = { content: string; isError?: boolean; attachmentIds?: string[] };
export interface NodePlugin {
  readonly id: string;
  readonly name: string;
  /** Files placed here can be read by the plugin's Brain half, by their path relative to this directory. */
  readonly outputDirectory?: string;
  /** Offers `tools` to the model, or a `service` to this plugin's Brain half. */
  report(): Pick<NodePluginReport, "enabled" | "state" | "detail" | "tools" | "service">;
  // Install listeners synchronously. Report "connecting" until background setup finishes.
  start(report: () => void, signal: AbortSignal): void;
  execute(call: ToolCall, signal: AbortSignal): Promise<Output>;
  stop(): void;
}

type Send = (message: ToolResult | ToolChunk | { type: "plugins.state"; plugins: NodePluginReport[] }) => Promise<void>;
type Call = { controller: AbortController; plugin: string; revision?: string; effect?: string };
const failure = (content: string): Output => ({ content, isError: true });
class Refused extends Error {}

// One instance per connection. Never forward reports or completions to a replacement socket.
export class NodePluginRegistry {
  private readonly plugins = new Map<string, NodePlugin>();
  private readonly calls = new Map<string, Call>();
  private readonly lifetime = new AbortController();
  private readonly failed = new Set<string>();

  private readonly send: Send;

  constructor(plugins: NodePlugin[], send: Send) {
    this.send = send;
    for (const plugin of plugins) {
      if (!validNodePluginId(plugin.id) || !plugin.name.trim() || plugin.name.length > 256 || this.plugins.has(plugin.id))
        throw new Error("Invalid or duplicate node plugin: " + plugin.id);
      this.plugins.set(plugin.id, plugin);
    }
  }

  private snapshot(plugin: NodePlugin): NodePluginReport {
    const { id, name } = plugin;
    if (!this.failed.has(id)) {
      try {
        const { enabled, state, detail, tools, service } = plugin.report();
        if (tools.every(validNodePluginTool) && new Set(tools.map(t => t.name)).size === tools.length &&
            (!service || !tools.length && validNodeService(service)))
          return { id, name, enabled, state, detail, tools, ...(service && { service }) };
      } catch { /* Keep the rest of the inventory available. */ }
    }
    return { id, name, enabled: false, state: "error", detail: "节点插件不可用", tools: [] };
  }

  inventory() { return Array.from(this.plugins.values(), p => this.snapshot(p)); }

  start() {
    const report = () => {
      if (this.lifetime.signal.aborted) return;
      const plugins = this.inventory();
      // The backend a pinned call was chosen for is gone.
      for (const call of this.calls.values()) {
        if (call.revision !== undefined && plugins.find(p => p.id === call.plugin)?.service?.revision !== call.revision)
          call.controller.abort("revision");
      }
      void this.send({ type: "plugins.state", plugins });
    };
    for (const plugin of this.plugins.values()) {
      try { plugin.start(report, this.lifetime.signal); }
      catch { this.failed.add(plugin.id); }
    }
  }

  async execute(call: ToolCall) {
    const { callId, adapterId, toolName, expectedEffect, service } = call;
    if (service) return this.serve(call, service);
    const reply = ({ content, isError = false, attachmentIds }: Output) =>
      this.reply(callId, Buffer.from(content), { ok: true, isError, attachmentIds }, content);
    if (this.duplicate(callId)) return;
    const plugin = this.plugins.get(adapterId);
    if (!plugin) return reply(failure("状态：未知插件。"));
    const { enabled, state, tools } = this.snapshot(plugin);
    const tool = tools.find(t => t.name === toolName);
    if (!enabled || state !== "ok") return reply(failure("状态：节点插件不可用。"));
    if (!tool?.effect || expectedEffect !== tool.effect) return reply(failure("状态：工具不可用或权限已变化。"));
    await this.run(callId, { plugin: adapterId, effect: tool.effect }, 113_000, async signal => {
      let output: Output;
      try { output = await plugin.execute(call, signal); }
      catch { output = failure("状态：节点插件执行失败。"); }
      return () => reply(output);
    }, message => reply(failure(message)));
  }

  // `ok: false` marks a refusal or a lost outcome, so the caller can tell it from an answer of the plugin.
  private async serve(call: ToolCall, { revision, timeoutMs }: NonNullable<ToolCall["service"]>) {
    const { callId, adapterId, toolName, expectedEffect } = call;
    const refuse = (error: string) => this.send({ type: "tool.result", callId, ok: false, error });
    if (this.duplicate(callId)) return;
    const plugin = this.plugins.get(adapterId);
    const report = plugin && this.snapshot(plugin);
    const operation = report?.service?.operations.find(op => op.name === toolName);
    if (!plugin || !operation || operation.effect !== expectedEffect) return refuse("状态：节点插件没有提供此操作。");
    if (!operation.management) {
      if (!report!.enabled || report!.state !== "ok") return refuse("状态：节点插件不可用。");
      if (revision !== report!.service!.revision) return refuse("状态：节点能力已变化，未执行。请重新选择操作。");
    }
    const limit = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, serviceTimeoutMaxMs) : defaultServiceTimeoutMs;
    await this.run(callId, { plugin: adapterId, effect: operation.effect, revision: operation.management ? undefined : revision }, limit, async signal => {
      const { content, isError = false } = await plugin.execute(call, signal);
      const bytes = Buffer.from(content);
      if (bytes.length > resultTextMaxBytes) throw new Refused("状态：操作已执行，但结果超过 10 MB，请缩小范围。");
      return () => this.reply(callId, bytes, { ok: true, isError }, content, signal);
    }, refuse);
  }

  async readArtifact({ callId, adapterId, name }: ArtifactRead) {
    const refuse = (error: string) => this.send({ type: "tool.result", callId, ok: false, error });
    if (this.duplicate(callId)) return;
    const directory = this.plugins.get(adapterId)?.outputDirectory;
    if (!directory) return refuse("状态：节点插件没有输出目录。");
    await this.run(callId, { plugin: adapterId, effect: "read" }, defaultServiceTimeoutMs, async signal => {
      const { handle, size } = await openArtifact(directory, name).catch(error => {
        throw error instanceof ArtifactError ? new Refused(error.message) : error;
      });
      let bytes: Buffer;
      try {
        bytes = Buffer.alloc(size + 1);
        let offset = 0;
        for (let read = 1; read && offset < bytes.length; offset += read) {
          signal.throwIfAborted();
          read = (await handle.read(bytes, offset, bytes.length - offset, offset)).bytesRead;
        }
        if (offset !== size) throw new Refused("文件在读取时发生变化，请重试。");
      } finally { await handle.close(); }
      return () => this.reply(callId, bytes.subarray(0, size), { ok: true }, undefined, signal);
    }, refuse);
  }

  private duplicate(callId: string) { return this.lifetime.signal.aborted || this.calls.has(callId); }

  // Awaiting each frame lets other traffic interleave and lets a cancelled transfer stop early.
  private async reply(callId: string, bytes: Buffer, result: Pick<ToolResult, "ok" | "isError" | "attachmentIds">,
    content?: string, signal?: AbortSignal) {
    if (content !== undefined && bytes.length <= resultChunkBytes)
      return this.send({ type: "tool.result", callId, ...result, content });
    for (let at = 0; at < bytes.length; at += resultChunkBytes) {
      signal?.throwIfAborted();
      await this.send({ type: "tool.chunk", callId, data: bytes.subarray(at, at + resultChunkBytes).toString("base64") });
    }
    return this.send({ type: "tool.result", callId, ...result, size: bytes.length });
  }

  private async run(callId: string, call: Omit<Call, "controller">, timeoutMs: number,
    work: (signal: AbortSignal) => Promise<() => Promise<void>>, fail: (message: string) => Promise<void>) {
    if (this.calls.size >= 8) return fail("状态：节点忙。请稍后重试。");
    const controller = new AbortController();
    const { signal } = controller;
    this.calls.set(callId, { ...call, controller });
    const timer = setTimeout(() => controller.abort("timeout"), timeoutMs).unref();
    const settled = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => settled.resolve(), { once: true });
    let failed: string | undefined;
    try {
      // A plugin that ignores its signal must not hold the caller or the slot.
      const deliver = await Promise.race([work(signal), settled.promise]);
      clearTimeout(timer);
      if (deliver && !signal.aborted) return await deliver();
    } catch (error) {
      failed = error instanceof Refused ? error.message : "状态：节点插件执行失败。" + (call.effect === "read" ? "" : "结果未确认，请先核实。");
    } finally {
      clearTimeout(timer);
      this.calls.delete(callId);
    }
    if (this.lifetime.signal.aborted) return;
    if (signal.aborted) {
      const pending = call.effect === "read" ? "请重新调用。" : "结果未确认，请先核实。";
      failed = signal.reason === "timeout" ? "状态：请求超时。" + pending
        : signal.reason === "revision" ? "状态：节点能力在执行中变化。" + pending
        : "状态：请求已取消。如仍需结果，请重新调用。";
    }
    if (failed) await fail(failed);
  }

  cancel(callId: string) { this.calls.get(callId)?.controller.abort(); }

  stop() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    for (const { controller } of this.calls.values()) controller.abort();
    for (const plugin of this.plugins.values()) {
      try { plugin.stop(); }
      catch { console.warn("Node plugin cleanup failed:", plugin.id); }
    }
  }
}
