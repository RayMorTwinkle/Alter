import { answerRings, expireRings } from "./phone-notifications.ts";
import { type PhoneAudioEvent, phoneActions, emptyPhoneAction, validPhonePage, type PhoneResource, type PhoneOperation, type PhoneReceipt, type NativeNotification } from "@alter/node-protocol";
import { NodePlugins } from "./node-plugins.ts";
import { NodeBrowser } from "./node-browser.ts";
import type { JsonValue } from "@earendil-works/chord/json";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { defineDocFamily } from "@earendil-works/pi-durable";
import type { NodePluginReport, NodePluginToolReport, NodeAttachment, NodeSettings, SettingsChange, SettingsResult } from "@alter/node-protocol";
import { harnessState, isPlaywrightBackend, isTranscriptItem, parseNodeToken, protocolVersion, sessionsReadCapability, sessionTranscriptMaxBytes, type ApprovalRequest, browserFilesCapability, browserFileMaxBytes, browserSelection, browserToolName, type BrowserDetection, type BrowserRequest, type BrowserOperation, type BrowserState, type HarnessId, type Hello, type HubMessage, type NodeMessage, type SessionsRead, type SessionsReadResult, type SessionsResult } from "@alter/node-protocol";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { harnessPriority, harnessSchema, isBuiltinHarness, NodeRuns, type NodeRunner } from "./node-state.ts";
import { context, conversationDoc, defineTask, defineTool, reply, type Conversation, type JsonObject, type Tx } from "./runtime.ts";
import { Tasks, type TaskRecord } from "./state.ts";
import { findTask } from "./history.ts";
import { endNodeTask } from "./tasks.ts";
import type { openSettings } from "./settings.ts";
import { acceptSourceEvent, nodeSources, offlineMessage, type NodeSourceState } from "./node-sources.ts";
import { localAttachment, type Attachment, type AttachmentStore } from "./attachments.ts";
import type { ExternalEvent } from "./capabilities.ts";

type StoredPlugin = Omit<NodePluginReport, "tools"> & {
  tools: (Omit<NodePluginToolReport, "inputSchema"> & { inputSchema?: JsonObject })[];
};
type NodeRecord = NodeSourceState & Pick<Hello, "name" | "harnesses" | "roots" | "cloud" | "ghVersion"> & {
  id: string; hash: string; deviceId?: string; platform: Hello["platform"] | null; createdAt: number; lastSeen: number | null;
  plugins?: StoredPlugin[];
  // Persisted by earlier versions of the Brain.
  nativeAdapters?: StoredPlugin[]; adapterIds?: string[];
};
const Nodes = conversationDoc<{ records: NodeRecord[] }>("paired-nodes", () => ({ records: [] }));
const NodeAttachments = defineDocFamily<{ file?: Attachment }, null>({ kind: "alter.node-attachment", version: 1,
  family: true, scope: "session", initial: () => ({}), checkpointWhen: () => false });
const attachmentKey = (node: string, adapter: string, id: string) => JSON.stringify([node, adapter, id]);
const hash = (secret: string) => createHash("sha256").update(secret).digest();
export class PairingError extends Error {}
class NodeRpcError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export { NodeRpcError as NodeSessionsError };
export type NodePeer = { send(message: HubMessage): void; close(): void; open(): boolean };
type RequestApproval = (tx: Tx, task: TaskRecord, message: ApprovalRequest) => Promise<void>;
type NodeServices = { date: (at?: number) => string; localTime: (at: number) => string;
  receiveEvent: (tx: Tx, event: ExternalEvent) => Promise<void>; attachments: AttachmentStore; leasing: boolean };
type ListedNode = Awaited<ReturnType<NodeHub["list"]>>[number];

function findNode(nodes: ListedNode[], target: string) {
  // Re-pairing can leave an offline record with the same name.
  return nodes.find(node => node.id === target) ?? nodes.find(node => node.name === target && node.online) ??
    nodes.find(node => node.name === target);
}
function hasNoHarnesses(node: ListedNode) {
  return node.harnesses.every(h => h.state === "missing");
}
function pluginInventory(node: ListedNode) {
  return node.plugins?.map(({ name, tools, enabled, state }) => ({ name, tools: tools.map(tool => tool.name),
    ...((!enabled || state !== "ok") && { state: enabled ? state : "off" }),
  }));
}
function callablePlugins(node: ListedNode) {
  return (node.plugins ?? []).filter(plugin => plugin.enabled && plugin.state === "ok")
    .map(({ name, tools }) => ({ name, tools: tools.filter(tool => tool.effect !== undefined).map(tool => tool.name) }))
    .filter(plugin => plugin.tools.length);
}

const usageWindow = 30 * 24 * 60 * 60 * 1000;
type Use = { count: number; recent: number };
function compareUse(a: Use | undefined, b: Use | undefined) {
  return (b?.count ?? 0) - (a?.count ?? 0) || (b?.recent ?? 0) - (a?.recent ?? 0);
}
function usage<K>(tasks: TaskRecord[], keyFor: (runner: NodeRunner) => K | undefined) {
  const byKey = new Map<K, Use>();
  for (const task of tasks) {
    const key = task.runner && keyFor(task.runner);
    if (key === undefined) continue;
    const previous = byKey.get(key);
    byKey.set(key, { count: (previous?.count ?? 0) + 1, recent: Math.max(previous?.recent ?? 0, task.createdAt) });
  }
  return byKey;
}

export class NodeHub {
  readonly userId = process.env.ALTER_USER_ID?.trim() || "admin";
  private peers = new Map<string, NodePeer>();
  private readonly nativePeers = new WeakSet<NodePeer>();
  private nativeNotices: NativeNotification[] = [];
  phoneAudioPeer(id: string) {
    const peer = this.peers.get(id);
    if (peer?.open() && this.plugins.inventory(id).some(p => p.id === "phone" && p.enabled &&
        (p.state === "ok" || p.state === "error"))) return peer;
  }
  phoneAnswered(id: string) { return this.main().commit(tx => answerRings(tx, id), context); }
  expirePhoneRings() { return this.main().commit(tx => expireRings(tx, this.now()), context); }
  publishNotifications(items: import("./notifications.ts").Notification[]) {
    const now = this.now();
    this.nativeNotices = items.filter(n => n.channel === "alter" && n.source.startsWith("node-phone-") && n.level === "now" && n.status === "unread" && !n.dismissed &&
      (n.expiresAt === undefined || n.expiresAt > now) && (n.ongoing || n.at >= now - 120_000))
      .slice(0, 50).map(({ id, title, body, at, ongoing, expiresAt }) => ({ id, title, body, at, ongoing, expiresAt }));
    for (const peer of this.peers.values()) if (this.nativePeers.has(peer) && peer.open()) peer.send({ type: "notifications.sync", items: this.nativeNotices });
    return this.nativeNotices;
  }
  async phone(id: string, resource: PhoneResource, query: Record<string, unknown>) {
    const content = await this.phoneRequest(id, `phone_${resource}`, query);
    let page: unknown;
    try { page = JSON.parse(content); } catch { /* rejected below */ }
    if (!validPhonePage(page, resource)) throw new NodeRpcError(502, "节点返回无效的电话短信记录");
    return page;
  }

