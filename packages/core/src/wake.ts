import { isUserChannel } from "./user-channels.ts";
import { MainInterruption } from "./main-interruption.ts";
import { context, conversationDoc, InboxDoc, LiveDoc, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Harness, type LiveState, type Tx } from "./runtime.ts";

export type Wake = { wakeId: string; wakeSource: string; wakeAt: number; channel?: string; entryId?: number; entryKind?: string; thinking?: "low" | "medium" | "high" | "max" };
export const deployReportKind = "alter.deploy-report";
export const brainUpdateKind = "alter.brain-update";
export const sessionTakeoverKind = "alter.session-takeover";
export const deployLabels = { success: "部署成功", rolled_back: "部署失败，已回滚", rollback_failed: "部署失败，回滚也失败", rejected: "部署未开始" };
type WakeKind = {
  label: string;
  source: string;
  display: "input" | "notice" | "attachments" | "schedule" | "report" | "deploy" | "hidden";
  origin?: "user" | "external" | "task";
  keep?: true;
};
const kinds = new Map<string, WakeKind>([
  ["alter.user-input", { label: "用户消息", source: "unknown", display: "input", origin: "user" }],
  ["alter.task-report", { label: "任务报告", source: "report", display: "report", origin: "task", keep: true }],
  ["alter.heartbeat", { label: "巡检", source: "heartbeat", display: "hidden" }],
  ["alter.received-attachments", { label: "外部附件", source: "received-attachments", display: "attachments", origin: "external" }],
  ["alter.schedule", { label: "定时安排", source: "schedule", display: "schedule" }],
  ["alter.report-due", { label: "近况报告", source: "report-due", display: "notice" }],
  ["alter.triage", { label: "消息分诊", source: "triage", display: "notice" }],
  [deployReportKind, { label: "部署结果", source: "deploy", display: "deploy", keep: true }],
  [brainUpdateKind, { label: "Brain 更新", source: "brain-update", display: "hidden", keep: true }],
  [sessionTakeoverKind, { label: "会话接管", source: "session-takeover", display: "notice", keep: true }],
]);
export const wakeKind = (kind?: string) => kind ? kinds.get(kind) : undefined;

export const Wakes = conversationDoc<{
  byId: Record<string, Wake>; current?: { wakeId: string; entry?: EntryId }; silent?: Record<string, true>;
}>("wakes", () => ({ byId: {} }));

export async function activeWake(tx: Tx, id: ConversationId, at: number) {
  const run = (await tx.doc(LiveDoc, id)).run;
  if (run && !run.afterRun) return recordWake(tx, id, run, at);
}

async function recordWake(tx: Tx, id: ConversationId, run: NonNullable<LiveState["run"]>, at: number) {
  const input = run.inputs[0];
  const wakeId = input === undefined ? `wake-run-${run.first ?? run.taskId}` : `wake-${input}`;
  const state = await tx.doc(Wakes, id);
  const { byId } = state;
  if (state.current?.wakeId === wakeId && byId[wakeId]) return { ...byId[wakeId] };
  const submission = input === undefined ? undefined : await tx.submission(input);
  const first = submission?.entry ?? run.first;
  if (submission?.type === "continue" && first !== undefined && state.current?.entry === first) {
    return { ...byId[state.current.wakeId]! };
  }
  // afterRun has cleared run.inputs. Keep the triggering input across tool rounds and restart.
  state.current = { wakeId, ...(first !== undefined && { entry: first }) };
  if (byId[wakeId]) return { ...byId[wakeId] };
  const entry = first === undefined ? undefined : await tx.entry(first);
  const data = entry?.data;
  const meta = data && typeof data === "object" && !Array.isArray(data) ? data : undefined;
  const kind = wakeKind(entry?.kind);
  let wakeSource = kind?.source ?? "unknown";
  let channel: string | undefined;
  if (kind?.origin === "user" && typeof meta?.source === "string") {
    if (isUserChannel(meta)) channel = meta.source;
    wakeSource = channel ? "user-" + channel : meta.source;
  } else if (kind?.origin === "external" && typeof meta?.source === "string") {
    channel = meta.source;
  } else if (kind?.origin === "task") {
    if (meta?.wakeSource === "watch") wakeSource = "watch";
    if (typeof meta?.wakeId === "string") channel = byId[meta.wakeId]?.channel;
  } else if ((!kind || kind.source === "schedule") && /^(expired-)?permission-/.test(submission?.requestId ?? "")) {
    wakeSource = "approval";
  }
  const thinking = meta?.thinking;
  const wake: Wake = { wakeId, wakeSource, wakeAt: at, ...(channel && { channel }), ...(entry && { entryId: entry.id, entryKind: entry.kind }) };
  if (wakeSource === "schedule" && (thinking === "low" || thinking === "medium" || thinking === "high" || thinking === "max")) wake.thinking = thinking;
  byId[wakeId] = wake;
  return wake;
}

export function isInlineTaskReport(entry: Pick<EntryRecord, "kind" | "data">) {
  const data = entry.data;
  return entry.kind === "alter.task-report" && !!data && typeof data === "object" && !Array.isArray(data) && data.inline === true;
}

export function startsTurn(entry: EntryRecord) {
  return entry.kind !== "pi.compaction" && !isInlineTaskReport(entry) && entry.model?.some(msg => msg.role === "user");
}

export function keepsQueuedOnAbort(kind?: string) {
  return wakeKind(kind)?.keep === true;
}

export async function observeWakes(harness: Harness, main: Conversation, now: () => number) {
  let previous: number | undefined;
  let pending = Promise.resolve();
  function observe(run?: LiveState["run"]) {
    if (!run) {
      // A failed or interrupted run can leave durable system inputs queued until the next input.
      pending = main.commit(async tx => {
        if ((await tx.doc(LiveDoc, main.id)).run) return;
        if ((await tx.doc(MainInterruption, main.id)).active) return;
        const { items } = await tx.doc(InboxDoc, main.id);
        if (items.some(item => item.mode !== "write" && keepsQueuedOnAbort(item.entry?.kind))) {
          await main.submit(tx, { type: "continue" });
        }
      }, context).catch(error => { console.error("Failed to resume queued system input", error); });
      return;
    }
    const input = run.inputs[0];
    if (input === undefined || input === previous) return;
    previous = input;
    const at = now();
    pending = main.commit(tx => recordWake(tx, main.id, run, at), context)
      .then(() => {}, error => { console.error("Failed to record main wake", error); });
  }
  const sub = await harness.observeDoc(LiveDoc, main.id, {
    advance(call) { if (call.kind === "value") observe(call.value.run); }, end() {},
  }, context);
  if (sub) observe(sub.value.run);
  return async () => { sub?.detach(); await pending; };
}
