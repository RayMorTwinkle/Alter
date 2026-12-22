import {
  validNodePluginId, validNodePluginTool, type NodePluginReport, type ToolCall, type ToolResult,
} from "@alter/node-protocol";

type Output = { content: string; isError?: boolean; attachmentIds?: string[] };
export interface NodePlugin {
  readonly id: string;
  readonly name: string;
  report(): Pick<NodePluginReport, "enabled" | "state" | "detail" | "tools">;
  // Install listeners synchronously. Report "connecting" until background setup finishes.
  start(report: () => void, signal: AbortSignal): void;
  execute(call: ToolCall, signal: AbortSignal): Promise<Output>;
  stop(): void;
}

type Send = (message: ToolResult | { type: "plugins.state"; plugins: NodePluginReport[] }) => void;
const failure = (content: string): Output => ({ content, isError: true });

// One instance per connection. Never forward reports or completions to a replacement socket.
export class NodePluginRegistry {
  private readonly plugins = new Map<string, NodePlugin>();
  private readonly calls = new Map<string, AbortController>();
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
        const { enabled, state, detail, tools } = plugin.report();
        if (tools.every(validNodePluginTool) && new Set(tools.map(t => t.name)).size === tools.length)
          return { id, name, enabled, state, detail, tools };
      } catch { /* Keep the rest of the inventory available. */ }
    }
    return { id, name, enabled: false, state: "error", detail: "节点插件不可用", tools: [] };
  }

  inventory() { return Array.from(this.plugins.values(), p => this.snapshot(p)); }

  start() {
    const report = () => {
      if (!this.lifetime.signal.aborted) this.send({ type: "plugins.state", plugins: this.inventory() });
    };
    for (const plugin of this.plugins.values()) {
      try { plugin.start(report, this.lifetime.signal); }
      catch { this.failed.add(plugin.id); }
    }
  }

  async execute(call: ToolCall) {
    const { callId, adapterId, toolName, expectedEffect } = call;
    if (this.lifetime.signal.aborted || this.calls.has(callId)) return;
    const reply = ({ content, isError = false, attachmentIds }: Output) =>
      this.send({ type: "tool.result", callId, ok: true, content, isError, attachmentIds });
    const plugin = this.plugins.get(adapterId);
    if (!plugin) return reply(failure("状态：未知插件。"));
    const { enabled, state, tools } = this.snapshot(plugin);
    const tool = tools.find(t => t.name === toolName);
    if (!enabled || state !== "ok") return reply(failure("状态：节点插件不可用。"));
    if (!tool?.effect || expectedEffect !== tool.effect) return reply(failure("状态：工具不可用或权限已变化。"));
    if (this.calls.size >= 8) return reply(failure("状态：节点忙。请稍后重试。"));

    const controller = new AbortController();
    this.calls.set(callId, controller);
    const timer = setTimeout(() => controller.abort("timeout"), 113_000).unref();
    const finish = (output: Output) => {
      clearTimeout(timer);
      this.calls.delete(callId);
      if (!this.lifetime.signal.aborted) reply(output);
    };
    const { signal } = controller;
    signal.addEventListener("abort", () => finish(failure(signal.reason === "timeout"
      ? "状态：请求超时。结果未确认，请先核实。" : "状态：请求已取消。如仍需结果，请重新调用。")), { once: true });
    let output: Output;
    try { output = await plugin.execute(call, signal); }
    catch { output = failure("状态：节点插件执行失败。"); }
    if (!signal.aborted) finish(output);
  }

  cancel(callId: string) { this.calls.get(callId)?.abort(); }

  stop() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    for (const controller of this.calls.values()) controller.abort();
    for (const plugin of this.plugins.values()) {
      try { plugin.stop(); }
      catch { console.warn("Node plugin cleanup failed:", plugin.id); }
    }
  }
}
