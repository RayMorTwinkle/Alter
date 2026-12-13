import { createHash, randomUUID } from "node:crypto";
import { NodeRpcError } from "./node-sessions-hub.ts";
import { toolArgumentError } from "./tool-validation.ts";
import type { Effect, NodePluginReport, NodePluginToolReport, ToolResult } from "@alter/node-protocol";
import { attachmentPrompt, type Attachment } from "./attachments.ts";
import { defineTool, reply, type Tx } from "./runtime.ts";
import type { AlterPlugin } from "./capabilities.ts";
import type { NodePeer } from "./nodes.ts";

class NodeDisconnected extends Error {}

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
export function nodeCapability(node: string, plugin: string) {
  return "node-" + plugin.slice(0, 10) + "-" + digest(node + "/" + plugin);
}
export function nodePluginActionName(id: string, name: string) {
  return id.length + name.length < 64 ? name : name.slice(0, 46 - id.length) + "_" + digest(name);
}
function hasPolicy(tool: NodePluginToolReport): tool is NodePluginToolReport & { effect: Effect } {
  return tool.effect !== undefined;
}
type PluginView = NodePluginReport & { capabilityId: string };
type ReplacePlugin = (id: string, plugin?: AlterPlugin) => Promise<void>;
type Pending = { peer: NodePeer; resolve(result: ToolResult): void; reject(error: Error): void };
type PluginServices = {
  offline(node: string, tx?: Tx): Promise<string>;
  attachments(node: string, plugin: string, ids: string[]): Promise<Attachment[]>;
};

export class NodePlugins {
  private pending = new Map<string, Pending>();
  private reported = new Map<string, { peer?: NodePeer; plugins: PluginView[] }>();
  private listeners = new Set<() => void>();

  private readonly replace: ReplacePlugin;
  private readonly services: PluginServices;
  private readonly timeoutMs: number;

  constructor(replace: ReplacePlugin, services: PluginServices, timeoutMs = 120_000) {
    this.replace = replace;
    this.services = services;
    this.timeoutMs = timeoutMs;
  }

