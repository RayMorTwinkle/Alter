import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDocFamily } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
  parseNodeToken, protocolVersion, desktopPluginVersion,
  type ApprovalRequest, type BrowserOperation, type BrowserRequest, type HarnessId, type Hello,
  type HubMessage, type NativeNotification, type NodeAttachment, type NodeMessage, type NodePluginReport,
  type NodePluginToolReport, type StreamEvent, type SessionsRead, type SettingsChange,
} from "@alter/node-protocol";
import type { Attachment, AttachmentStore } from "./attachments.ts";
import type { ExternalEvent } from "./capabilities.ts";
import { findTask } from "./history.ts";
import { NodeBrowserHub } from "./node-browser-hub.ts";
import type { NodeBinding } from "./node-bindings.ts";
import { type createHostAI } from "./host-ai.ts";
import { checkGrant, checkStorage, forgetGrants, grantLedger, initializeGrants, listGrants, nodeApplicant, setGrant, type Applicant } from "./host-grants.ts";
import { NodePlugins } from "./node-plugins.ts";
import { buildNodesPrompt, buildNodesStatus, findNode, mostUsedNode, selectNodeRunner, unavailableRunnerMessage, usageWindow } from "./node-selection.ts";
import { NodeRpcError, NodeSessionsRpc, NodeSettingsHub } from "./node-sessions-hub.ts";
import { prepareSource, acceptSourceEvent, nodeSources, offlineMessage, type NodeSourceState } from "./node-sources.ts";
import { harnessSchema, NodeRuns, type NodeRunner } from "./node-state.ts";
import { pluginNotifications, expireOngoingNotifications, finishOngoingNotifications, selectNativeNotifications, type Notification } from "./notifications.ts";
import { context, conversationDoc, defineTask, defineTool, reply, type Conversation, type JsonObject, type Tx } from "./runtime.ts";
import type { openSettings } from "./settings.ts";
import { Tasks, type TaskRecord } from "./state.ts";
import { endNodeTask } from "./tasks.ts";

type StoredPlugin = Omit<NodePluginReport, "tools"> & {
  tools: (Omit<NodePluginToolReport, "inputSchema"> & { inputSchema?: JsonObject })[];
};
type NodeRecord = NodeSourceState & Pick<Hello, "name" | "harnesses" | "roots" | "cloud"> & {
  id: string; hash: string; deviceId?: string; platform: Hello["platform"] | null; createdAt: number; lastSeen: number | null;
  plugins?: StoredPlugin[];
};
const Nodes = conversationDoc<{ records: NodeRecord[] }>("paired-nodes", () => ({ records: [] }));
const NodeAttachments = defineDocFamily<{ file?: Attachment }, null>({ kind: "alter.node-attachment", version: 1,
  family: true, scope: "session", initial: () => ({}), checkpointWhen: () => false });
const attachmentKey = (node: string, adapter: string, id: string) => JSON.stringify([node, adapter, id]);
const hash = (secret: string) => createHash("sha256").update(secret).digest();

export class PairingError extends Error {}
export { NodeRpcError };
export type NodePeer = { send(message: HubMessage): void; close(): void; open(): boolean };
type RequestApproval = (tx: Tx, task: TaskRecord, message: ApprovalRequest) => Promise<void>;
type NodeServices = {
  ai(): ReturnType<typeof createHostAI>;
  brainApplicants(): Applicant[];
  date: (at?: number) => string; localTime: (at: number) => string;
  receiveEvent: (tx: Tx, event: ExternalEvent) => Promise<void>; attachments: AttachmentStore; leasing: boolean;
};

