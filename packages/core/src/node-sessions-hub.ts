import { randomUUID } from "node:crypto";
import {
  isTranscriptItem, sessionsReadCapability, sessionTranscriptMaxBytes,
  type HarnessId, type HubMessage, type NodeSettings, type SessionsRead, type SessionsReadChunk, type SessionsReadResult,
  type SessionsResult, type SettingsChange, type SettingsResult,
} from "@alter/node-protocol";
import { isBuiltinHarness } from "./node-state.ts";

export class NodeRpcError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type RpcPeer = { send(message: HubMessage): void; close(): void; open(): boolean };

type SessionNodeInfo = {
  id: string;
  name: string;
  lastSeen: number | null;
  capabilities?: string[];
  harnesses: { id: HarnessId; state: string; sessions?: boolean }[];
};

export class NodeSessionsRpc {
  private pendingSessions = new Map<string, { peer: RpcPeer; harness: HarnessId; resolve: (result: SessionsResult) => void }>();
  private pendingReads = new Map<string, {
    peer: RpcPeer; harness: HarnessId; chunks: string[]; size: number;
    resolve: (result: SessionsReadResult) => void; reject: (error: Error) => void;
  }>();

  async list(
    node: SessionNodeInfo | undefined,
    target: string,
    harness: HarnessId,
    peer: RpcPeer | undefined,
    unavailableMessage: (node: SessionNodeInfo, harness: HarnessId) => string,
    cwd?: string,
    limit?: number,
  ) {
    const agent = node?.harnesses.find(h => h.id === harness);
    const reported = node?.lastSeen != null;
    if (!isBuiltinHarness(harness) && !agent)
      throw new NodeRpcError(400, node && reported ? unavailableMessage(node, harness) : "Invalid harness");
    if (!node) throw new NodeRpcError(404, "Unknown node: " + target);
    if (reported && (!agent || agent.state === "missing"))
      throw new NodeRpcError(409, unavailableMessage(node, harness));
    if (!peer?.open()) throw new NodeRpcError(503, "电脑不在线");
    if (!agent?.sessions) throw new NodeRpcError(409, harness + " 不支持列出已有会话");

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

  async read(
    node: SessionNodeInfo | undefined,
    id: string,
    harness: HarnessId,
    sessionId: string,
    peer: RpcPeer | undefined,
    options: Pick<SessionsRead, "since" | "limit"> = {},
  ) {
    if (!node) throw new NodeRpcError(404, "Unknown node: " + id);
    if (!peer?.open()) throw new NodeRpcError(503, "电脑不在线");
    if (!node.capabilities?.includes(sessionsReadCapability))
      throw new NodeRpcError(409, "节点版本不支持读取会话，请更新节点");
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

  receiveListResult(peer: RpcPeer, msg: SessionsResult) {
    const pending = this.pendingSessions.get(msg.requestId);
    if (pending?.peer === peer && pending.harness === msg.harness) pending.resolve(msg);
  }

  receiveReadMessage(peer: RpcPeer, msg: SessionsReadChunk | SessionsReadResult) {
    const pending = this.pendingReads.get(msg.requestId);
    if (pending?.peer !== peer || pending.harness !== msg.harness) return;
    if (msg.type === "sessions.read.chunk") {
      pending.size += Buffer.byteLength(msg.data);
      if (pending.size <= sessionTranscriptMaxBytes) pending.chunks.push(msg.data);
      else pending.reject(new NodeRpcError(502, "会话记录超过 64 MiB，请缩小查询范围"));
    } else if (!pending.chunks.length || msg.error !== undefined) {
      pending.resolve(msg);
    } else {
      try {
        const items = JSON.parse(pending.chunks.join(""));
        if (!Array.isArray(items) || !items.every(isTranscriptItem)) throw new Error();
        pending.resolve({ ...msg, items });
      } catch {
        pending.reject(new NodeRpcError(502, "节点返回无效的会话记录"));
      }
    }
  }

  disconnect(peer: RpcPeer) {
    for (const read of this.pendingReads.values()) {
      if (read.peer === peer) read.reject(new NodeRpcError(503, "电脑已断线"));
    }
  }
}

export class NodeSettingsHub {
  private reports = new Map<string, { settings: NodeSettings; settingsAt: number }>();
  private listeners = new Set<() => void>();
  private seq = 0;
  private pending = new Map<number, { peer: RpcPeer; resolve: (result: SettingsResult) => void; reject: (error: Error) => void }>();

  get(id: string) { return this.reports.get(id); }
  delete(id: string) { this.reports.delete(id); }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onState(id: string, settings: NodeSettings, at: number) {
    const groups = settings.groups.map(group => ({
      ...group,
      scope: group.scope ?? "anywhere",
      items: group.items.filter(item => item.id !== "workspace.add" && item.id !== "hit.source"),
    }));
    this.reports.set(id, { settings: { groups }, settingsAt: at });
    for (const listener of this.listeners) listener();
  }

  onResult(peer: RpcPeer, msg: SettingsResult) {
    const pending = this.pending.get(msg.seq);
    if (pending?.peer === peer) pending.resolve(msg);
  }

  async apply(id: string, exists: boolean, peer: RpcPeer | undefined, change: SettingsChange) {
    if (!exists) throw new NodeRpcError(404, "找不到这台节点");
    if (!peer?.open()) throw new NodeRpcError(409, "节点离线");
    const report = this.reports.get(id);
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

    const seq = ++this.seq;
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await new Promise<SettingsResult>((resolve, reject) => {
        timer = setTimeout(() => reject(new NodeRpcError(504, "等待节点设置结果超时")), 10_000);
        this.pending.set(seq, { peer, resolve, reject });
        peer.send({ ...change, type: "settings.apply", seq });
      });
      if (!result.ok) throw new NodeRpcError(422, result.error ?? "节点未能应用设置");
    } finally {
      clearTimeout(timer);
      this.pending.delete(seq);
    }
  }

  disconnect(peer: RpcPeer) {
    for (const pending of this.pending.values()) {
      if (pending.peer === peer) pending.reject(new NodeRpcError(409, "节点连接已断开，无法确认设置结果"));
    }
  }
}
