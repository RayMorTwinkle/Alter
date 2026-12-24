import { Notifications, addNotification } from "./notifications.ts";
import type { NodeBinding } from "./node-bindings.ts";
import type { GrantReport } from "./host-grants.ts";
import { createHash } from "node:crypto";
import { defineDocFamily } from "@earendil-works/pi-durable";
import type { Hello, NodeSource, SourceAck, SourceEvent, SourceSequenceError } from "@alter/node-protocol";
import { externalEventTitle, type ExternalEvent } from "./capabilities.ts";
import { appendEvent } from "./events.ts";
import type { Conversation, Tx } from "./runtime.ts";

export type NodeSourceState = {
  sources?: NodeSource[];
  sourceAckSeq?: number;
  disabledSources?: string[];
  enabledSources?: string[];
  sourceErrors?: Record<string, string>;
  sourceStats?: Record<string, { at: number; day: string; count: number }>;
};
const Receipts = defineDocFamily<{ received: boolean }, null>({ kind: "alter.node-source-item", version: 1, family: true,
  scope: "session", initial: () => ({ received: false }), checkpointWhen: () => false });
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const sourceKey = (node: string, source: string) => "node-source-" + digest(JSON.stringify([node, source]));

type OfflineNode = { name: string; lastSeen: number | null; platform?: Hello["platform"] | null };

function sourceEnabled(node: NodeSourceState, source: NodeSource) {
  return !node.disabledSources?.includes(source.id) &&
    (source.defaultEnabled !== false || node.enabledSources?.includes(source.id) === true);
}

export function nodeSources(node: NodeSourceState & OfflineNode & { id: string }, online: boolean, day: string,
  localTime: (at: number) => string) {
  return (node.sources ?? []).map(source => {
    const stats = node.sourceStats?.["source-" + source.id];
    const onlineDetail = online ? undefined : offlineMessage(node, localTime);
    return { id: sourceKey(node.id, source.id), sourceId: source.id, name: source.name, adapterId: source.adapterId, online,
      placement: { type: "node" as const, nodeId: node.id, nodeName: node.name }, lastSeen: node.lastSeen,
      enabled: sourceEnabled(node, source), template: "node" as const, intervalMinutes: null, params: {},
      status: { lastPollAt: stats?.at ?? 0, nextPollAt: null, todayCount: stats?.day === day ? stats.count : 0, error: onlineDetail ?? node.sourceErrors?.["source-" + source.id] ?? null } };
  });
}

export function offlineMessage(node: OfflineNode | undefined, localTime: (at: number) => string) {
  const device = node?.name ? `设备「${node.name}」` : "节点";
  const lastSeen = node?.lastSeen == null ? "未知" : localTime(node.lastSeen);
  const guidance = node?.platform === "android"
    ? "请等设备上线后重试。若一直离线，请检查设备上的 Alter 是否被系统关闭。"
    : "请等设备上线后重试。若一直离线，请检查设备上的 Alter 是否正在运行。";
  return `状态：${device}离线。上次在线时间：${lastSeen}。${guidance}`;
}

type SourceHandler = NodeBinding["sources"][number];
type Decision = { execute?: boolean; handler?: SourceHandler; result?: "consume" | "triage"; failure?: string };
type SourceNode = NodeSourceState & { id: string; plugins?: GrantReport[] };

export async function prepareSource(tx: Tx, node: SourceNode, msg: SourceEvent, bindings: ReadonlyMap<string, NodeBinding>): Promise<Decision> {
  if (msg.seq !== (node.sourceAckSeq ?? 0) + 1) return {};
  const source = node.sources?.find(s => s.id === msg.sourceId);
  if (!source) return {};
  const handler = bindings.get(source.adapterId)?.sources.find(s => s.sourceId === source.id);
  // An unmounted installation must never turn a private source into a generic feed.
  if (!handler) return bindings.has(source.adapterId) || source.adapterId.startsWith("ext-") ? { failure: "revoked" } : {};
  if (!sourceEnabled(node, source) && !handler.bypassDisabled) return { handler };
  const ref = sourceKey(node.id, source.id) + "/" + digest(msg.item.id);
  if ((await tx.doc(Receipts, ref, null)).received) return { handler };
  if (!node.plugins?.some(p => p.id === source.adapterId && p.enabled)) return { handler, failure: "revoked" };
  return { handler, execute: true };
}

export async function acceptSourceEvent(tx: Tx, main: Conversation, node: NodeSourceState & { id: string; plugins?: GrantReport[] },
  { seq, sourceId, at, item }: SourceEvent, receivedAt: number, day: string, decision: Decision,
  receive?: (tx: Tx, event: ExternalEvent) => Promise<void>): Promise<SourceAck | SourceSequenceError> {
  const cursor = node.sourceAckSeq ?? 0;
  if (seq > cursor + 1)
    return { type: "source.error", seq, expectedSeq: cursor + 1, code: "sequence_gap", message: "来源事件序号不连续" };
  if (seq <= cursor)
    return { type: "source.ack", seq: cursor, error: { code: "duplicate_sequence", message: "该序号已经确认" } };
  const source = node.sources?.find(source => source.id === sourceId);
  const ack: SourceAck = { type: "source.ack", seq };
  node.sourceAckSeq = seq;
  if (!source)
    return { ...ack, error: { code: "unknown_source", message: "节点未在 hello 中声明此来源" } };
  const { handler } = decision;
  if (!sourceEnabled(node, source) && !handler?.bypassDisabled)
    return { ...ack, error: { code: "source_disabled", message: "消息来源已停用" } };
  const key = sourceKey(node.id, sourceId);
  const ref = key + "/" + digest(item.id);
  const receipt = await tx.doc(Receipts, ref, null);
  if (receipt.received)
    return { ...ack, error: { code: "duplicate_item", message: "此来源的外部消息 ID 已接收" } };
  receipt.received = true;
  const statKey = "source-" + sourceId;
  if (handler || decision.failure) {
    if (decision.failure || !decision.result) {
      const message = decision.failure ?? "unavailable";
      const reasons: Record<string, string> = { timeout: "超时", revoked: "未授权", upstream: "上游出错", invalid: "格式错误", quota: "额度用尽" };
      const id = "source-failure-" + digest(key);
      const { entries } = await tx.doc(Notifications, main.id);
      const prior = entries.findIndex(n => n.id === id);
      if (prior >= 0) entries.splice(prior, 1);
      await addNotification(tx, { id, at: receivedAt, source: key, kind: "notify", status: "unread", level: "now",
        title: source.name + "：有消息未处理成功（" + (reasons[message] ?? "暂不可用") + "），请在设备上查看" });
      node.sourceErrors ??= {};
      node.sourceErrors[statKey] = message;
      return { ...ack, error: { code: "capability_denied", message } };
    }
    if (node.sourceErrors) delete node.sourceErrors[statKey];
    if (decision.result === "consume") return ack;
    if (!sourceEnabled(node, source)) return { ...ack, error: { code: "source_disabled", message: "消息来源已停用" } };
  }
  const title = externalEventTitle(source.name, item.title);
  await appendEvent(tx, main, { source: key, kind: "new-message", untrusted: true, author: "external", at, ref,
    ...(title && { title }),
    summary: [source.name, item.repo, item.type, item.title, item.url, item.ref, item.body].filter(Boolean).join(" — ").slice(0, 2000),
    ...(item.body && { text: item.body }) }, receive);
  node.sourceStats ??= {};
  const previous = node.sourceStats[statKey];
  node.sourceStats[statKey] = { at: receivedAt, day, count: previous?.day === day ? previous.count + 1 : 1 };
  return ack;
}
