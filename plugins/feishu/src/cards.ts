import { createHash } from "node:crypto";
import { choices, isApprovalDecision, type Channel, type ApprovalSnapshot, type ChannelNotice as Notification,
  type ChannelApproval as PermissionRequest } from "@alter/plugin-sdk";
import { calendarTime } from "@alter/plugin-sdk/calendar-time";
import { retryable, type Receipts } from "./receipts.ts";
import type { openState } from "./state.ts";
import { spaceMarkdownTables, type FeishuHandlers, type FeishuTransport } from "./transport.ts";

type NotificationContext = NonNullable<Notification["details"]>;
const plain = (content: string) => ({ tag: "plain_text", content });
export const cardUuid = (chatId: string, id: string) => createHash("sha256").update(chatId + "/" + id).digest("hex").slice(0, 32);

const sources = { plugin: "插件", heartbeat: "巡检", scheduled: "定时", user: "用户委托" };
const statuses = { queued: "排队中", running: "运行中", completed: "已完成", failed: "失败", interrupted: "已中断", cancelled: "已取消" };

function notificationFooter(item: Notification, details: NotificationContext | undefined, alterOrigin: string | undefined, timeZone: string) {
  if (!item.taskId && !item.heartbeatId) return [];
  const time = calendarTime(timeZone);
  const date = (at?: number) => at === undefined ? "未知" : time.describe(at).label;
  const taskLine = (task: NonNullable<NotificationContext["task"]>) => `${task.brief}（${statuses[task.status]}）`;
  const task = details?.task;
  const run = details?.inspection;
  const lines: string[] = [];
  if (run || item.heartbeatId) {
    lines.push("巡检时间：" + date(run?.at ?? item.heartbeatAt));
    if (run?.counts) {
      const { goals, memories, chat, agenda, tasks, digests } = run.counts;
      lines.push(`巡检线索：目标 ${goals} · 记忆 ${memories} · 聊天 ${chat} · 日程 ${agenda} · 任务 ${tasks} · 摘要 ${digests}`);
    }
    if (run?.conclusion) lines.push("巡检结论：" + run.conclusion.replace(/\s+/g, " "));
    if (task) lines.push("派出的任务：" + taskLine(task));
    for (const followup of run?.followups ?? []) lines.push("派出的任务：" + taskLine(followup));
    if (run?.otherFollowups) lines.push(`另有 ${run.otherFollowups} 个任务`);
    if (!task && !run?.followups.length && run?.exploration) lines.push("探索任务：" + taskLine(run.exploration));
  } else if (task) {
    lines.push("任务：" + taskLine(task), "来源：" + sources[task.source],
      "开始：" + (task.status === "queued" ? "尚未开始" : date(task.startedAt)), "结束：" + date(task.endedAt));
  }
  if (item.taskId && !task) lines.push("任务记录：" + item.taskId);
  const taskId = details?.taskId ?? item.taskId;
  const url = alterOrigin && taskId ? new URL("/app", alterOrigin) : item.url ? new URL(item.url) : undefined;
  if (url && taskId) url.searchParams.set("task", taskId);
  return [
    { tag: "collapsible_panel", expanded: false, header: { title: plain("来龙去脉"),
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" }, icon_expanded_angle: -180 },
      elements: [{ tag: "div", text: plain(lines.join("\n")) }] },
    ...(url ? [{ tag: "button", type: "default", text: plain("在 Alter 里看完整过程"),
      behaviors: [{ type: "open_url", default_url: url.href }] }] : []),
  ];
}

export function notificationCard(item: Notification, compact = false, details?: NotificationContext, alterOrigin?: string, timeZone = "UTC") {
  const body = compact ? item.title.slice(0, 160) : item.kind === "message" ? item.body ?? item.title : [item.title, item.body].filter(Boolean).join("\n");
  const content = item.kind === "message" && !compact ? { tag: "markdown", content: spaceMarkdownTables(body) } : { tag: "div", text: plain(body) };
  const labels = { useful: "有用", useless: "没用" } as const;
  const feedback = item.feedback ? { tag: "div", text: plain(`已选择：${labels[item.feedback]}`) }
    : item.askFeedback ? { tag: "column_set", columns: Object.entries(labels).map(([feedback, label]) => ({
      tag: "column", width: "auto", elements: [{ tag: "button", type: "default", text: plain(label),
        behaviors: [{ type: "callback", value: { notificationId: item.id, feedback } }] }],
    })) } : undefined;
  return { schema: "2.0", config: { update_multi: true }, body: { elements: [
    content, ...(feedback ? [feedback] : []), ...notificationFooter(item, details, alterOrigin, timeZone),
  ] } };
}

function card(request: PermissionRequest) {
  const args = JSON.stringify(request.arguments);
  const preview = request.preview;
  const summary = preview ? [preview.path, ...(preview.fromLastValid ? ["与上一份有效配置比较"] : []), preview.diff].join("\n") :
    request.commandLine ?? (args.length > 500 ? args.slice(0, 499) + "…" : args);
  const decisions = request.choices ?? (request.onceOnly ? ["once", "deny"] as const : choices);
  const labels = { once: request.choices ? "仅这次" : "允许这一次", window: "10 分钟内同意",
    capability: `本次允许${request.capability}全部功能`, always: request.choices ? "始终同意" : `始终允许${request.capability}全部功能`, deny: "拒绝" };
  const items = request.statement?.map(item => `${item.isNew ? "【新增】" : ""}${[item.tool, item.target, item.purpose].filter(Boolean).join(" · ")}`) ?? [];
  return {
    config: { update_multi: true },
    header: { title: plain(request.title ?? `审批 · ${request.tool}`) },
    elements: [
      { tag: "div", text: plain(`任务 ${request.taskId}\n${summary}${items.length ? "\n" + items.join("\n") : ""}`) },
      { tag: "action", actions: decisions.map(decision => ({
        tag: "button", type: decision === "deny" ? "danger" : "default", text: plain(labels[decision]), value: { requestId: request.id, decision },
      })) },
    ],
  };
}

export function approvalCards(channel: Channel, db:Receipts, now:()=>number, store: ReturnType<typeof openState>, transport: FeishuTransport) {
  let pending = new Map<string, PermissionRequest>();
  let answered:ApprovalSnapshot["answered"] = {};
  let running: Promise<void> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let dirty = false;
  let closed = false;

  function failed(operation: string, id: string, error: unknown) {
    console.warn(`Alter Feishu card ${operation} failed for ${id}:`, error instanceof Error ? error.message : "unknown error");
    if (!closed) retry ??= setTimeout(() => { retry = undefined; schedule(); }, 5000).unref();
  }
  async function reconcile() {
    const owner = store.value.owner;
    if (!owner) return;
    const sent = new Map(db.cards());
    for (const request of pending.values()) {
      const intent = sent.get(request.id) ?? db.put("card",request.id,{uuid:cardUuid(owner.chatId,request.id),at:now()});
      if (intent.messageId || !intent.uuid || !retryable(intent.at!,now())) continue;
      try {
        const messageId = await transport.sendCard(owner.chatId, card(request), intent.uuid);
        if (request.taskId) db.put("message",messageId,{chatId:owner.chatId,taskId:request.taskId});
        db.put("card",request.id,{messageId});
      } catch (error) { failed("send", request.id, error); }
    }
    for (const [id, receipt] of sent) {
      if (pending.has(id)) continue;
      if (!receipt.messageId) { db.removeCard(id); continue; }
      const decision = answered[id];
      const status = decision ? decision === "deny" ? "已拒绝" : "已批准" : "已在其他入口处理";
      const elements = [{ tag: "div", text: plain(receipt.status ?? status) }];
      try {
        await transport.updateCard(receipt.messageId, { config: { update_multi: true }, elements });
        db.removeCard(id);
      } catch (error) { failed("update", id, error); }
    }
  }
  function schedule() {
    if (closed) return;
    dirty = true;
    if (running) return;
    running = Promise.resolve().then(async () => {
      while (dirty && !closed) {
        dirty = false;
        try { await reconcile(); } catch (error) { failed("sync", "pending", error); }
      }
    }).finally(() => { running = undefined; if (dirty && !closed) schedule(); });
  }
  const action: FeishuHandlers["action"] = async ({ openId, messageId, requestId, decision }) => {
    if (!openId || openId !== store.value.owner?.openId) return { toast: { type: "error", content: "只有主人可以审批" } };
    const sent = new Map(db.cards());
    const receipt = requestId && sent.get(requestId);
    if (!requestId || !receipt || !messageId || receipt.messageId !== messageId || !isApprovalDecision(decision) || receipt.status) {
      return { toast: { type: "info", content: "没有可处理的审批" } };
    }
    const status = decision === "deny" ? "已拒绝" : "已批准";
    if (!await channel.answer(requestId,decision)) return { toast: { type: "info", content: "没有可处理的审批" } };
    return { toast: { type: "success", content: status } };
  };
  return {
    action, schedule,
    update(snapshot:ApprovalSnapshot) {
      answered = snapshot.answered;
      pending = new Map(snapshot.pending.map(req => [req.id, req]));
      schedule();
    },
    async close() { closed = true; clearTimeout(retry); await running; },
  };
}
