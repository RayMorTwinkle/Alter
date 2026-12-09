import { createHash, randomUUID } from "node:crypto";
import { cliEffectFor, type AdapterManagement, type AdapterManagementResult, type CliEffectRules, type Effect, type HubMessage, type NodeAdapterKind, type NodeAdapterReport, type NodeAdapterSummary, type NodeAdapterToolReport, type ToolResult } from "@alter/node-protocol";
import { attachmentPrompt, type Attachment } from "./attachments.ts";
import { defineTool, reply, type Tx } from "./runtime.ts";
import type { AlterPlugin } from "./capabilities.ts";
import type { NodePeer } from "./nodes.ts";

export class NodeRpcError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
class NodeDisconnected extends NodeRpcError {
  constructor() { super(409, "Node disconnected"); }
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
export function nodeCapability(node: string, adapter: string) {
  return "node-" + adapter.slice(0, 10) + "-" + digest(node + "/" + adapter);
}
export function nodeAdapterActionName(id: string, name: string) {
  return id.length + name.length < 64 ? name : name.slice(0, 46 - id.length) + "_" + digest(name);
}
function hasPolicy(tool: NodeAdapterToolReport): tool is NodeAdapterToolReport & { effect: Effect } {
  return tool.effect !== undefined;
}
type Result = AdapterManagementResult | ToolResult;
type ReplacePlugin = (id: string, plugin?: AlterPlugin, preserve?: boolean) => Promise<void>;
type Pending = { peer: NodePeer; resolve(result: Result): void; reject(error: Error): void };
type AdapterServices = {
  offline(node: string, tx?: Tx): Promise<string>;
  attachments(node: string, adapter: string, ids: string[]): Promise<Attachment[]>;
};

export class NodeAdapters {
  private pending = new Map<string, Pending>();
  private reported = new Map<string, { peer?: NodePeer; adapters: NodeAdapterReport[]; cliEffects: Map<string, CliEffectRules> }>();
  private listeners = new Set<() => void>();
  private replace: ReplacePlugin;
  private timeoutMs: number;
  private readonly services?: AdapterServices;
  constructor(replace: ReplacePlugin, timeoutMs = 120_000, services?: AdapterServices) {
    this.replace = replace;
    this.timeoutMs = timeoutMs;
    this.services = services;
  }