  subscribe(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  inventory(node: string) { return this.reported.get(node)?.plugins ?? []; }

  async update(node: string, label: string, peer?: NodePeer, reports?: NodePluginReport[]) {
    const prior = this.reported.get(node);
    const plugins = (reports ?? []).map(plugin => ({ ...plugin, capabilityId: nodeCapability(node, plugin.id) }));
    if (plugins.length) this.reported.set(node, { peer, plugins });
    else this.reported.delete(node);
    for (const old of prior?.plugins ?? []) {
      if (old.enabled && old.state === "ok" && !plugins.some(plugin => plugin.id === old.id && plugin.enabled && plugin.state === "ok"))
        await this.replace(old.capabilityId, undefined);
    }
    for (const plugin of plugins) {
      if (plugin.state !== "ok" || !plugin.enabled) continue;
      const previous = prior?.plugins.find(entry => entry.id === plugin.id);
      if (prior?.peer === peer && JSON.stringify(previous) === JSON.stringify(plugin)) continue;
      const id = plugin.capabilityId;
      // A name-only inventory entry provides metadata but no execution policy.
      const callable = plugin.tools.filter(hasPolicy);
      const actions = callable.map(({ name, effect, explicitApproval }) => ({ name: nodePluginActionName(id, name), effect,
        ...(explicitApproval && { explicitApproval: () => ({}) }),
      }));
      await this.replace(id, {
        capability: { id, summary: id + " (" + label + " / " + plugin.name + ")", runsOn: "node", actions },
        selectLocation: async (tx: Tx) => {
          if (!this.reported.get(node)?.peer?.open()) throw new Error(await this.services.offline(node, tx));
          return node;
        },
        tools: callable.map((tool, i) => defineTool({ name: id + "_" + actions[i]!.name,
          description: tool.description ?? "", parameters: tool.inputSchema ?? { type: "object", properties: {} },
          execute: async (args, _api, ctx) => {
            try {
              const current = this.reported.get(node);
              if (!current?.peer?.open()) throw new NodeDisconnected();
              if (current.peer !== peer || !current.plugins.some(entry => entry.id === plugin.id && entry.enabled &&
                entry.state === "ok" && entry.tools.some(t => JSON.stringify(t) === JSON.stringify(tool))))
                throw new Error("节点连接或插件配置已变更，请重试");
              const result = await this.call(peer, plugin.id, tool, args, ctx.abortSignal);
              const files = result.attachmentIds?.length && await this.services.attachments(node, plugin.id, result.attachmentIds);
              const content = files ? [result.content, attachmentPrompt(files)].filter(Boolean).join("\n\n") : result.content ?? "";
              return { ...reply(content, result.isError), details: { untrusted: true } };
            } catch (error) {
              const message = error instanceof NodeDisconnected
                ? this.reported.get(node)?.peer?.open() ? "节点连接已更新，请重试" : await this.services.offline(node)
                : error instanceof Error ? error.message : "Node call failed";
              return { ...reply(message, true), details: { untrusted: true } };
            }
          },
        })),
      });
    }
    for (const fn of this.listeners) fn();
  }

  async invokeTool(node: string, pluginId: string, toolName: string, args: unknown, options: {
    caller: "user" | "adapter"; effect?: Effect; allowErroredPlugin?: boolean; timeoutMs?: number; unavailableMessage?: string;
  }) {
    const current = this.reported.get(node);
    if (!current?.peer?.open()) throw new Error(await this.services.offline(node));
    const plugin = current.plugins.find(p => p.id === pluginId && p.enabled &&
      (p.state === "ok" || (options.allowErroredPlugin && p.state === "error")));
    const tool = plugin?.tools.find(t => t.name === toolName && (options.effect === undefined || t.effect === options.effect));
    if (!plugin || !tool || !hasPolicy(tool)) throw new Error(options.unavailableMessage ?? `状态：插件 ${pluginId} 未启用或工具 ${toolName} 不可用。`);
    if (!tool.directCallers?.includes(options.caller) || tool.inputSchema?.type !== "object")
      throw new NodeRpcError(403, "Tool does not permit this caller");
    const invalid = toolArgumentError(tool.inputSchema, args);
    if (invalid) throw new NodeRpcError(400, invalid);
    const result = await this.call(current.peer, plugin.id, tool, args, AbortSignal.timeout(options.timeoutMs ?? 10_000));
    if (result.attachmentIds?.length) await this.services.attachments(node, plugin.id, result.attachmentIds);
    return result;
  }

  disconnect(peer: NodePeer) {
    for (const call of this.pending.values()) if (call.peer === peer) call.reject(new NodeDisconnected());
  }
  receive(peer: NodePeer, result: ToolResult) {
    const pending = this.pending.get(result.callId);
    if (pending?.peer === peer) pending.resolve(result);
  }
  private async call(peer: NodePeer, pluginId: string, tool: NodePluginToolReport & { effect: Effect }, args: unknown, signal?: AbortSignal) {
    if (!peer.open()) throw new NodeDisconnected();
    const callId = randomUUID(), timeout = AbortSignal.timeout(this.timeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    deadline.throwIfAborted();
    const abort = () => {
      this.pending.get(callId)?.reject(new Error("Node request cancelled or timed out"));
      if (peer.open()) peer.send({ type: "tool.cancel", callId });
    };
    deadline.addEventListener("abort", abort, { once: true });
    try {
      const result = await new Promise<ToolResult>((resolve, reject) => {
        this.pending.set(callId, { peer, resolve, reject });
        peer.send({ type: "tool.call", callId, adapterId: pluginId, toolName: tool.name, args, expectedEffect: tool.effect });
      });
      if (!result.ok) throw new Error(result.error || "Node tool failed");
      return result;
    } finally {
      this.pending.delete(callId);
      deadline.removeEventListener("abort", abort);
    }
  }
}
