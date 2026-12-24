import { PendingRpc } from "./pending-rpc.ts";
import { createHash, randomUUID } from "node:crypto";
import { NodeRpcError } from "./node-sessions-hub.ts";
import { toolArgumentError } from "./tool-validation.ts";
import { artifactMaxBytes, defaultServiceTimeoutMs, resultTextMaxBytes, validArtifactName,
  type Effect, type HubMessage, type NodePluginReport, type NodePluginToolReport, type ServiceOperation, type ToolChunk, type ToolResult } from "@alter/node-protocol";
import { HostError } from "./host-ai.ts";
import { attachmentPrompt, localAttachment, type Attachment } from "./attachments.ts";
import { defineTool, reply, type Tx } from "./runtime.ts";
import type { AlterPlugin } from "./capabilities.ts";
import type { NodePeer } from "./nodes.ts";

class NodeDisconnected extends Error {}
// Time to move a full-size result over a slow uplink once the operation itself has finished.
const transferGraceMs = 90_000;
const artifactTimeoutMs = defaultServiceTimeoutMs + 3 * transferGraceMs;
type Received = ToolResult & { bytes?: Buffer };
type Pending = { peer: NodePeer; limit: number; received: { chunks: Buffer[]; size: number } };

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

type PluginServices = {
  offline(node: string, tx?: Tx): Promise<string>;
  attachments(node: string, plugin: string, ids: string[]): Promise<Attachment[]>;
};