  async phoneAction(id: string, op: PhoneOperation, input: Record<string, unknown>): Promise<PhoneReceipt> {
    const { body, ...rest } = input;
    const message = await this.phoneRequest(id, phoneActions[op], op === "sms" ? { ...rest, text: body } : input);
    if (!message.trim()) throw new NodeRpcError(502, "操作结果未知，请检查手机，勿自动重试。");
    return { status: emptyPhoneAction(op) ? "ok" : "submitted", message };
  }

  private async phoneRequest(id: string, name: Parameters<NodePlugins["phoneTool"]>[1], args: unknown) {
    const node = (await this.all()).find(node => node.id === id);
    if (!node) throw new NodeRpcError(404, "找不到此节点");
    if (!node.online) throw new NodeRpcError(409, "状态：节点离线，请等设备上线后重试。");
    try {
      const result = await this.plugins.phoneTool(id, name, args);
      if (result.isError) {
        let message = result.content ?? "状态：读取失败";
        try { message = JSON.parse(message).message ?? message; } catch { /* Plain text receipt. */ }
        throw new Error(message);
      }
      return result.content ?? "";
    } catch (error) {
      const message = error instanceof Error && error.message || "节点请求失败";
      throw new NodeRpcError(502, message + (name === "phone_send_sms" ? " 请先核对手机短信，勿自动重发。" : ""));
    }
  }
  private pendingSessions = new Map<string, { peer: NodePeer; harness: HarnessId; resolve: (result: SessionsResult) => void }>();
  private pendingReads = new Map<string, { peer: NodePeer; harness: HarnessId; chunks: string[]; size: number;
    resolve: (result: SessionsReadResult) => void; reject: (error: Error) => void }>();
  private settingsReports = new Map<string, { settings: NodeSettings; settingsAt: number }>();
  private settingsListeners = new Set<() => void>();
  private settingsSeq = 0;
  private pendingSettings = new Map<number, { peer: NodePeer; resolve: (result: SettingsResult) => void; reject: (error: Error) => void }>();
  private sentStops = new WeakMap<NodePeer, Set<string>>();
  private tail = Promise.resolve();
  private main: () => Conversation;
  private now: () => number;
  private requestApproval: RequestApproval;
  private settings?: Pick<ReturnType<typeof openSettings>, "nodeOverrides" | "patchNodeBrowser">;
  readonly plugins: NodePlugins;
  private browser = new NodeBrowser();
  private browserTokenWriters = new WeakSet<NodePeer>();
  private browserProfilePeers = new WeakSet<NodePeer>();
  private browserStates = new Map<string, BrowserState>();
  private browserUpdates = new Map<string, Promise<unknown>>();
  private browserRetry = new Map<string, { key: string; after: number }>();
  private browserListeners = new Set<() => void | Promise<void>>();
  browserState(id: string) { return this.browserStates.get(id); }
  subscribeBrowser(fn: () => void | Promise<void>) {
    this.browserListeners.add(fn);
    return () => { this.browserListeners.delete(fn); };
  }
  private async reportBrowser() {
    await Promise.allSettled([...this.browserListeners].map(async listener => listener()));
  }
  private setBrowserState(id: string, state: BrowserState) {
    this.browserStates.set(id, state);
    const caps = (this.advertised.get(id) ?? []).filter(cap => cap !== "browser");
    if (state.available && state.backend !== "off") caps.push("browser");
    this.advertised.set(id, caps);
  }
  private advertised = new Map<string, string[]>();
  private labels = new Map<string, string>();
  private sourceListeners = new Set<() => void>();
  private readonly services: NodeServices;
  constructor(main: () => Conversation, now: () => number, requestApproval: RequestApproval, replace: ConstructorParameters<typeof NodePlugins>[0],
    settings: Pick<ReturnType<typeof openSettings>, "nodeOverrides" | "patchNodeBrowser">, services: NodeServices) {
    this.plugins = new NodePlugins(replace, {
      offline: async (id, tx) => {
        const read = async (tx: Tx) =>
          offlineMessage((await tx.doc(Nodes, this.main().id)).records.find(node => node.id === id), services.localTime);
        return tx ? read(tx) : this.main().commit(read, context);
      },
      attachments: (id, adapter, ids) => this.main().commit(tx => Promise.all([...new Set(ids)].map(async attachmentId => {
        const { file } = await tx.doc(NodeAttachments, attachmentKey(id, adapter, attachmentId), null);
        if (!file) throw new Error("找不到此节点和插件上传的附件 " + attachmentId);
        return { ...file };
      })), context),
    });
    this.main = main;
    this.now = now;
    this.requestApproval = requestApproval;
    this.settings = settings;
    this.services = services;
  }

