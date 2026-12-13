import {
  browserFileMaxBytes, browserFilesCapability, browserSelection, browserToolName, isPlaywrightBackend,
  type BrowserDetection, type BrowserOperation, type BrowserRequest, type BrowserResult, type BrowserState, type Hello,
} from "@alter/node-protocol";
import { localAttachment } from "./attachments.ts";
import { NodeBrowser } from "./node-browser.ts";
import { mostUsedNode } from "./node-selection.ts";
import { NodeRpcError, type RpcPeer } from "./node-sessions-hub.ts";
import type { openSettings } from "./settings.ts";
import type { TaskRecord } from "./state.ts";

type BrowserSettings = Pick<ReturnType<typeof openSettings>, "nodeOverrides" | "patchNodeBrowser">;
type BrowserNodeInfo = {
  id: string; name: string; online: boolean; cloud?: boolean;
  capabilities?: string[]; browser?: BrowserState;
};

export class NodeBrowserHub {
  private readonly rpc = new NodeBrowser();
  private readonly tokenWriters = new WeakSet<RpcPeer>();
  private readonly profilePeers = new WeakSet<RpcPeer>();
  private readonly states = new Map<string, BrowserState>();
  private readonly updates = new Map<string, Promise<unknown>>();
  private readonly retry = new Map<string, { key: string; after: number }>();
  private readonly listeners = new Set<() => void | Promise<void>>();

  state(id: string) { return this.states.get(id); }
  has(id: string) { return this.states.has(id); }

  subscribe(fn: () => void | Promise<void>) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  async report() {
    await Promise.allSettled([...this.listeners].map(async listener => listener()));
  }

  setState(id: string, state: BrowserState, advertised: Map<string, string[]>) {
    this.states.set(id, state);
    const caps = (advertised.get(id) ?? []).filter(cap => cap !== "browser");
    if (state.available && state.backend !== "off") caps.push("browser");
    advertised.set(id, caps);
  }

  onHello(id: string, peer: RpcPeer, hello: Hello, cloud: boolean | undefined, advertised: Map<string, string[]>) {
    this.states.delete(id);
    this.retry.delete(id);
    if (hello.browser && !cloud) {
      this.setState(id, hello.browser, advertised);
      if (hello.browserTokenWrite) this.tokenWriters.add(peer);
      if (hello.browserProfile) this.profilePeers.add(peer);
    }
  }

  async onState(id: string, browser: BrowserState, advertised: Map<string, string[]>) {
    if (!this.states.has(id)) return;
    this.setState(id, browser, advertised);
    await this.report();
  }

  receive(peer: RpcPeer, msg: BrowserResult) {
    this.rpc.receive(peer, msg);
  }

  disconnect(peer: RpcPeer) {
    this.rpc.disconnect(peer);
  }

  detach(id: string, peer: RpcPeer) {
    this.rpc.disconnect(peer);
    this.states.delete(id);
    this.retry.delete(id);
  }

  async selectBrowser<T extends BrowserNodeInfo>(nodes: T[], recentTasks: () => Promise<TaskRecord[]>, target?: string, tool?: string, egoOffersTool = true) {
    const offers = (node: T) => !node.browser || !isPlaywrightBackend(node.browser.backend)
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
    return mostUsedNode(nodes.filter(n => n.online && n.capabilities?.includes("browser") && offers(n)), await recentTasks());
  }

  callBrowser(id: string, peer: RpcPeer | undefined, advertised: string[] | undefined, operation: BrowserOperation, timeoutMs: number, signal?: AbortSignal) {
    if (!peer?.open()) throw new Error("电脑不在线，无法使用浏览器");
    if (!advertised?.includes("browser")) throw new Error("这台电脑没有提供浏览器");
    const state = this.states.get(id);
    if (operation.command === "manage" || operation.command === "read_output" || (operation.command === "mcp"
      ? !state || !isPlaywrightBackend(state.backend) || state.revision !== operation.revision
      : isPlaywrightBackend(state?.backend))) throw new Error("电脑上的浏览器后端已变更");
    return this.rpc.call(peer, operation, timeoutMs, signal);
  }

  async readBrowserOutput(
    nodes: BrowserNodeInfo[],
    peerFor: (id: string) => RpcPeer | undefined,
    advertisedFor: (id: string) => string[] | undefined,
    target: string,
    path: string,
    signal?: AbortSignal,
  ) {
    const node = nodes.find(n => n.id === target) ?? nodes.find(n => n.name === target);
    if (!node) throw new Error("找不到电脑 " + target);
    const peer = peerFor(node.id);
    if (!peer?.open()) throw new Error(node.name + " 不在线，无法读取文件。");
    if (!advertisedFor(node.id)?.includes(browserFilesCapability))
      throw new Error(node.name + " 不支持读取浏览器文件，请更新节点。");
    const output = await this.rpc.call(peer, { command: "read_output", path }, 60_000, signal);
    const content = Buffer.from(output, "base64");
    if (content.length > browserFileMaxBytes || content.toString("base64") !== output)
      throw new Error("电脑返回的浏览器文件无效。");
    return localAttachment(path, content);
  }

