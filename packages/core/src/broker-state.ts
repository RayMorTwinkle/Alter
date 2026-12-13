import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { Judgment } from "./approval-model.ts";
import { permitsBorrow, type CapabilityRegistry, type Effect, type ToolAction } from "./capabilities.ts";
import { interacted } from "./feedback-settings.ts";
import { readApprovalHistory } from "./history.ts";
import { holdsLease, Leases } from "./leases.ts";
import {
  context, conversationDoc, defineSignal, reply,
  type Conversation, type ConversationId, type TaskId, type Tx,
} from "./runtime.ts";
import { AllowedCapabilities, configFailure, type SettingsApproval } from "./settings.ts";
import { ScopeDoc, TaskIdentity, Tasks, type PermissionItem, type TaskRecord } from "./state.ts";

export const choices = ["once", "capability", "always", "deny"] as const;
export const shellChoices = ["once", "window", "always", "deny"] as const;
export type ApprovalDecision = typeof choices[number] | "window";

export const isApprovalDecision = (value: unknown): value is ApprovalDecision =>
  value === "window" || choices.some(choice => choice === value);

export function parseApprovalDecision(value: unknown) {
  return isApprovalDecision(value) ? value : undefined;
}

export function builtinToolAction(name: string): (ToolAction & { control?: true }) | undefined {
  switch (name) {
    case "finish": case "sleep": return { control: true, capability: "task", action: name, effect: "write" };
    case "send_file": return { capability: "attachments", action: name, effect: "write" };
    case "stay_silent": return { capability: "notifications", action: name, effect: "write" };
    case "digest_source": return { capability: "notifications", action: name, effect: "read" };
    default: return undefined;
  }
}

export type ApprovalRequestRecord = {
  id: string; taskId: string; toolTask: TaskId; audience: "main" | "user"; capability: string; tool: string;
  reason: string; argumentsJson: string; expiresAt: number; defaultAt?: number; callEffect?: Effect;
  statement?: (PermissionItem & { isNew: boolean })[];
  source: "command" | "tool" | "node";
  scope: "command-window" | "lease" | "task" | "main";
  leaseId?: string; wakeKey?: string; checking?: true; deferred?: true;
  onceOnly?: true; preview?: SettingsApproval; approvalDigest?: string;
  choices?: ApprovalDecision[]; title?: string; commandLine?: string;
};

export type AuditEntry = {
  taskId: string; tool: string; capability: string; action: string; effect: Effect;
  borrower?: string; decision: "park" | "allow" | "deny"; at: number; audience?: "user";
};

export type PermissionState = { pending: Record<string, ApprovalRequestRecord> };
export const Requests = conversationDoc<PermissionState>("permissions", () => ({ pending: {} }));

export type MainUsage = { at: number; kind: "brainBash" | "commandCalls" | "dispatchTask" };
export const Audit = conversationDoc<{
  entries: AuditEntry[]; last: Record<string, AuditEntry["decision"]>; refused?: Record<string, true>;
  mainUsage?: Record<string, MainUsage>; archived?: number;
}>("audit", () => ({ entries: [], last: {}, refused: {} }));

export type Review = Partial<Pick<ApprovalRequestRecord, "source" | "scope" | "leaseId">> & {
  taskId?: string; tool?: string; ended?: "deferred" | "expired"; itemCount?: number; judgment?: Judgment; user?: ApprovalDecision; note?: string;
  approvalDigest?: string; userAt?: number; judgedAt?: number; judgeAllowedAt?: number; timeoutAt?: number; expiredAt?: number; callEffect?: Effect;
};
export const Reviews = conversationDoc<{ byId: Record<string, Review> }>("approval-reviews", () => ({ byId: {} }));

export const Decision = defineSignal({ name: "alter.permission", version: 1, schema: obj({ allow: bool(), note: opt(str()) }) });
export const Reviewed = defineSignal({ name: "alter.reviewed", version: 1, schema: bool() });
export const CommandWindows = conversationDoc<{ grants: { capability: string; expiresAt: number }[] }>(
  "command-windows", () => ({ grants: [] }));
export const ShellWindow = conversationDoc<{ expiresAt?: number; reminded?: true }>("shell-window", () => ({}));

export type Answer = { requestId: string; decision: ApprovalDecision; note?: string };
export const approvalClocks = new WeakMap<Conversation, () => number>();

export const onceWindow = 10 * 60_000;
export const shellUsageSuffix = "-usage";
export const shellUseTitle = "主会话正在使用额外能力";
export const shellReminder = "这类工作如果要继续或变得复杂，建议用 dispatch_task 派任务。";
export const expiredMessage = "Approval expired without a decision";
export const deferredMessage = (tool: string, capability: string) =>
  `${tool}（${capability}）暂未获批，已向用户显示审批卡片。可等待或先做其他事，获批后再重试。`;