  // Order socket replacement, queue draining and incoming frames on one line for this instance.
  private serial<T>(work: () => Promise<T>) {
    const next = this.tail.then(work);
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  async list(tx: Tx) {
    const { records } = await tx.doc(Nodes, this.main().id);
    const day = this.services.date();
    return records.map(record => {
      const { hash, deviceId, plugins, nativeAdapters, adapterIds, sourceAckSeq, disabledSources, enabledSources, sourceStats, sources, ...node } = record;
      const online = this.online(node.id);
      const inventory = this.plugins.inventory(node.id);
      const capabilities = online ? this.advertised.get(node.id) : undefined;
      const harnesses = node.harnesses.map(h => {
        const state = harnessState(h);
        return { ...h, state, available: state === "ready", ...(h.models && { models: [...h.models] }) };
      });
      return { ...node, online, roots: [...node.roots], harnesses,
        ...this.settingsReports.get(node.id),
        ...(capabilities?.length && { capabilities: [...capabilities] }),
        ...(online && this.browserStates.has(node.id) && { browser: this.browserStates.get(node.id)! }),
        ...(inventory.length && { plugins: inventory }),
        ...(sources !== undefined && { sources: nodeSources(record, online, day, this.services.localTime) }) };
    });
  }
  all() { return this.main().commit(tx => this.list(tx), context); }
  private online(id: string) { return this.peers.get(id)?.open() === true; }
  private unavailableRunner(node: ListedNode, harness?: HarnessId) {
    const none = node.lastSeen !== null && hasNoHarnesses(node);
    const reason = harness ? `${node.name} 没有 ${harness}${none ? "（这台没有编程代理）" : ""}`
      : `${node.name} 没有${none ? "" : "可用的"}编程代理`;
    const plugins = callablePlugins(node);
    if (!plugins.length) return reason;
    const action = this.services.leasing ? "用 enable_tool 启用" : "在 Alter 任务中使用";
    return reason + "。它有插件：" + plugins.map(({ name, tools }) => `${name}（${tools.join("、")}）`).join("、") +
      (node.online ? "，" : "，节点当前离线，上线后可") + action;
  }
  async restorePlugins() {
    const records = await this.main().commit(async tx => (await tx.doc(Nodes, this.main().id)).records
      .filter(node => (node.plugins ?? node.nativeAdapters)?.length)
      .map(node => ({ id: node.id, name: node.name, plugins: JSON.stringify((node.plugins ?? node.nativeAdapters)!.map(
        ({ id, name, enabled, state, detail, tools }) => ({ id, name, enabled, state, detail, tools }))) })), context);
    for (const { id, name, plugins } of records) await this.plugins.update(id, name, undefined, JSON.parse(plugins));
  }
  subscribeSources(listener: () => void) {
    this.sourceListeners.add(listener);
    return () => { this.sourceListeners.delete(listener); };
  }
  private reportSources() { for (const listener of this.sourceListeners) listener(); }
  async setSourceEnabled(id: string, enabled: boolean) {
    const source = await this.main().commit(async tx => {
      for (const node of (await tx.doc(Nodes, this.main().id)).records) {
        const online = this.online(node.id), day = this.services.date();
        const existing = nodeSources(node, online, day, this.services.localTime).find(source => source.id === id);
        if (!existing) continue;
        const disabled = new Set(node.disabledSources);
        const explicitlyEnabled = new Set(node.enabledSources);
        if (enabled) {
          disabled.delete(existing.sourceId);
          explicitlyEnabled.add(existing.sourceId);
        } else {
          disabled.add(existing.sourceId);
          explicitlyEnabled.delete(existing.sourceId);
        }
        node.disabledSources = [...disabled];
        node.enabledSources = [...explicitlyEnabled];
        return { ...existing, enabled };
      }
    }, context);
    if (source) this.reportSources();
    return source;
  }
  async uploadAttachment(id: string, input: Parameters<AttachmentStore["receive"]>[0]): Promise<NodeAttachment> {
    await this.main().commit(async tx => {
      const node = (await tx.doc(Nodes, this.main().id)).records.find(node => node.id === id);
      if (!node) throw new NodeRpcError(401, "Unauthorized node");
      if (!(node.plugins ?? node.nativeAdapters)?.some(plugin => plugin.id === input.source)) throw new NodeRpcError(404, "节点未声明此插件");
    }, context);
    const attachmentId = randomUUID();
    const file = await this.services.attachments.receive(input, file => this.main().commit(async tx => {
      if (!(await tx.doc(Nodes, this.main().id)).records.some(node => node.id === id))
        throw new NodeRpcError(401, "Unauthorized node");
      const doc = await tx.doc(NodeAttachments, attachmentKey(id, input.source, attachmentId), null);
      doc.file = file;
    }, context));
    const { path, ...metadata } = file;
    return { id: attachmentId, ...metadata };
  }
  private async recentTasks(tx: Tx) {
    const at = this.now();
    return Object.values((await tx.doc(Tasks, this.main().id)).byId)
      .filter(task => task.runner && task.createdAt >= at - usageWindow && task.createdAt <= at);
  }
  private mostUsed<T extends { id: string; name: string }>(nodes: T[], tasks: TaskRecord[]) {
    const byNode = usage(tasks, runner => runner.node);
    return nodes.toSorted((a, b) => compareUse(byNode.get(a.id), byNode.get(b.id)) || a.name.localeCompare(b.name, "zh-CN"))[0];
  }
  async selectRunner(tx: Tx, requested: Partial<Pick<NodeRunner, "node" | "harness" | "session">>): Promise<{ runner: NodeRunner } | { error: string }> {
    const nodes = await this.list(tx);
    const history = await this.recentTasks(tx);
    const eligible = (node: typeof nodes[number]) => node.harnesses.some(h => h.state === "ready" && (!requested.harness || h.id === requested.harness));
    const needsSetup = (candidates: typeof nodes) => {
      for (const candidate of candidates) {
        const h = candidate.harnesses.find(h => h.id === requested.harness && h.state === "needs_setup");
        if (h) return candidate.name + " 的 " + h.id + " 需要配置：" + (h.reason ?? h.detail ?? "请先完成登录和模型配置");
      }
    };
    let node, reason;
    if (requested.node) {
      node = findNode(nodes, requested.node);
      if (!node) return { error: "找不到电脑 " + requested.node };
      reason = "按指定电脑选择";
    } else {
      const computers = nodes.filter(n => !n.cloud);
      const online = computers.filter(n => n.online && n.harnesses.length > 0);
      node = this.mostUsed(online.filter(eligible), history);
      reason = "按最常用在线电脑选择";
      if (!node && online.length) return { error: needsSetup(online) ?? (requested.harness
        ? "没有在线的电脑提供 " + requested.harness : "没有在线的电脑提供可用的编程代理") };
      if (!node) {
        node = this.mostUsed(nodes.filter(n => n.cloud && n.online && eligible(n)), history);
        reason = computers.some(n => n.online) ? "落到云端节点（在线个人节点未提供编程代理）" : "落到云端节点（你的电脑都不在线）";
      }
      if (!node) {
        const cloud = nodes.filter(n => n.cloud && n.online);
        node = this.mostUsed(computers.filter(eligible), history);
        if (!node) return { error: needsSetup([...cloud, ...computers]) ?? (cloud.length
          ? "在线云端节点没有可用的" + (requested.harness ? " " + requested.harness : "编程代理")
          : computers.length ? "没有电脑提供可用的" + (requested.harness ? " " + requested.harness : "编程代理")
          : "还没有连接任何电脑，无法派到电脑上；可以不带 runner 在 Alter 里做") };
        reason = "按最常用离线电脑选择";
      }
    }
    const byHarness = usage(history, runner => runner.node === node.id && runner.picked === "explicit" ? runner.harness : undefined);
    const harness = requested.harness ?? node.harnesses.filter(h => h.state === "ready").map(h => h.id)
      .sort((a, b) => compareUse(byHarness.get(a), byHarness.get(b)) || harnessPriority(a) - harnessPriority(b))[0];
    // An explicitly addressed node can queue a task before its first inventory arrives.
    const awaitingInventory = !node.online && node.lastSeen === null && !!requested.node && !!requested.harness;
    if (!harness || (!eligible(node) && !awaitingInventory)) return { error: needsSetup([node]) ??
      this.unavailableRunner(node, requested.harness) };
    return { runner: { node: node.id, harness, reason, picked: requested.harness ? "explicit" : "auto",
      ...(requested.session && { session: requested.session }) } };
  }
  async selectBrowser(tx: Tx, target?: string, tool?: string, egoOffersTool = true) {
    const nodes = await this.list(tx);
    const offers = (node: typeof nodes[number]) => !node.browser || !isPlaywrightBackend(node.browser.backend)
      ? egoOffersTool
      : tool === undefined || node.browser.tools.some(t => browserToolName(t.name) === tool);
    if (target !== undefined) {
      const node = nodes.find(n => n.id === target) ?? nodes.find(n => n.name === target);
      if (!node) throw new Error("找不到电脑 " + target);
      if (!node.online) throw new Error(node.name + " 不在线，无法使用浏览器");
      if (!node.capabilities?.includes("browser")) throw new Error(node.name + " 没有提供浏览器");
      if (!offers(node)) throw new Error(node.name + " 的浏览器后端没有提供 " + tool);
      return node;
    }
    return this.mostUsed(nodes.filter(n => n.online && n.capabilities?.includes("browser") && offers(n)), await this.recentTasks(tx));
  }
  callBrowser(id: string, operation: BrowserOperation, timeoutMs: number, signal?: AbortSignal) {
    const peer = this.peers.get(id);
    if (!peer?.open()) throw new Error("电脑不在线，无法使用浏览器");
    if (!this.advertised.get(id)?.includes("browser")) throw new Error("这台电脑没有提供浏览器");
    const state = this.browserStates.get(id);
    if (operation.command === "manage" || operation.command === "read_output" || (operation.command === "mcp"
      ? !state || !isPlaywrightBackend(state.backend) || state.revision !== operation.revision
      : isPlaywrightBackend(state?.backend))) throw new Error("电脑上的浏览器后端已变更");
    return this.browser.call(peer, operation, timeoutMs, signal);
  }
  async readBrowserOutput(target: string, path: string, signal?: AbortSignal) {
    const nodes = await this.all();
    const node = nodes.find(n => n.id === target) ?? nodes.find(n => n.name === target);
    if (!node) throw new Error("找不到电脑 " + target);
    const peer = this.peers.get(node.id);
    if (!peer?.open()) throw new Error(node.name + " 不在线，无法读取文件。");
    if (!this.advertised.get(node.id)?.includes(browserFilesCapability))
      throw new Error(node.name + " 不支持读取浏览器文件，请更新节点。");
    const output = await this.browser.call(peer, { command: "read_output", path }, 60_000, signal);
    const content = Buffer.from(output, "base64");
    if (content.length > browserFileMaxBytes || content.toString("base64") !== output) throw new Error("电脑返回的浏览器文件无效。");
    return localAttachment(path, content);
  }
  async selectBrowserSetup(tx: Tx, target: string) {
    return this.browserSetupNode(await this.list(tx), target);
  }
  private browserSetupNode(nodes: Awaited<ReturnType<NodeHub["list"]>>, target: string) {
    const node = nodes.find(n => n.id === target) ?? nodes.find(n => n.name === target);
    if (!node) throw new NodeRpcError(404, "找不到电脑 " + target);
    if (!node.online || node.cloud || !node.browser) throw new NodeRpcError(409, "电脑不在线，或节点不支持浏览器配置");
    return node;
  }
  private browserOverride(node: { id: string; name: string }) {
    const values = this.settings?.nodeOverrides ?? {};
    return [node.id, node.name].find(key => Object.hasOwn(values, key) && values[key]?.browser);
  }

  reconcileBrowserOverrides() {
    if (!this.settings || !this.browserStates.size ||
        !Object.keys(this.settings.nodeOverrides).length && ![...this.browserStates.values()].some(state => state.override)) return;
    void this.all().then(nodes => {
      for (const node of nodes) {
        const state = this.browserStates.get(node.id);
        if (!node.online || state?.override === undefined || this.browserUpdates.has(node.id)) continue;
        const key = this.browserOverride(node);
        const selection = key ? this.settings!.nodeOverrides[key]?.browser ?? null : null;
        const peer = this.peers.get(node.id);
        if (selection?.backend === "profile" && (!peer || !this.browserProfilePeers.has(peer))) continue;
        if (selection ? state.override && state.backend === selection.backend && state.browser === selection.browser : !state.override)
          continue;
        const desired = JSON.stringify(selection);
        const previous = this.browserRetry.get(node.id);
        if (previous?.key === desired && previous.after > Date.now()) continue;
        const work = this.sendBrowserRequest(node.id, { action: "set_override", selection }).then(() => {
          this.browserRetry.delete(node.id);
        }, error => {
          this.browserRetry.set(node.id, { key: desired, after: Date.now() + 15_000 });
          console.warn("Could not apply browser override for node " + node.id, error.message);
        }).finally(() => { if (this.browserUpdates.get(node.id) === work) this.browserUpdates.delete(node.id); });
        this.browserUpdates.set(node.id, work);
      }
    }).catch(error => console.warn("Could not reconcile browser overrides", error));
  }

  async manageBrowser(target: string, request: BrowserRequest, signal?: AbortSignal, origin: "api" | "tool" = "api") {
    const node = this.browserSetupNode(await this.all(), target);
    const selection = browserSelection(request);
    if (!selection || !this.settings) return this.sendBrowserRequest(node.id, request, signal);
    const previous = this.browserUpdates.get(node.id);
    const work = (async () => {
      await previous?.catch(() => {});
      const key = this.browserOverride(node);
      const expected = key && this.settings!.nodeOverrides[key]?.browser;
      if (!key || !expected) return this.sendBrowserRequest(node.id, request, signal);
      if (origin === "tool") throw new NodeRpcError(409, "此节点由 user.yaml 覆盖，请通过设置页或用户审批后的 YAML 修改来切换后端。");
      if (this.browserStates.get(node.id)?.override === undefined)
        throw new NodeRpcError(409, "节点需要更新才能应用 YAML 浏览器覆盖。");
      const result = await this.sendBrowserRequest(node.id, { action: "set_override", selection,
        ...(request.action === "configure" && { extensionToken: request.extensionToken }) }, signal);
      this.settings!.patchNodeBrowser(key, selection, expected);
      return result;
    })();
    this.browserUpdates.set(node.id, work);
    try { return await work; }
    finally {
      if (this.browserUpdates.get(node.id) === work) this.browserUpdates.delete(node.id);
      this.reconcileBrowserOverrides();
    }
  }

  private async sendBrowserRequest(id: string, request: BrowserRequest, signal?: AbortSignal) {
    const peer = this.peers.get(id);
    if (!peer?.open()) throw new NodeRpcError(409, "电脑不在线");
    if ("extensionToken" in request && request.extensionToken !== undefined && !this.browserTokenWriters.has(peer))
      throw new NodeRpcError(409, "节点不支持写入扩展令牌，请更新节点并使用 HTTPS 或本机回环连接。");
    const selection = request.action === "set_override" ? request.selection : browserSelection(request);
    if (selection?.backend === "profile" && !this.browserProfilePeers.has(peer))
      throw new NodeRpcError(409, "节点需要更新才能使用独立配置。");
    const mayInstall = request.action === "install" || isPlaywrightBackend(selection?.backend);
    try {
      const raw = await this.browser.call(peer, { command: "manage", request }, mayInstall ? 300_000 : 60_000, signal);
      return JSON.parse(raw) as BrowserDetection;
    } catch (error) {
      const message = error instanceof Error ? error.message : "浏览器配置请求失败";
      throw new NodeRpcError(message.includes("超时") ? 504 : 502, message);
    }
  }
  async sessions(target: string, harness: HarnessId, cwd?: string, limit?: number) {
    const nodes = await this.all();
    const node = findNode(nodes, target);
    const agent = node?.harnesses.find(h => h.id === harness);
    const reported = node?.lastSeen != null;
    if (!isBuiltinHarness(harness) && !agent)
      throw new NodeRpcError(400, node && reported ? this.unavailableRunner(node, harness) : "Invalid harness");
    if (!node) throw new NodeRpcError(404, "Unknown node: " + target);
    if (reported && (!agent || agent.state === "missing"))
      throw new NodeRpcError(409, this.unavailableRunner(node, harness));
    const peer = this.peers.get(node.id);
    if (!peer?.open()) throw new NodeRpcError(503, "电脑不在线");
    if (!agent?.sessions)
      throw new NodeRpcError(409, harness + " 不支持列出已有会话");

    const requestId = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await new Promise<SessionsResult>((resolve, reject) => {
        timer = setTimeout(() => reject(new NodeRpcError(504, "查询已有会话超时")), 25_000);
        this.pendingSessions.set(requestId, { peer, harness, resolve });
        peer.send({ type: "sessions.list", requestId, harness, ...(cwd && { cwd }), ...(limit !== undefined && { limit }) });
      });
      if (result.error !== undefined) throw new NodeRpcError(502, result.error);
      return result.sessions.map(session => ({ ...session, inRoots: session.inRoots ?? true }));
    } finally {
      clearTimeout(timer);
      this.pendingSessions.delete(requestId);
    }
  }
  async readSession(id: string, harness: HarnessId, sessionId: string, options: Pick<SessionsRead, "since" | "limit"> = {}) {
    const node = (await this.all()).find(n => n.id === id);
    if (!node) throw new NodeRpcError(404, "Unknown node: " + id);
    const peer = this.peers.get(id);
    if (!peer?.open()) throw new NodeRpcError(503, "电脑不在线");
    if (!node.capabilities?.includes(sessionsReadCapability)) throw new NodeRpcError(409, "节点版本不支持读取会话，请更新节点");
    if (!node.harnesses.some(h => h.id === harness && h.state !== "missing" && h.sessions))
      throw new NodeRpcError(409, harness + " 不支持读取已有会话");

    const requestId = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await new Promise<SessionsReadResult>((resolve, reject) => {
        timer = setTimeout(() => reject(new NodeRpcError(504, "读取已有会话超时")), 25_000);
        this.pendingReads.set(requestId, { peer, harness, chunks: [], size: 0, resolve, reject });
        peer.send({ type: "sessions.read", requestId, harness, sessionId, ...options });
      });
      if (result.error !== undefined) throw new NodeRpcError(502, result.error);
      return { items: result.items, cwd: result.cwd, inRoots: result.inRoots ?? true };
    } finally {
      clearTimeout(timer);
      this.pendingReads.delete(requestId);
    }
  }

  subscribeSettings(listener: () => void) {
    this.settingsListeners.add(listener);
    return () => { this.settingsListeners.delete(listener); };
  }

  async applySettings(id: string, change: SettingsChange) {
    const exists = await this.main().commit(async tx => (await tx.doc(Nodes, this.main().id)).records.some(node => node.id === id), context);
    if (!exists) throw new NodeRpcError(404, "找不到这台节点");
    const peer = this.peers.get(id);
    if (!peer?.open()) throw new NodeRpcError(409, "节点离线");
    const report = this.settingsReports.get(id);
    if (!report) throw new NodeRpcError(409, "节点尚未上报设置");
    const item = report.settings.groups.flatMap(group => group.items).find(item => item.id === change.item);
    if (!item) throw new NodeRpcError(400, "找不到此设置项");
    if (change.action !== undefined) {
      const action = item.actions?.find(action => action.id === change.action);
      if (!action) throw new NodeRpcError(400, "找不到此设置动作");
      if (action.local) throw new NodeRpcError(400, "此动作只能在节点本机执行");
    } else if (item.control?.type !== (typeof change.value === "boolean" ? "toggle" : "text")) {
      throw new NodeRpcError(400, "设置值与控件类型不匹配");
    }

    const seq = ++this.settingsSeq;
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await new Promise<SettingsResult>((resolve, reject) => {
        timer = setTimeout(() => reject(new NodeRpcError(504, "等待节点设置结果超时")), 10_000);
        this.pendingSettings.set(seq, { peer, resolve, reject });
        peer.send({ ...change, type: "settings.apply", seq });
      });
      if (!result.ok) throw new NodeRpcError(422, result.error ?? "节点未能应用设置");
    } finally {
      clearTimeout(timer);
      this.pendingSettings.delete(seq);
    }
  }

  private disconnectRequests(peer: NodePeer) {
    for (const read of this.pendingReads.values()) {
      if (read.peer === peer) read.reject(new NodeRpcError(503, "电脑已断线"));
    }
    for (const pending of this.pendingSettings.values()) {
      if (pending.peer === peer) pending.reject(new NodeRpcError(409, "节点连接已断开，无法确认设置结果"));
    }
  }
  async prompt(tx: Tx) {
    const nodes = await this.list(tx);
    if (!nodes.length) return "";
    const inventory = nodes.map(n => ({ name: n.name, online: n.online, ...(n.cloud && { cloud: true }),
      harnesses: n.harnesses.filter(h => h.available).map(h => ({ id: h.id, sessions: !!h.sessions })), roots: n.roots, plugins: pluginInventory(n),
    }));
    return "\n我的电脑（节点资料）" + JSON.stringify(inventory) + "。" +
      (this.services.leasing && nodes.some(n => n.plugins?.length) ? "使用节点插件时，用 enable_tool 启用，capability 填工具名或能力目录中的 ID。" : "") +
      "需要写代码、改文件或使用节点上的编程代理时，可以用 dispatch_task 的 runner 派单。自动选择时只有电脑都离线才会用云端节点；回执里的位置和理由应告知用户。派给离线电脑的任务会排队；结束后报告自动送回，不用轮询 task_status。" +
      "sessions 表示支持已有会话，dsh 是 DeepSeek Harness，pi 是内置 pi。用户要求接着在 opencode、dsh 等代理里的对话做时，先用 node_sessions 找到对应会话，再将 sessionId 填入 dispatch_task 的 runner.session；这时 brief 会原样发进那个会话，要写成用户本人在原界面里会说的话，不要写“继续这个对话、向它提问”之类的转述。新任务默认开启新会话。";
  }

  async status(tx: Tx) {
    return (await this.list(tx)).map(node => ({
      id: node.id, name: node.name, online: node.online, cloud: !!node.cloud,
      harnesses: node.harnesses.map(({ id, state, reason, detail, version, models, model }) => ({
        id, state, reason: reason ?? detail, version, models, model,
      })),
      ...(node.lastSeen !== null && hasNoHarnesses(node) && { reason: "这台没有编程代理" }),
      plugins: pluginInventory(node),
      ...(this.services.leasing && node.online && callablePlugins(node).length && { pluginHint: "用 enable_tool 启用插件工具" }),
    }));
  }

  create(name: string, cloud = false) {
    return this.main().commit(async tx => {
      const { records } = await tx.doc(Nodes, this.main().id);
      if (records.some(n => n.name === name || n.id === name)) return;
      const secret = randomBytes(32).toString("base64url");
      const id = randomUUID();
      records.push({ id, name, hash: hash(secret).toString("hex"), harnesses: [], roots: [], platform: null, createdAt: this.now(), lastSeen: null,
        ...(cloud && { cloud: true }) });
      return { id, token: this.userId + "." + secret };
    }, context);
  }
  async authenticate(token: string) {
    const parsed = parseNodeToken(token);
    if (parsed?.userId !== this.userId) return;
    const digest = hash(parsed.secret);
    return this.main().commit(async tx => (await tx.doc(Nodes, this.main().id)).records
      .find(n => timingSafeEqual(Buffer.from(n.hash, "hex"), digest))?.id, context);
  }
  revoke(id: string) {
    return this.serial(async () => {
      const main = this.main();
      const removed = await main.commit(async tx => {
        const { records } = await tx.doc(Nodes, main.id);
        const index = records.findIndex(n => n.id === id);
        if (index < 0) return false;
        records.splice(index, 1);
        return true;
      }, context);
      // One commit per task: a report submits a wake, and a transaction cannot read the timeline after writing to it.
      const open = (task: { runner?: { node?: string }; status: string }) =>
        task.runner?.node === id && (task.status === "running" || task.status === "queued");
      const stranded = removed ? await main.commit(async tx =>
        Object.entries((await tx.doc(Tasks, main.id)).byId).filter(([, task]) => open(task)).map(([taskId]) => taskId), context) : [];
      for (const taskId of stranded) {
        await main.commit(async tx => {
          const task = (await tx.doc(Tasks, main.id)).byId[taskId];
          if (task && open(task)) await endNodeTask(tx, main, taskId, task, this.now(), "failed", { summary: "节点已吊销", refs: [] }, "failure");
        }, context);
      }
      this.settingsReports.delete(id);
      const peer = this.peers.get(id);
      if (peer) { peer.close(); await this.detach(id, peer, true); }
      else if (removed) {
        await this.plugins.update(id, "");
        this.reportSources();
      }
      return removed;
    });
  }
  private async detach(id: string, peer: NodePeer, revoked = false) {
    this.plugins.disconnect(peer);
    this.browser.disconnect(peer);
    this.disconnectRequests(peer);
    this.advertised.delete(id);
    this.browserStates.delete(id);
    this.browserRetry.delete(id);
    this.peers.delete(id);
    const label = this.labels.get(id) ?? "";
    this.labels.delete(id);
    await this.plugins.update(id, label, undefined, revoked ? undefined : this.plugins.inventory(id));
    this.reportSources();
    await this.reportBrowser();
  }
  disconnect(id: string, peer: NodePeer) {
    this.browser.disconnect(peer);
    return this.serial(async () => {
      if (this.peers.get(id) === peer) await this.detach(id, peer);
    });
  }
  private async touch(tx: Tx, id: string) {
    const node = (await tx.doc(Nodes, this.main().id)).records.find(n => n.id === id);
    if (node) node.lastSeen = this.now();
  }
  send(id: string, message: HubMessage) {
    const peer = this.peers.get(id);
    if (peer?.open()) peer.send(message);
  }

  hello(id: string, peer: NodePeer, hello: Hello) {
    return this.serial(async () => {
      const main = this.main();
      const remote = new Map(hello.tasks.map(t => [t.taskId, t]));
      const ended = new Set(hello.tasks.filter(t => t.state === "ended").map(t => t.taskId));
      const { label, cloud, replies } = await main.commit(async tx => {
        const node = (await tx.doc(Nodes, main.id)).records.find(n => n.id === id);
        if (!node || (node.deviceId && node.deviceId !== hello.nodeId)) throw new PairingError("Invalid pairing");
        if (node.deviceId && node.name !== hello.name) node.name = hello.name;
        Object.assign(node, { deviceId: hello.nodeId, platform: hello.platform, harnesses: hello.harnesses, roots: hello.roots, lastSeen: this.now() });
        node.plugins = (hello.plugins ?? []) as StoredPlugin[];
        delete node.nativeAdapters;
        delete node.adapterIds;
        if (hello.sources) node.sources = hello.sources.map(({ id, name, adapterId, defaultEnabled }) =>
          ({ id, name, adapterId, ...(defaultEnabled === false && { defaultEnabled }) }));
        else delete node.sources;
        if (hello.ghVersion) node.ghVersion = hello.ghVersion;
        else delete node.ghVersion;
        if (hello.cloud) node.cloud = true;
        const ackSeq: Record<string, number> = {};
        const answers: HubMessage[] = [];
        const tasks = { ...(await tx.doc(Tasks, main.id)).byId };
        for (const taskId of remote.keys()) {
          if (Object.hasOwn(tasks, taskId)) continue;
          const task = await findTask(tx, main.id, taskId);
          if (task) tasks[taskId] = task;
        }
        for (const [taskId, task] of Object.entries(tasks)) {
          if (task.runner?.node !== id) continue;
          if (hello.platform === "android") {
            if (task.status === "running" || task.status === "queued")
              await endNodeTask(tx, main, taskId, task, this.now(), "failed", { summary: "安卓节点没有编程代理，无法执行任务", refs: [] }, "failure");
            continue;
          }
          const run = (await tx.doc(NodeRuns, task.conversationId)).byId[taskId]!;
          const announced = remote.get(taskId);
          if (announced) {
            if (announced.lastSeq < run.ackSeq) throw new Error("Node sequence is behind the acknowledged cursor");
            if (task.status === "queued") {
              task.status = "running";
              task.startedAt ??= this.now();
            }
            ackSeq[taskId] = run.ackSeq;
            if (task.status === "running" && announced.state === "running") for (const { answer } of Object.values(run.approvals)) {
              if (answer) answers.push({ ...answer });
            }
          } else if (task.status === "running") {
            if (run.ackSeq === 0 && !run.stopping) {
              task.status = "queued";
              delete task.startedAt;
              for (const m of run.messages) delete m.sent;
            } else await endNodeTask(tx, main, taskId, task, this.now(), "interrupted", { summary: "重连后节点已无此任务", refs: [] }, "failure");
          }
        }
        return { label: node.name, cloud: node.cloud,
          replies: [{ type: "welcome", ...(hello.plugins && { pluginReports: true }), ...(!node.cloud && hello.browser && {
            browserRpc: true, ...(hello.browserProfile && { browserProfile: true }),
          }), userId: this.userId, nodeId: node.id, protocol: protocolVersion, ackSeq,
          ...(hello.sources && { sourceAckSeq: node.sourceAckSeq ?? 0 }) }, ...answers] satisfies HubMessage[] };
      }, context);
      if (!peer.open()) return;
      const previous = this.peers.get(id);
      if (previous) { this.plugins.disconnect(previous); this.browser.disconnect(previous); this.disconnectRequests(previous); previous.close(); }
      this.peers.set(id, peer);
      this.advertised.set(id, [...new Set(hello.capabilities)].filter(cap => cap !== "roots.add" && (!cloud || cap !== "browser")));
      this.browserStates.delete(id);
      this.browserRetry.delete(id);
      if (hello.browser && !cloud) {
        this.setBrowserState(id, hello.browser);
        if (hello.browserTokenWrite) this.browserTokenWriters.add(peer);
        if (hello.browserProfile) this.browserProfilePeers.add(peer);
      }
      this.labels.set(id, label);
      this.sentStops.set(peer, new Set());
      for (const msg of replies) peer.send(msg);
      if (hello.platform === "android" && hello.capabilities?.includes("notifications.sync")) {
        this.nativePeers.add(peer);
        peer.send({ type: "notifications.sync", items: this.nativeNotices.filter(n => (n.expiresAt ?? n.at + 120_000) > this.now()) });
      }
      this.reconcileBrowserOverrides();
      await this.plugins.update(id, label, peer, hello.plugins);
      this.reportSources();
      await this.reportBrowser();
      if (hello.platform !== "android") await this.drain(id, ended);
    });
  }

  flush(id: string) { return this.serial(() => this.drain(id)); }
  private async drain(id: string, ended?: Set<string>) {
    const peer = this.peers.get(id);
    if (!peer?.open()) return;
    const main = this.main();
    const messages = await main.commit(async tx => {
      const out: { message: HubMessage; steeringId?: string }[] = [];
      if ((await tx.doc(Nodes, main.id)).records.find(node => node.id === id)?.platform === "android") return out;
      const tasks = Object.entries((await tx.doc(Tasks, main.id)).byId).sort((a, b) => a[1].createdAt - b[1].createdAt);
      for (const [taskId, task] of tasks) {
        if (ended?.has(taskId) || task.runner?.node !== id || (task.status !== "queued" && task.status !== "running")) continue;
        const run = (await tx.doc(NodeRuns, task.conversationId)).byId[taskId]!;
        if (task.status === "queued") {
          out.push({ message: { ...run.start } });
          task.status = "running";
          task.startedAt ??= this.now();
        }
        for (const m of run.messages) if (!m.sent) {
          out.push({ message: { type: "task.message", taskId, text: m.text }, steeringId: m.id });
        }
        if (run.stopping && !this.sentStops.get(peer)?.has(taskId)) out.push({ message: { type: "task.stop", taskId } });
      }
      return out;
    }, context);
    const sent: { taskId: string; id: string }[] = [];
    for (const { message, steeringId } of messages) {
      if (!peer.open()) break;
      peer.send(message);
      if (message.type === "task.stop") this.sentStops.get(peer)?.add(message.taskId);
      if (message.type === "task.message" && steeringId) sent.push({ taskId: message.taskId, id: steeringId });
    }
    if (sent.length) await main.commit(async tx => {
      const tasks = (await tx.doc(Tasks, main.id)).byId;
      for (const { taskId, id } of sent) {
        const run = (await tx.doc(NodeRuns, tasks[taskId]!.conversationId)).byId[taskId]!;
        const m = run.messages.find(m => m.id === id);
        if (m) m.sent = true;
      }
    }, context);
  }

  receive(id: string, peer: NodePeer, msg: Exclude<NodeMessage, Hello | PhoneAudioEvent>) {
    return this.serial(async () => {
      if (this.peers.get(id) !== peer) throw new Error("Stale connection");
      if (msg.type === "settings.state") {
        const groups = msg.settings.groups.map(group => ({
          ...group, scope: group.scope ?? "anywhere",
          items: group.items.filter(item => item.id !== "workspace.add" && item.id !== "hit.source"),
        }));
        this.settingsReports.set(id, { settings: { groups }, settingsAt: this.now() });
        for (const listener of this.settingsListeners) listener();
        return;
      }
      if (msg.type === "settings.result") {
        const pending = this.pendingSettings.get(msg.seq);
        if (pending?.peer === peer) pending.resolve(msg);
        return;
      }
      const main = this.main();
      if (msg.type === "plugins.state") {
        await main.commit(async tx => {
          const node = (await tx.doc(Nodes, main.id)).records.find(node => node.id === id)!;
          node.plugins = msg.plugins as StoredPlugin[];
          node.lastSeen = this.now();
        }, context);
        return this.plugins.update(id, this.labels.get(id)!, peer, msg.plugins);
      }
      if (msg.type === "tool.result") return this.plugins.receive(peer, msg);
      if (msg.type === "source.event") {
        const reply = await main.commit(async tx => {
          const node = (await tx.doc(Nodes, main.id)).records.find(node => node.id === id)!;
          const at = node.lastSeen = this.now();
          return acceptSourceEvent(tx, main, node, msg, at, this.services.date(at), this.services.receiveEvent);
        }, context);
        if (peer.open()) peer.send(reply);
        if (reply.type === "source.ack" && !reply.error) this.reportSources();
        return;
      }
      if (msg.type === "browser.state") {
        if (this.browserStates.has(id)) {
          this.setBrowserState(id, msg.browser);
          await this.reportBrowser();
        }
        return;
      }
      if (msg.type === "browser.result") return this.browser.receive(peer, msg);
      if (msg.type === "sessions.result") {
        const pending = this.pendingSessions.get(msg.requestId);
        if (pending?.peer === peer && pending.harness === msg.harness) pending.resolve(msg);
        return;
      }
      if (msg.type === "sessions.read.chunk" || msg.type === "sessions.read.result") {
        const pending = this.pendingReads.get(msg.requestId);
        if (pending?.peer !== peer || pending.harness !== msg.harness) return;
        if (msg.type === "sessions.read.chunk") {
          pending.size += Buffer.byteLength(msg.data);
          if (pending.size <= sessionTranscriptMaxBytes) pending.chunks.push(msg.data);
          else pending.reject(new NodeRpcError(502, "会话记录超过 64 MiB，请缩小查询范围"));
        } else if (!pending.chunks.length || msg.error !== undefined) pending.resolve(msg);
        else {
          try {
            const items = JSON.parse(pending.chunks.join(""));
            if (!Array.isArray(items) || !items.every(isTranscriptItem)) throw new Error();
            pending.resolve({ ...msg, items });
          } catch { pending.reject(new NodeRpcError(502, "节点返回无效的会话记录")); }
        }
        return;
      }
      if (msg.type === "pong") return main.commit(tx => this.touch(tx, id), context);
      const replies = await main.commit(async tx => {
        const task = await findTask(tx, main.id, msg.taskId);
        if (task?.runner?.node !== id) throw new Error("Unknown node task");
        const run = (await tx.doc(NodeRuns, task.conversationId)).byId[msg.taskId]!;
        const answers: HubMessage[] = [];
        if (msg.seq > run.ackSeq + 1) throw new Error("Sequence gap");
        const fresh = msg.seq === run.ackSeq + 1;
        if (fresh && task.status !== "running") throw new Error("Inactive node task");
        if (msg.type === "approval.request") {
          const key = "request-" + msg.requestId;
          const existing = run.approvals[key];
          if (existing?.answer) answers.push({ ...existing.answer });
          else if (fresh && !existing) {
            run.approvals[key] = {};
            await this.requestApproval(tx, task, msg);
          }
        } else if (fresh && msg.type === "task.event" && msg.nativeSessionId) {
          task.nativeSessionId = msg.nativeSessionId;
          if (msg.cwd) task.cwd = msg.cwd;
        } else if (fresh && msg.type === "task.event" && msg.artifacts) {
          run.artifacts = [...(run.artifacts ?? []), ...msg.artifacts];
        } else if (fresh && msg.type === "task.event") {
          const { at, kind, text = "", tool = "", isError = false } = msg;
          const data: JsonObject = kind === "tool_call" ? { kind, at, tool, arguments: (msg.args ?? null) as JsonValue }
            : kind === "tool_result" ? { kind, at, tool, text, isError }
            : { kind: kind === "text" ? "assistant" : kind, at, text };
          await tx.appendEntry(task.conversationId, { kind: "alter.node-event", data });
          if (kind === "text") run.latestText = text.slice(-300);
          if (kind === "tool_call") run.latestTool = { name: tool, arguments: JSON.stringify(msg.args ?? null).slice(0, 200) };
        } else if (fresh && msg.type === "task.end") {
          if (msg.nativeSessionId) task.nativeSessionId = msg.nativeSessionId;
          if (msg.cwd) task.cwd = msg.cwd;
          await endNodeTask(tx, main, msg.taskId, task, this.now(), msg.status, msg.report, msg.reportSource);
        }
        if (fresh) run.ackSeq = msg.seq;
        await this.touch(tx, id);
        return [{ type: "ack", taskId: msg.taskId, seq: run.ackSeq }, ...answers] satisfies HubMessage[];
      }, context);
      if (msg.type === "task.end") this.sentStops.get(peer)?.delete(msg.taskId);
      for (const m of replies) if (peer.open()) peer.send(m);
    });
  }
  // Also drains tasks created by a schedule or recovered after a hub restart.
  readonly worker = defineTask<string, { phase: "dispatch" }, null>({
    name: "alter.node-dispatch", version: 1, initial: () => ({ phase: "dispatch" }),
    phases: { dispatch: async ({ input }, api, ctx) => {
      await this.flush(input);
      await api.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
    } },
    abort: (_, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
}

export const nodeSessionsTool = (nodes: NodeHub) => defineTool({
  name: "node_sessions", description: "查询指定节点上编程代理的已有会话，需代理支持会话列表。按更新时间倒序，updatedAt 为 Unix 毫秒。",
  parameters: obj({ node: str({ minLength: 1 }), harness: harnessSchema, cwd: opt(str({ minLength: 1 })) }), replay: "safe",
  async execute({ node, harness, cwd }) {
    try { return reply(JSON.stringify(await nodes.sessions(node, harness, cwd))); }
    catch (error) {
      if (error instanceof NodeRpcError) return reply(error.message, true);
      throw error;
    }
  },
});

export const nodeStatusTool = (nodes: NodeHub) => defineTool({
  name: "node_status", description: "查看节点是否在线、是否为云端节点、插件工具，以及执行器的就绪状态、原因、版本、可选模型和固定模型。",
  parameters: obj({}), replay: "safe",
  async execute(_, api, ctx) {
    return reply(JSON.stringify(await api.commit(tx => nodes.status(tx), ctx)));
  },
});