  subscribe(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  inventory(node: string) { return this.reported.get(node)?.adapters ?? []; }
  list(node: string): NodeAdapterSummary<NodeAdapterKind>[] {
    return this.inventory(node).map(adapter => ({ ...adapter, tools: adapter.tools.filter(hasPolicy).map(tool => ({
      ...tool, description: tool.description ?? "", defaultEffect: tool.defaultEffect ?? tool.effect,
    })) }));
  }

  async update(node: string, label: string, peer?: NodePeer, summaries?: NodeAdapterReport[], cliEffects?: Record<string, CliEffectRules>) {
    const prior = this.reported.get(node);
    const adapters = (summaries ?? []).map(a => ({ ...a, capabilityId: nodeCapability(node, a.id) }));
    const policies = new Map(Object.entries(cliEffects ?? {}));
    if (summaries) this.reported.set(node, { peer, adapters, cliEffects: policies });
    else this.reported.delete(node);
    for (const old of prior?.adapters ?? []) {
      if (old.enabled && old.state === "ok" && !adapters.some(a => a.id === old.id && a.enabled && a.state === "ok"))
        await this.replace(old.capabilityId, undefined);
    }
    for (const adapter of adapters) {
      if (adapter.state !== "ok" || !adapter.enabled) continue;
      const previous = prior?.adapters.find(a => a.id === adapter.id);
      const id = adapter.capabilityId;
      const rules = policies.get(adapter.id);
      const ruleKey = JSON.stringify(rules);
      if (prior && prior.peer === peer && JSON.stringify(previous) === JSON.stringify(adapter) &&
        JSON.stringify(prior.cliEffects.get(adapter.id)) === ruleKey) continue;
      // A name-only inventory entry provides metadata but no execution policy.
      const callable = adapter.tools.filter(hasPolicy);
      const actions = callable.map(({ name, effect }) => ({
        name: nodeAdapterActionName(id, name), effect,
        ...(rules && adapter.kind === "cli" && name === "run" && !Object.hasOwn(adapter.effects, name) &&
          { effectFor: (args: unknown) => cliEffectFor(rules, args) }),
      }));
      await this.replace(id, {
        capability: { id, summary: id + " (" + label + " / " + adapter.name + ")", runsOn: "node", actions },
        ...(adapter.kind === "native" && {
          selectLocation: async (tx: Tx) => {
            if (!this.reported.get(node)?.peer?.open()) throw new Error(await this.offline(node, tx));
            return node;
          },
        }),
        tools: callable.map((t, i) => defineTool({ name: id + "_" + actions[i]!.name,
          description: t.description ?? "", parameters: t.inputSchema ?? { type: "object", properties: {} },
          execute: async (args, _api, ctx) => {
            try {
              const current = this.reported.get(node);
              if (adapter.kind === "native" && !current?.peer?.open()) throw new NodeDisconnected();
              if (!peer || !current || current.peer !== peer || JSON.stringify(current.cliEffects.get(adapter.id)) !== ruleKey ||
                !current.adapters.some(a => a.id === adapter.id && a.enabled && a.state === "ok" &&
                  Object.hasOwn(a.effects, t.name) === Object.hasOwn(adapter.effects, t.name) &&
                  a.tools.some(tool => tool.name === t.name && tool.effect === t.effect))) throw new Error("没有在线的电脑提供 " + adapter.name + "，或转接器配置已变更");
              const effect = actions[i]!.effectFor?.(args) ?? t.effect;
              const result = await this.call(peer, adapter.id, t.name, effect, args, ctx.abortSignal);
              const files = result.attachmentIds?.length && await this.services?.attachments(node, adapter.id, result.attachmentIds);
              const content = files ? [result.content, attachmentPrompt(files)].filter(Boolean).join("\n\n") : result.content ?? "";
              return { ...reply(content, result.isError), details: { untrusted: true } };
            } catch (error) {
              const message = adapter.kind === "native" && error instanceof NodeDisconnected
                ? this.reported.get(node)?.peer?.open() ? "节点连接已更新，请重试" : await this.offline(node)
                : error instanceof Error ? error.message : "Node call failed";
              return { ...reply(message, true), details: { untrusted: true } };
            }
          },
        })),
      });
    }
    for (const fn of this.listeners) fn();
  }

  private async offline(node: string, tx?: Tx) {
    return await this.services?.offline(node, tx) ?? "节点离线，上次在线时间：未知";
  }
  disconnect(peer: NodePeer) {
    for (const call of this.pending.values()) if (call.peer === peer) call.reject(new NodeDisconnected());
  }
  receive(peer: NodePeer, result: Result) {
    const pending = this.pending.get(result.type === "tool.result" ? result.callId : result.requestId);
    if (pending?.peer === peer) pending.resolve(result);
  }
  private async request(peer: NodePeer, id: string, message: HubMessage, signal: AbortSignal) {
    if (!peer.open()) throw new NodeDisconnected();
    signal.throwIfAborted();
    const abort = () => {
      this.pending.get(id)?.reject(new NodeRpcError(504, "Node request cancelled or timed out"));
      if (message.type === "tool.call" && peer.open()) peer.send({ type: "tool.cancel", callId: id });
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<Result>((resolve, reject) => {
        this.pending.set(id, { peer, resolve, reject });
        peer.send(message);
      });
    }
    finally { this.pending.delete(id); signal.removeEventListener("abort", abort); }
  }
  private async call(peer: NodePeer, adapterId: string, toolName: string, expectedEffect: Effect, args: unknown, signal?: AbortSignal) {
    const callId = randomUUID(), timeout = AbortSignal.timeout(this.timeoutMs);
    const result = await this.request(peer, callId, { type: "tool.call", callId, adapterId, toolName, args, expectedEffect },
      signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (result.type !== "tool.result" || !result.ok) throw new Error(result.error || "Node tool failed");
    return result;
  }
  async manage(node: string, peer: NodePeer, command: AdapterManagement) {
    if (this.reported.get(node)?.peer !== peer) throw new NodeRpcError(409, "Node does not support adapter management");
    const requestId = randomUUID();
    const result = await this.request(peer, requestId, { ...command, type: "adapters.manage", requestId }, AbortSignal.timeout(this.timeoutMs));
    if (result.type !== "adapters.manage.result") throw new NodeRpcError(502, "Unexpected node response");
    if (!result.ok) throw new NodeRpcError(result.status && [400, 404, 409].includes(result.status) ? result.status : result.status ? 502 : 400,
      result.error || "Node management failed");
    return result.data;
  }
}