export const expiredConfig = JSON.stringify(
  configFailure("expired", "配置修改审批已过期，文件未改动", "如仍需要修改，重新提交提案并等待用户决定"),
);

export function isPlainCodexCommand(args: unknown) {
  if (!args || typeof args !== "object") return false;
  const { command, kind, networkApprovalContext, additionalPermissions } = args as Record<string, unknown>;
  return typeof command === "string" && !!command.trim() && (kind == null || kind === "command") &&
    networkApprovalContext == null && additionalPermissions == null;
}

export function shellPreview(args: unknown) {
  const command = (args as { command: string }).command.trim();
  return command.length > 500 ? command.slice(0, 499) + "…" : command;
}

export function approvalCounts(reviews: readonly Review[], askedUser: number, within: (at?: number) => boolean = () => true) {
  const counts = { modelAllowed: 0, askedUser, userApproved: 0, userDenied: 0 };
  for (const review of reviews) {
    if (review.judgeAllowedAt !== undefined && within(review.judgeAllowedAt)) counts.modelAllowed++;
    if (review.user && within(review.userAt)) counts[review.user === "deny" ? "userDenied" : "userApproved"]++;
  }
  return counts;
}

export async function approvalStats(main: Conversation) {
  return main.commit(async tx => {
    const audit = await readApprovalHistory(tx, main.id);
    const askedUser = audit.entries.filter(e => e.decision === "park" && e.audience === "user").length;
    return approvalCounts(Object.values(audit.reviews), askedUser);
  }, context);
}

export async function rememberOnce(tx: Tx, caller: ConversationId, req: ApprovalRequestRecord, clickedAt: number) {
  const { tool, source, callEffect: effect } = req;
  const scope = await tx.doc(ScopeDoc, caller);
  const expiresAt = clickedAt + onceWindow;
  if (scope.late.some(item => item.source === source && item.tool === tool && item.effect === effect && item.expiresAt >= expiresAt)) return;
  scope.late = scope.late.filter(item => (item.source !== source || item.tool !== tool || item.effect !== effect) && item.expiresAt > clickedAt);
  scope.late.push({ source, tool, expiresAt, ...(effect && { effect }) });
}

export async function currentCaller(tx: Tx, main: Conversation, taskId: string, task?: TaskRecord) {
  if (taskId === "main") return main.id;
  if (task && (await tx.doc(TaskIdentity, task.conversationId)).taskId === taskId) return task.conversationId;
}

export async function withdrawNodeRequests(tx: Tx, mainId: ConversationId, taskId: string) {
  const { pending } = await tx.doc(Requests, mainId);
  for (const req of Object.values(pending)) {
    if (req.taskId !== taskId) continue;
    if (!req.deferred) await tx.signal(req.toolTask, Decision, req.wakeKey ?? req.id, { allow: false });
    delete pending[req.id];
  }
}

export async function expireRequest(tx: Tx, main: Conversation, req: ApprovalRequestRecord, at: number) {
  const { byId } = await tx.doc(Reviews, main.id);
  byId[req.id] = { ...byId[req.id], taskId: req.taskId, tool: req.tool, ended: "expired", expiredAt: at,
    ...(req.approvalDigest && { approvalDigest: req.approvalDigest }) };
  delete (await tx.doc(Requests, main.id)).pending[req.id];
}

