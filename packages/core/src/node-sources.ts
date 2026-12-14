import { nodeApplicant, type GrantReport } from "./host-grants.ts";
import { pluginNotifications } from "./notifications.ts";
import { nodeSourceHandlers } from "./node-source-handlers.ts";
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
      status: { lastPollAt: stats?.at ?? 0, nextPollAt: null, todayCount: stats?.day === day ? stats.count : 0, error: onlineDetail ?? null } };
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

export async function acceptSourceEvent(tx: Tx, main: Conversation, node: NodeSourceState & { id: string; plugins?: GrantReport[] },
  { seq, sourceId, at, item }: SourceEvent, receivedAt: number, day: string,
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
  const handler = nodeSourceHandlers.find(source);
  if (!sourceEnabled(node, source) && !handler?.bypassDisabled)
    return { ...ack, error: { code: "source_disabled", message: "消息来源已停用" } };
  const key = sourceKey(node.id, sourceId);
  const ref = key + "/" + digest(item.id);
  const receipt = await tx.doc(Receipts, ref, null);
  if (receipt.received)
    return { ...ack, error: { code: "duplicate_item", message: "此来源的外部消息 ID 已接收" } };
  receipt.received = true;
  if (handler) {
    const plugin = node.plugins?.find(p => p.id === handler.id);
    const notices = pluginNotifications(handler.id, () => receivedAt, work => work(tx),
      () => plugin && nodeApplicant(node.id, plugin), node.id, message => {
        // Let the handler decide independently whether the source item also belongs in triage.
        ack.error = { code: "capability_denied", message };
      });
    if (await handler.handle(notices, node.id, { type: "source.event", seq, sourceId, at, item }, receivedAt)) return ack;
    if (!sourceEnabled(node, source)) return { ...ack, error: { code: "source_disabled", message: "消息来源已停用" } };
  }
  const title = externalEventTitle(source.name, item.title);
  await appendEvent(tx, main, { source: key, kind: "new-message", untrusted: true, author: "external", at, ref,
    ...(title && { title }),
    summary: [source.name, item.repo, item.type, item.title, item.url, item.ref, item.body].filter(Boolean).join(" — ").slice(0, 2000),
    ...(item.body && { text: item.body }) }, receive);
  node.sourceStats ??= {};
  const statKey = "source-" + sourceId;
  const previous = node.sourceStats[statKey];
  node.sourceStats[statKey] = { at: receivedAt, day, count: previous?.day === day ? previous.count + 1 : 1 };
  return ack;
}