export class NodePlugins {
  private pending = new PendingRpc<Received, Pending>();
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
      if (old.enabled && old.state === "ok" && !old.service &&
          !plugins.some(plugin => plugin.id === old.id && plugin.enabled && plugin.state === "ok" && !plugin.service))
        await this.replace(old.capabilityId, undefined);
    }
    for (const plugin of plugins) {
      // A bound service answers its Brain half only. It never becomes a capability.
      if (plugin.state !== "ok" || !plugin.enabled || plugin.service) continue;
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
    caller: "user" | "adapter"; effect?: Effect; allowErroredPlugin?: boolean;
  }) {
    const current = this.reported.get(node);
    if (!current?.peer?.open()) throw new Error(await this.services.offline(node));
    const plugin = current.plugins.find(p => p.id === pluginId && p.enabled &&
      (p.state === "ok" || (options.allowErroredPlugin && p.state === "error")));
    const tool = plugin?.tools.find(t => t.name === toolName && (options.effect === undefined || t.effect === options.effect));
    if (!plugin || !tool || !hasPolicy(tool)) throw new Error(`状态：插件 ${pluginId} 未启用或工具 ${toolName} 不可用。`);
    if (!tool.directCallers?.includes(options.caller) || tool.inputSchema?.type !== "object")
      throw new NodeRpcError(403, "Tool does not permit this caller");
    const invalid = toolArgumentError(tool.inputSchema, args);
    if (invalid) throw new NodeRpcError(400, invalid);
    const result = await this.call(current.peer, plugin.id, tool, args, AbortSignal.timeout(10_000));
    if (result.attachmentIds?.length) await this.services.attachments(node, plugin.id, result.attachmentIds);
    return result;
  }

  ready(node: string, pluginId: string) {
    const current = this.reported.get(node);
    return current?.peer?.open() === true && current.plugins.some(p => p.id === pluginId && p.enabled && p.state === "ok");
  }

  // The caller's identity selects the plugin, so one plugin can never address another plugin's node half.
  async callService(node: string, pluginId: string, { operation, revision, args, timeoutMs = defaultServiceTimeoutMs, signal }: {
    operation: ServiceOperation; revision?: string; args: unknown; timeoutMs?: number; signal: AbortSignal;
  }) {
    const { peer, service, ready } = this.service(node, pluginId);
    const offered = service.operations.find(op => op.name === operation.name);
    if (!offered || offered.effect !== operation.effect || offered.management !== operation.management)
      throw new HostError("节点插件没有提供此操作，请更新节点。", "unavailable");
    if (!operation.management) {
      if (!ready) throw new HostError("节点插件未启用或尚未就绪。", "unavailable");
      if (revision !== service.revision) throw new HostError("节点能力已变化，未执行。请重新选择操作。", "unavailable");
    }
    const result = await this.exchange(peer, callId => ({ type: "tool.call", callId, adapterId: pluginId, toolName: operation.name, args,
      expectedEffect: operation.effect, service: { ...(!operation.management && { revision }), timeoutMs } }),
    { limit: resultTextMaxBytes, timeoutMs: timeoutMs + transferGraceMs, write: operation.effect !== "read", signal });
    return { content: result.bytes?.toString("utf8") ?? result.content ?? "", isError: result.isError === true };
  }

  async readArtifact(node: string, pluginId: string, name: string, signal: AbortSignal) {
    if (!validArtifactName(name)) throw new HostError("文件引用无效。", "invalid");
    const { peer } = this.service(node, pluginId);
    const { bytes } = await this.exchange(peer, callId => ({ type: "artifact.read", callId, adapterId: pluginId, name }),
      { limit: artifactMaxBytes, timeoutMs: artifactTimeoutMs, write: false, signal });
    if (!bytes) throw new HostError("节点返回无效结果。", "unavailable");
    return localAttachment(name, bytes);
  }

  private service(node: string, pluginId: string) {
    const current = this.reported.get(node);
    const plugin = current?.plugins.find(p => p.id === pluginId);
    if (!plugin?.service) throw new HostError("节点没有提供此插件的服务。", "unavailable");
    if (!current?.peer?.open()) throw new HostError("节点离线。", "unavailable");
    return { peer: current.peer, service: plugin.service, ready: plugin.enabled && plugin.state === "ok" };
  }

  // Once a write was sent, no answer means its outcome is unknown. Never report it as retryable.
  private async exchange(peer: NodePeer, message: (callId: string) => HubMessage,
    { limit, timeoutMs, write, signal }: { limit: number; timeoutMs: number; write: boolean; signal: AbortSignal }) {
    const uncertain = write ? "结果未确认，请先核实，勿直接重试。" : "";
    const cancelled = new HostError("节点请求已取消。" + uncertain, "revoked");
    try {
      const result = await this.request(peer, message, { limit, timeoutMs, signal, cancelled,
        timeout: new HostError("节点请求超时。" + uncertain, "timeout", !write) });
      if (result.ok) return result;
      throw new HostError((result.error || "节点请求失败。").slice(0, 1024), "unavailable");
    } catch (error) {
      if (error instanceof NodeDisconnected) throw new HostError("节点连接已断开。" + uncertain, "unavailable", !write);
      throw error;
    }
  }

  disconnect(peer: NodePeer) {
    this.pending.disconnect(peer, new NodeDisconnected());
  }
  receiveChunk(peer: NodePeer, { callId, data }: ToolChunk) {
    const pending = this.pending.get(callId);
    if (pending?.peer !== peer) return;
    const { received } = pending;
    const chunk = Buffer.from(data, "base64");
    received.size += chunk.length;
    received.chunks.push(chunk);
    if (received.size <= pending.limit) return;
    pending.reject(new HostError("节点返回的结果过大。", "invalid"));
    peer.send({ type: "tool.cancel", callId });
  }
  receive(peer: NodePeer, result: ToolResult) {
    const pending = this.pending.get(result.callId);
    if (pending?.peer !== peer) return;
    if (result.size === undefined) return pending.resolve(result);
    const { chunks, size } = pending.received;
    if (size !== result.size) return pending.reject(new HostError("节点返回的结果不完整。", "unavailable"));
    pending.resolve({ ...result, bytes: Buffer.concat(chunks) });
  }
  private request(peer: NodePeer, message: (callId: string) => HubMessage, { limit, timeoutMs, signal, timeout, cancelled }: {
    limit: number; timeoutMs: number; signal?: AbortSignal; timeout: Error; cancelled: Error;
  }) {
    if (!peer.open()) throw new NodeDisconnected();
    const callId = randomUUID();
    return this.pending.request(callId, { peer, limit, received: { chunks: [], size: 0 } }, timeoutMs, timeout, () => peer.send(message(callId)),
      { signal, cancelled, cancel() { if (peer.open()) peer.send({ type: "tool.cancel", callId }); } });
  }
  private async call(peer: NodePeer, pluginId: string, tool: NodePluginToolReport & { effect: Effect }, args: unknown, signal?: AbortSignal) {
    const cancelled = new Error("Node request cancelled or timed out");
    const { bytes, ...result } = await this.request(peer,
      callId => ({ type: "tool.call", callId, adapterId: pluginId, toolName: tool.name, args, expectedEffect: tool.effect }),
      { limit: resultTextMaxBytes, timeoutMs: this.timeoutMs, signal, timeout: cancelled, cancelled });
    if (!result.ok) throw new Error(result.error || "Node tool failed");
    return bytes ? { ...result, content: bytes.toString("utf8") } : result;
  }
}