  setupNode<T extends BrowserNodeInfo>(nodes: T[], target: string) {
    const node = nodes.find(n => n.id === target) ?? nodes.find(n => n.name === target);
    if (!node) throw new NodeRpcError(404, "找不到电脑 " + target);
    if (!node.online || node.cloud || !node.browser) throw new NodeRpcError(409, "电脑不在线，或节点不支持浏览器配置");
    return node;
  }

  private overrideKey(settings: BrowserSettings | undefined, node: { id: string; name: string }) {
    const values = settings?.nodeOverrides ?? {};
    return [node.id, node.name].find(key => Object.hasOwn(values, key) && values[key]?.browser);
  }

  reconcileOverrides(allNodes: () => Promise<BrowserNodeInfo[]>, peerFor: (id: string) => RpcPeer | undefined, settings?: BrowserSettings) {
    if (!settings || !this.states.size ||
        !Object.keys(settings.nodeOverrides).length && ![...this.states.values()].some(state => state.override)) return;
    void allNodes().then(nodes => {
      for (const node of nodes) {
        const state = this.states.get(node.id);
        if (!node.online || state?.override === undefined || this.updates.has(node.id)) continue;
        const key = this.overrideKey(settings, node);
        const selection = key ? settings.nodeOverrides[key]?.browser ?? null : null;
        const peer = peerFor(node.id);
        if (selection?.backend === "profile" && (!peer || !this.profilePeers.has(peer))) continue;
        if (selection ? state.override && state.backend === selection.backend && state.browser === selection.browser : !state.override)
          continue;
        const desired = JSON.stringify(selection);
        const previous = this.retry.get(node.id);
        if (previous?.key === desired && previous.after > Date.now()) continue;
        const work = this.sendRequest(peerFor(node.id), { action: "set_override", selection }).then(() => {
          this.retry.delete(node.id);
        }, error => {
          this.retry.set(node.id, { key: desired, after: Date.now() + 15_000 });
          console.warn("Could not apply browser override for node " + node.id, error.message);
        }).finally(() => { if (this.updates.get(node.id) === work) this.updates.delete(node.id); });
        this.updates.set(node.id, work);
      }
    }).catch(error => console.warn("Could not reconcile browser overrides", error));
  }

  async manage(
    allNodes: () => Promise<BrowserNodeInfo[]>,
    peerFor: (id: string) => RpcPeer | undefined,
    settings: BrowserSettings | undefined,
    target: string,
    request: BrowserRequest,
    signal?: AbortSignal,
    origin: "api" | "tool" = "api",
  ) {
    const node = this.setupNode(await allNodes(), target);
    const selection = browserSelection(request);
    if (!selection || !settings) return this.sendRequest(peerFor(node.id), request, signal);
    const previous = this.updates.get(node.id);
    const work = (async () => {
      await previous?.catch(() => {});
      const key = this.overrideKey(settings, node);
      const expected = key && settings.nodeOverrides[key]?.browser;
      if (!key || !expected) return this.sendRequest(peerFor(node.id), request, signal);
      if (origin === "tool") throw new NodeRpcError(409, "此节点由 user.yaml 覆盖，请通过设置页或用户审批后的 YAML 修改来切换后端。");
      if (this.states.get(node.id)?.override === undefined)
        throw new NodeRpcError(409, "节点需要更新才能应用 YAML 浏览器覆盖。");
      const result = await this.sendRequest(peerFor(node.id), {
        action: "set_override", selection,
        ...(request.action === "configure" && { extensionToken: request.extensionToken }),
      }, signal);
      settings.patchNodeBrowser(key, selection, expected);
      return result;
    })();
    this.updates.set(node.id, work);
    try { return await work; }
    finally {
      if (this.updates.get(node.id) === work) this.updates.delete(node.id);
      this.reconcileOverrides(allNodes, peerFor, settings);
    }
  }

  private async sendRequest(peer: RpcPeer | undefined, request: BrowserRequest, signal?: AbortSignal) {
    if (!peer?.open()) throw new NodeRpcError(409, "电脑不在线");
    if ("extensionToken" in request && request.extensionToken !== undefined && !this.tokenWriters.has(peer))
      throw new NodeRpcError(409, "节点不支持写入扩展令牌，请更新节点并使用 HTTPS 或本机回环连接。");
    const selection = request.action === "set_override" ? request.selection : browserSelection(request);
    if (selection?.backend === "profile" && !this.profilePeers.has(peer))
      throw new NodeRpcError(409, "节点需要更新才能使用独立配置。");
    const mayInstall = request.action === "install" || isPlaywrightBackend(selection?.backend);
    try {
      const raw = await this.rpc.call(peer, { command: "manage", request }, mayInstall ? 300_000 : 60_000, signal);
      return JSON.parse(raw) as BrowserDetection;
    } catch (error) {
      const message = error instanceof Error ? error.message : "浏览器配置请求失败";
      throw new NodeRpcError(message.includes("超时") ? 504 : 502, message);
    }
  }
}