export function answerUserPermission(main: Conversation, answer: Answer, onDelivered?: (tx: Tx) => Promise<void>) {
  return main.commit(async tx => {
    const { requestId, note } = answer;
    let { decision } = answer;
    const { pending } = await tx.doc(Requests, main.id);
    const req = Object.hasOwn(pending, requestId) ? pending[requestId] : undefined;
    if (!req || req.audience !== "user" || req.checking || !isApprovalDecision(decision)) return reply("No pending user decision", true);
    if (req.choices ? !req.choices.includes(decision) : decision === "window") return reply("Decision unavailable for this request", true);
    if (req.onceOnly && decision !== "deny") decision = "once";
    const now = (approvalClocks.get(main) ?? Date.now)();
    if (now >= req.expiresAt) return reply(expiredMessage, true);
    const task = (await tx.doc(Tasks, main.id)).byId[req.taskId];
    if (!req.deferred) {
      const status = await tx.signal(req.toolTask, Decision, req.wakeKey ?? req.id, { allow: decision !== "deny", ...(note && { note }) });
      // At the soft deadline pi-durable closes the signal, but its gate is waking and reads the durable decision.
      if (status !== "delivered" && !(status === "closed" && !req.wakeKey && req.defaultAt && now >= req.defaultAt)) return reply(status, true);
    }
    const { byId } = await tx.doc(Reviews, main.id);
    byId[requestId] = { ...byId[requestId], taskId: req.taskId, tool: req.tool, user: decision, userAt: now,
      ...(req.callEffect && { callEffect: req.callEffect }), ...(req.approvalDigest && { approvalDigest: req.approvalDigest }), ...(note && { note }) };
    const caller = await currentCaller(tx, main, req.taskId, task);
    if (decision === "always") {
      const grants = await tx.doc(AllowedCapabilities, main.id);
      if (!grants.capabilities.includes(req.capability)) grants.capabilities.push(req.capability);
    }
    if (decision === "window") {
      const window = await tx.doc(ShellWindow, main.id);
      window.expiresAt = now + onceWindow;
      delete window.reminded;
    }
    let granted = false;
    if (caller !== undefined && !req.onceOnly && !req.choices) {
      if (decision === "once") {
        await rememberOnce(tx, caller, req, now);
      } else if (decision === "capability") {
        if (req.scope === "command-window") {
          const windows = await tx.doc(CommandWindows, main.id);
          windows.grants = windows.grants.filter(g => g.capability !== req.capability && g.expiresAt > now);
          windows.grants.push({ capability: req.capability, expiresAt: now + onceWindow });
          granted = true;
        } else if (req.scope === "task" && task) {
          granted = true;
          const scope = await tx.doc(ScopeDoc, caller);
          scope.capabilities ??= [];
          if (!scope.capabilities.includes(req.capability)) scope.capabilities.push(req.capability);
        } else if (req.scope === "lease" && req.leaseId) {
          const leases = await tx.doc(Leases, main.id);
          granted = holdsLease(leases, req.capability, req.leaseId);
          if (granted) {
            leases.grants ??= {};
            leases.grants[req.capability] = req.leaseId;
          }
        }
      } else if (decision === "deny" && task) {
        const audit = await tx.doc(Audit, main.id);
        audit.refused ??= {};
        audit.refused[`${req.taskId} ${req.tool}`] = true;
      }
    }
    for (const other of Object.values(pending)) {
      if (req.onceOnly || other.onceOnly || req.choices || other.choices || other.id === req.id || now >= other.expiresAt || other.capability !== req.capability) continue;
      if (decision !== "always" && (other.taskId !== req.taskId || caller === undefined ||
        other.source !== req.source || other.scope !== req.scope || other.leaseId !== req.leaseId)) continue;
      if (decision === "deny" && (!task || other.tool !== req.tool)) continue;
      if (decision === "once" && (other.tool !== req.tool ||
        req.callEffect && other.callEffect && !permitsBorrow(req.callEffect, other.callEffect))) continue;
      if (decision === "capability" && !granted) continue;
      if (!other.deferred) await tx.signal(other.toolTask, Decision, other.wakeKey ?? other.id, { allow: decision !== "deny" });
      delete pending[other.id];
    }
    delete pending[requestId];
    await interacted(tx, now);
    await onDelivered?.(tx);
    return reply("delivered");
  }, context);
}

// The durable runtime resumes live waits and deferred expiry tasks. Never reconstruct
// an authorization from review history or from the currently installed plugins.
export async function recoverRequests(tx: Tx, main: Conversation, at: number,
  registry: CapabilityRegistry, keepMissing: (id: string) => boolean) {
  const { pending } = await tx.doc(Requests, main.id);
  const leases = await tx.doc(Leases, main.id);
  function validScope(req: ApprovalRequestRecord) {
    const isMain = req.taskId === "main";
    switch (req.scope) {
      case "command-window": {
        if (!isMain || req.source !== "command" || req.leaseId) return false;
        // Plugin managers register after the durable root opens. Recheck at the end of registration.
        if (!registry.commandCapabilities.has(req.capability)) return keepMissing(req.capability) &&
          !registry.manifests.some(cap => cap.id === req.capability);
        return registry.toolActions.get(req.tool)?.capability === req.capability;
      }
      case "main": return isMain && req.source === "tool" && !req.leaseId;
      case "lease": return isMain && req.source === "tool" && holdsLease(leases, req.capability, req.leaseId);
      case "task": return !isMain && (req.source === "tool" || req.source === "node") && !req.leaseId;
      default: return false;
    }
  }
  for (const req of Object.values(pending)) {
    if (req.audience === "user" && validScope(req) && Number.isSafeInteger(req.expiresAt) && req.expiresAt > at) continue;
    await expireRequest(tx, main, req, at);
    if (!req.deferred) await tx.signal(req.toolTask, Decision, req.wakeKey ?? req.id, { allow: false, note: expiredMessage });
  }
}