export class NodeHub {
  readonly userId = process.env.ALTER_USER_ID?.trim() || "admin";
  readonly plugins: NodePlugins;
  private peers = new Map<string, NodePeer>();
  private readonly desktopVersions = new WeakMap<NodePeer, number>();
  private readonly nativePeers = new WeakSet<NodePeer>();
  private nativeNotices: NativeNotification[] = [];
  private readonly sessionsRpc = new NodeSessionsRpc();
  private readonly settingsHub = new NodeSettingsHub();
  private readonly browserHub = new NodeBrowserHub();
  private sentStops = new WeakMap<NodePeer, Set<string>>();
  private advertised = new Map<string, string[]>();
  private labels = new Map<string, string>();
  private sourceListeners = new Set<() => void>();
  private tail = Promise.resolve();
  private main: () => Conversation;
  private now: () => number;
  private requestApproval: RequestApproval;
  private settings?: Pick<ReturnType<typeof openSettings>, "nodeOverrides" | "patchNodeBrowser">;
  private readonly services: NodeServices;

  constructor(
    main: () => Conversation,
    now: () => number,
    requestApproval: RequestApproval,
    replace: ConstructorParameters<typeof NodePlugins>[0],
    settings: Pick<ReturnType<typeof openSettings>, "nodeOverrides" | "patchNodeBrowser">,
    services: NodeServices,
  ) {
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

  private readonly bindings = new Map<string, NodeBinding>();
  bindPlugin(id: string, binding: NodeBinding) {
    if (this.bindings.has(id)) throw new Error("Duplicate node binding " + id);
    this.bindings.set(id, binding);
    return () => { if (this.bindings.get(id) === binding) this.bindings.delete(id); };
  }

  private applicant(id: string, plugin: Parameters<typeof nodeApplicant>[1]) {
    return nodeApplicant(id, plugin, this.bindings.get(plugin.id));
  }

  async applicants(tx: Tx) {
    const { records } = await tx.doc(Nodes, this.main().id);
    return [...this.services.brainApplicants(), ...records.flatMap(n => (n.plugins ?? []).map(p => this.applicant(n.id, p)))];
  }

  async initializeGrants(tx: Tx) {
    await initializeGrants(tx, await this.applicants(tx), this.now());
  }

  grants() {
    return this.main().commit(async tx => listGrants(tx, await this.applicants(tx)), context);
  }

  grantLedger(before: number, limit: number, thread?: string) {
    return this.main().commit(tx => grantLedger(tx, before, limit, thread), context);
  }

  private streamRevocations = new Set<(id: string) => void>();
  onStreamRevoked(fn: (id: string) => void) {
    this.streamRevocations.add(fn);
    return () => this.streamRevocations.delete(fn);
  }

  async setGrant(id: string, capability: string, granted: boolean) {
    const found = await this.main().commit(async tx => {
      if (!await setGrant(tx, await this.applicants(tx), id, capability, granted, this.now())) return false;
      if (!granted && capability === "notify.live")
        await finishOngoingNotifications(tx, n => n.source === (n.nodeId ? `node-${id}-${n.nodeId}` : `plugin-${id}`));
      return true;
    }, context);
    if (found && !granted) this.services.ai().abortCalls(id, capability);
    if (found && !granted && capability === "stream") for (const stop of this.streamRevocations) stop(id);
    return found;
  }

  async forgetGrants(id: string) {
    await this.main().commit(async tx => {
      await forgetGrants(tx, id, this.now());
      await this.services.ai().forget(tx, id);
      await finishOngoingNotifications(tx, n => n.source === "plugin-" + id);
    }, context);
    this.services.ai().abortCalls(id);
    for (const stop of this.streamRevocations) stop(id);
  }

  // Brain-side processors bind to the authenticated device stored with the source event.
  pluginAI(nodeId: string, pluginId: string) {
    return this.services.ai().bind(pluginId, nodeId);
  }

  pluginNotifications(nodeId: string, pluginId: string) {
    return pluginNotifications(pluginId, () => this.now(), work => this.main().commit(work, context),
      async tx => (await this.applicants(tx)).find(p => p.nodeId === nodeId && p.id === pluginId), nodeId);
  }

  get runSpeech() { return this.services.ai().runSpeech; }

  authorizeStorage(pluginId: string, nodeId: string | null, capability: "records" | "schedule") {
    return this.main().commit(async tx => {
      const applicant = (await this.applicants(tx)).find(p => p.enabled && p.id === pluginId && (!nodeId || p.nodeId === nodeId));
      return checkStorage(tx, pluginId, capability, nodeId, this.now(), applicant);
    }, context);
  }

  authorizeStream(nodeId: string, pluginId: string, unavailable?: string) {
    return this.main().commit(async tx => {
      const node = (await tx.doc(Nodes, this.main().id)).records.find(n => n.id === nodeId);
      const plugin = node?.plugins?.find(p => p.id === pluginId);
      return checkGrant(tx, pluginId, "stream", nodeId, this.now(), plugin && this.applicant(nodeId, plugin), unavailable);
    }, context);
  }

  dismissStreamNotifications(nodeId: string, pluginId: string, streamId: string) {
    return this.main().commit(tx => finishOngoingNotifications(tx, notice =>
      notice.actions?.some(action => action.type === "stream" && !action.keepOpen && !action.disabled &&
        action.stream.nodeId === nodeId && action.stream.pluginId === pluginId && action.stream.streamId === streamId) === true
    ), context);
  }

  expireOngoingNotifications() { return this.main().commit(tx => expireOngoingNotifications(tx, this.now()), context); }
  publishNotifications(items: Notification[]) {
    this.nativeNotices = selectNativeNotifications(items, this.now());
    for (const peer of this.peers.values()) {
      if (this.nativePeers.has(peer) && peer.open()) peer.send({ type: "notifications.sync", items: this.nativeNotices });
    }
    return this.nativeNotices;
  }

  streamPeer(id: string, pluginId: string, stream: string) {
    const peer = this.peers.get(id);
    const plugin = this.plugins.inventory(id).find(p => p.id === pluginId && p.enabled &&
      (p.state === "ok" || p.state === "error"));
    const declaration = plugin?.streams?.find(s => s.id === stream);
    if (peer?.open() && declaration) return { peer, declaration };
  }

  async invokePluginTool(id: string, pluginId: string, toolName: string, args: unknown, caller?: "user") {
    const node = (await this.all()).find(node => node.id === id);
    if (!node) throw new NodeRpcError(404, "找不到此节点");
    if (!node.online) throw new NodeRpcError(409, "状态：节点离线，请等设备上线后重试。");
    const adapter = this.bindings.get(pluginId)?.tools.find(t => t.name === toolName);
    try {
      const result = await this.plugins.invokeTool(id, pluginId, toolName, args, { ...adapter, caller: caller ?? adapter?.caller ?? "user" });
      if (result.isError) {
        let message = result.content ?? "状态：读取失败";
        try { message = JSON.parse(message).message ?? message; } catch { /* Plain text receipt. */ }
        throw new Error(message);
      }
      const output = result.content ?? "";
      if (adapter && !await adapter.validOutput(output)) throw new Error("节点返回无效结果，请核对设备状态，勿自动重试。");
      return { output, attachmentIds: result.attachmentIds ?? [] };
    } catch (error) {
      if (error instanceof NodeRpcError) throw error;
      const message = error instanceof Error && error.message || "节点请求失败";
      throw new NodeRpcError(502, message + (adapter?.errorSuffix ?? ""));
    }
  }

  /** Nodes that run the node half of this plugin, including offline ones with their last report. */
  async pluginNodes(pluginId: string) {
    return (await this.all()).flatMap(({ id, name, platform, online }) => {
      const plugin = this.plugins.inventory(id).find(p => p.id === pluginId);
      if (!plugin?.service) return [];
      const { enabled, state, detail, service: { revision, capabilities } } = plugin;
      return [{ id, name, platform, online, enabled, state, ...(detail !== undefined && { detail }), revision, capabilities }];
    });
  }

  /** The computer used most in the last 30 days. */
  async preferred<T extends { id: string; name: string }>(tx: Tx, nodes: T[]) { return mostUsedNode(nodes, await this.recentTasks(tx)); }

  browserState(id: string) { return this.browserHub.state(id); }
  subscribeBrowser(fn: () => void | Promise<void>) { return this.browserHub.subscribe(fn); }
  async selectBrowser(tx: Tx, target?: string, tool?: string, egoOffersTool = true) {
    return this.browserHub.selectBrowser(await this.list(tx), () => this.recentTasks(tx), target, tool, egoOffersTool);
  }
  callBrowser(id: string, operation: BrowserOperation, timeoutMs: number, signal?: AbortSignal) {
    return this.browserHub.callBrowser(id, this.peers.get(id), this.advertised.get(id), operation, timeoutMs, signal);
  }
  async readBrowserOutput(target: string, path: string, signal?: AbortSignal) {
    return this.browserHub.readBrowserOutput(await this.all(), id => this.peers.get(id), id => this.advertised.get(id), target, path, signal);
  }
  async selectBrowserSetup(tx: Tx, target: string) {
    return this.browserHub.setupNode(await this.list(tx), target);
  }
  reconcileBrowserOverrides() {
    this.browserHub.reconcileOverrides(() => this.all(), id => this.peers.get(id), this.settings);
  }
  manageBrowser(target: string, request: BrowserRequest, signal?: AbortSignal, origin: "api" | "tool" = "api") {
    return this.browserHub.manage(() => this.all(), id => this.peers.get(id), this.settings, target, request, signal, origin);
  }

  async sessions(target: string, harness: HarnessId, cwd?: string, limit?: number) {
    const nodes = await this.all();
    const node = findNode(nodes, target);
    return this.sessionsRpc.list(
      node, target, harness, node ? this.peers.get(node.id) : undefined,
      (n, h) => unavailableRunnerMessage(nodes.find(x => x.id === n.id)!, this.services.leasing, h),
      cwd, limit,
    );
  }
  async readSession(id: string, harness: HarnessId, sessionId: string, options: Pick<SessionsRead, "since" | "limit"> = {}) {
    const node = (await this.all()).find(n => n.id === id);
    return this.sessionsRpc.read(node, id, harness, sessionId, this.peers.get(id), options);
  }

  subscribeSettings(listener: () => void) { return this.settingsHub.subscribe(listener); }
  async applySettings(id: string, change: SettingsChange) {
    const exists = await this.main().commit(async tx => (await tx.doc(Nodes, this.main().id)).records.some(node => node.id === id), context);
    return this.settingsHub.apply(id, exists, this.peers.get(id), change);
  }

  async list(tx: Tx) {
    const { records } = await tx.doc(Nodes, this.main().id);
    const day = this.services.date();
    return records.map(record => {
      const { hash: _h, deviceId: _d, plugins: _p, sourceAckSeq: _a, disabledSources: _ds, enabledSources: _es, sourceStats: _ss, sourceErrors: _se, sources, ...node } = record;
      const online = this.online(node.id);
      const inventory = this.plugins.inventory(node.id);
      const version = online ? this.desktopVersions.get(this.peers.get(node.id)!) : undefined;
      const capabilities = online ? this.advertised.get(node.id) : undefined;
      const harnesses = node.harnesses.map(h => ({ ...h, ...(h.models && { models: [...h.models] }) }));
      return {
        ...(version !== undefined && { desktopPlugins: {
          version, required: desktopPluginVersion, upgradeRequired: version < desktopPluginVersion,
        } }),
        ...node, online, roots: [...node.roots], harnesses,
        ...this.settingsHub.get(node.id),
        ...(capabilities?.length && { capabilities: [...capabilities] }),
        ...(online && this.browserHub.has(node.id) && { browser: this.browserHub.state(node.id)! }),
        // Service details belong to the plugin's Brain half.
        ...(inventory.length && { plugins: inventory.map(({ service: _, ...plugin }) => plugin) }),
        ...(sources !== undefined && { sources: nodeSources(record, online, day, this.services.localTime) }),
      };
    });
  }
  all() { return this.main().commit(tx => this.list(tx), context); }
  private online(id: string) { return this.peers.get(id)?.open() === true; }

  async restorePlugins() {
    const records = await this.main().commit(async tx => (await tx.doc(Nodes, this.main().id)).records
      .filter(node => node.plugins?.length)
      .map(node => ({
        id: node.id, name: node.name,
        plugins: JSON.stringify(node.plugins),
      })), context);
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
        if (enabled) { disabled.delete(existing.sourceId); explicitlyEnabled.add(existing.sourceId); }
        else { disabled.add(existing.sourceId); explicitlyEnabled.delete(existing.sourceId); }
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
      if (!node.plugins?.some(plugin => plugin.id === input.source)) throw new NodeRpcError(404, "节点未声明此插件");
    }, context);
    const attachmentId = randomUUID();
    const file = await this.services.attachments.receive(input, file => this.main().commit(async tx => {
      if (!(await tx.doc(Nodes, this.main().id)).records.some(node => node.id === id))
        throw new NodeRpcError(401, "Unauthorized node");
      const doc = await tx.doc(NodeAttachments, attachmentKey(id, input.source, attachmentId), null);
      doc.file = file;
    }, context));
    const { path: _p, ...metadata } = file;
    return { id: attachmentId, ...metadata };
  }

  private async recentTasks(tx: Tx) {
    const at = this.now();
    return Object.values((await tx.doc(Tasks, this.main().id)).byId)
      .filter(task => task.runner && task.createdAt >= at - usageWindow && task.createdAt <= at);
  }

  async selectRunner(tx: Tx, requested: Partial<Pick<NodeRunner, "node" | "harness" | "session">>) {
    return selectNodeRunner(await this.list(tx), await this.recentTasks(tx), this.services.leasing, requested);
  }
  async prompt(tx: Tx) { return buildNodesPrompt(await this.list(tx), this.services.leasing); }
  async status(tx: Tx) { return buildNodesStatus(await this.list(tx), this.services.leasing); }

  create(name: string, cloud = false) {
    return this.main().commit(async tx => {
      const { records } = await tx.doc(Nodes, this.main().id);
      if (records.some(n => n.name === name || n.id === name)) return;
      const secret = randomBytes(32).toString("base64url");
      const id = randomUUID();
      records.push({
        id, name, hash: hash(secret).toString("hex"), harnesses: [], roots: [], platform: null,
        createdAt: this.now(), lastSeen: null, ...(cloud && { cloud: true }),
      });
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
      this.settingsHub.delete(id);
      const peer = this.peers.get(id);
      if (peer) { peer.close(); await this.detach(id, peer, true); }
      else if (removed) {
        await this.plugins.update(id, "");
        this.reportSources();
      }
      return removed;
    });
  }

  private disconnectPeer(peer: NodePeer) {
    this.plugins.disconnect(peer);
    this.browserHub.disconnect(peer);
    this.sessionsRpc.disconnect(peer);
    this.settingsHub.disconnect(peer);
  }

  private async detach(id: string, peer: NodePeer, revoked = false) {
    this.disconnectPeer(peer);
    this.browserHub.detach(id, peer);
    this.advertised.delete(id);
    this.peers.delete(id);
    const label = this.labels.get(id) ?? "";
    this.labels.delete(id);
    await this.plugins.update(id, label, undefined, revoked ? undefined : this.plugins.inventory(id));
    this.reportSources();
    await this.browserHub.report();
  }

  disconnect(id: string, peer: NodePeer) {
    this.browserHub.disconnect(peer);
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
      const { label, cloud, replies, version, plugins } = await main.commit(async tx => {
        const node = (await tx.doc(Nodes, main.id)).records.find(n => n.id === id);
        if (!node || (node.deviceId && node.deviceId !== hello.nodeId)) throw new PairingError("Invalid pairing");
        if (node.deviceId && node.name !== hello.name) node.name = hello.name;
        Object.assign(node, { deviceId: hello.nodeId, platform: hello.platform, harnesses: hello.harnesses, roots: hello.roots, lastSeen: this.now() });
        const desktop = hello.platform !== "android" && !node.cloud && !hello.cloud;
        const version = desktop ? hello.desktopPluginVersion ?? 0 : undefined;
        const plugins = version !== undefined && version < desktopPluginVersion ? [] : hello.plugins;
        node.plugins = (plugins ?? []) as StoredPlugin[];
        await initializeGrants(tx, node.plugins.map(p => this.applicant(id, p)), this.now());
        if (hello.sources) node.sources = hello.sources.map(({ id, name, adapterId, defaultEnabled }) =>
          ({ id, name, adapterId, ...(defaultEnabled === false && { defaultEnabled }) }));
        else delete node.sources;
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
            if (task.status === "queued") { task.status = "running"; task.startedAt ??= this.now(); }
            ackSeq[taskId] = run.ackSeq;
            if (task.status === "running" && announced.state === "running") {
              for (const { answer } of Object.values(run.approvals)) if (answer) answers.push({ ...answer });
            }
          } else if (task.status === "running") {
            if (run.ackSeq === 0 && !run.stopping) {
              task.status = "queued";
              delete task.startedAt;
              for (const m of run.messages) delete m.sent;
            } else await endNodeTask(tx, main, taskId, task, this.now(), "interrupted", { summary: "重连后节点已无此任务", refs: [] }, "failure");
          }
        }
        return {
          label: node.name, cloud: node.cloud, version, plugins,
          replies: [{
            type: "welcome",
            ...(desktop && { requiredDesktopPluginVersion: desktopPluginVersion }),
            ...(!node.cloud && hello.browser && { browserRpc: true }),
            userId: this.userId, nodeId: node.id, protocol: protocolVersion, ackSeq,
            ...(hello.sources && { sourceAckSeq: node.sourceAckSeq ?? 0 }),
          }, ...answers] satisfies HubMessage[],
        };
      }, context);
      if (!peer.open()) return;
      const previous = this.peers.get(id);
      if (previous) { this.disconnectPeer(previous); previous.close(); }
      if (version !== undefined) this.desktopVersions.set(peer, version);
      this.peers.set(id, peer);
      this.advertised.set(id, [...new Set(hello.capabilities)].filter(cap => !cloud || cap !== "browser"));
      this.browserHub.onHello(id, peer, hello, cloud, this.advertised);
      this.labels.set(id, label);
      this.sentStops.set(peer, new Set());
      for (const msg of replies) peer.send(msg);
      if (hello.platform === "android" && hello.capabilities?.includes("notifications.sync")) {
        this.nativePeers.add(peer);
        peer.send({ type: "notifications.sync", items: this.nativeNotices.filter(n => (n.expiresAt ?? n.at + 120_000) > this.now()) });
      }
      this.reconcileBrowserOverrides();
      await this.plugins.update(id, label, peer, plugins);
      this.reportSources();
      await this.browserHub.report();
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
        for (const m of run.messages) if (!m.sent) out.push({ message: { type: "task.message", taskId, text: m.text }, steeringId: m.id });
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

  private readonly sourceTails = new Map<string, Promise<void>>();
  private async source(id: string, peer: NodePeer, msg: Extract<NodeMessage, { type: "source.event" }>) {
    const main = this.main(), at = this.now();
    const current = async (tx: Tx) => {
      const node = (await tx.doc(Nodes, main.id)).records.find(n => n.id === id);
      if (!node || this.peers.get(id) !== peer) throw new Error("Stale connection");
      return node;
    };
    const decision = await main.commit(async tx => prepareSource(tx, await current(tx), msg, this.bindings), context);
    if (decision.execute && decision.handler) {
      for (let attempt = 0; attempt < 2; attempt++) {
        delete decision.failure;
        const signal = AbortSignal.timeout(10_000);
        try {
          const result = await Promise.race([
            decision.handler.handle(id, structuredClone(msg), at, signal),
            new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
          ]);
          if (result !== "triage" && result !== "consume") decision.failure = "invalid";
          else decision.result = result;
        } catch (error) {
          const code = error instanceof Error && "code" in error ? String(error.code) : "";
          decision.failure = signal.aborted ? "timeout" : ["invalid", "revoked", "quota", "timeout", "upstream"].includes(code) ? code : "unavailable";
        }
        if (!decision.failure || !["timeout", "unavailable", "upstream"].includes(decision.failure)) break;
      }
    }
    const reply = await main.commit(async tx => {
      const node = await current(tx);
      node.lastSeen = this.now();
      return acceptSourceEvent(tx, main, node, msg, at, this.services.date(at), decision, this.services.receiveEvent);
    }, context);
    if (peer.open()) peer.send(reply);
    if (reply.type === "source.ack") this.reportSources();
  }

  receive(id: string, peer: NodePeer, msg: Exclude<NodeMessage, Hello | StreamEvent>) {
    if (msg.type === "source.event") {
      const work = (this.sourceTails.get(id) ?? Promise.resolve()).catch(() => {}).then(() => this.source(id, peer, msg));
      this.sourceTails.set(id, work);
      return work.finally(() => { if (this.sourceTails.get(id) === work) this.sourceTails.delete(id); });
    }
    return this.serial(async () => {
      if (this.peers.get(id) !== peer) throw new Error("Stale connection");
      if (msg.type === "settings.state") return this.settingsHub.onState(id, msg.settings, this.now());
      if (msg.type === "settings.result") return this.settingsHub.onResult(peer, msg);
      const main = this.main();
      if (msg.type === "plugins.state") {
        const version = this.desktopVersions.get(peer);
        if (version !== undefined && version < desktopPluginVersion) return;
        const previous = await main.commit(async tx => {
          const node = (await tx.doc(Nodes, main.id)).records.find(node => node.id === id)!;
          const previous = (node.plugins ?? []).map(plugin => ({
            id: plugin.id, capabilities: this.applicant(id, plugin).declarations.map(d => d.capability),
          }));
          node.plugins = msg.plugins as StoredPlugin[];
          await initializeGrants(tx, node.plugins.map(p => this.applicant(id, p)), this.now());
          node.lastSeen = this.now();
          return previous;
        }, context);
        for (const plugin of previous) {
          const next = msg.plugins.find(p => p.id === plugin.id);
          const allowed = next?.enabled ? this.applicant(id, next).declarations : [];
          for (const capability of plugin.capabilities)
            if (!allowed.some(d => d.capability === capability)) this.services.ai().abortCalls(plugin.id, capability, id);
        }
        return this.plugins.update(id, this.labels.get(id)!, peer, msg.plugins);
      }
      if (msg.type === "tool.chunk") return this.plugins.receiveChunk(peer, msg);
      if (msg.type === "tool.result") return this.plugins.receive(peer, msg);
      if (msg.type === "browser.state") return this.browserHub.onState(id, msg.browser, this.advertised);
      if (msg.type === "browser.result") return this.browserHub.receive(peer, msg);
      if (msg.type === "sessions.result") return this.sessionsRpc.receiveListResult(peer, msg);
      if (msg.type === "sessions.read.chunk" || msg.type === "sessions.read.result") return this.sessionsRpc.receiveReadMessage(peer, msg);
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
    phases: {
      dispatch: async ({ input }, api, ctx) => {
        await this.flush(input);
        await api.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
      },
    },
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
