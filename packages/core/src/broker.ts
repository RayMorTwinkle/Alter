import type { ApprovalAnswer, ApprovalRequest } from "@alter/node-protocol";
import { approvalRoute, canonicalArguments } from "./effect-policy.ts";
import { NodeRuns } from "./node-state.ts";
import { activeWake } from "./wake.ts";
import { activeLease, holdsLease, LeaseHistory, Leases } from "./leases.ts";
import { interacted } from "./feedback-settings.ts";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { ApprovalCall, ApprovalContext, Judgment } from "./approval-model.ts";
import { AllowedCapabilities, configFailure, configWriteFailure, type ApprovalMode, type SettingsApproval } from "./settings.ts";
import { actionEffect, normalizeEffect, permitsBorrow, ToolLocations, type CapabilityRegistry, type Effect, type ToolAction } from "./capabilities.ts";
import { commandApprovalBlock, declaredCommandEffect } from "./commands.ts";
import {
  context, conversationDoc, defineExtension, defineSignal, defineTask, hook, reply, ToolTask,
  type Context, type ToolExecutionApi, type Conversation, type ConversationId, type TaskId, type Tx,
} from "./runtime.ts";
import { recentUserText } from "./timeline.ts";
import { Ledger, ScopeDoc, TaskIdentity, Tasks, type PermissionItem, type TaskRecord } from "./state.ts";
import { readApprovalHistory } from "./history.ts";

export const choices = ["once", "capability", "always", "deny"] as const;
const shellChoices = ["once", "window", "always", "deny"] as const;
export type ApprovalDecision = typeof choices[number] | "window";
export const isApprovalDecision = (value: unknown): value is ApprovalDecision => value === "window" || choices.some(choice => choice === value);
export function parseApprovalDecision(value: unknown) {
  if (value === "task-full") return "capability";
  return isApprovalDecision(value) ? value : undefined;
}

export function builtinToolAction(name: string): ToolAction | undefined {
  switch (name) {
    case "finish": case "sleep": return { capability: "task", action: name, effect: "write" };
    case "send_file": return { capability: "attachments", action: name, effect: "write" };
    case "stay_silent": return { capability: "notifications", action: name, effect: "write" };
    case "digest_source": return { capability: "notifications", action: name, effect: "read" };
    default: return undefined;
  }
}

type Request = {
  id: string; taskId: string; toolTask: TaskId; audience: "main" | "user"; capability: string; tool: string;
  reason: string; argumentsJson: string; expiresAt: number; defaultAt?: number; callEffect?: Effect;
  statement?: (PermissionItem & { isNew: boolean })[];
  leaseId?: string; wakeKey?: string; checking?: true; deferred?: true;
  onceOnly?: true; preview?: SettingsApproval; approvalDigest?: string;
  choices?: ApprovalDecision[]; title?: string; commandLine?: string;
};
export type AuditEntry = {
  taskId: string; tool: string; capability: string; action: string; effect: Effect;
  borrower?: string; decision: "park" | "allow" | "deny"; at: number; audience?: "user";
};
export type PermissionState = { pending: Record<string, Request> };
export const Requests = conversationDoc<PermissionState>("permissions", () => ({ pending: {} }));
export type MainUsage = { at: number; kind: "brainBash" | "commandCalls" | "dispatchTask" };
export const Audit = conversationDoc<{ entries: AuditEntry[]; last: Record<string, AuditEntry["decision"]>; refused?: Record<string, true>;
  mainUsage?: Record<string, MainUsage>; archived?: number }>(
  "audit", () => ({ entries: [], last: {}, refused: {} }),
);
export type Review = {
  taskId?: string; tool?: string; ended?: "deferred" | "expired"; itemCount?: number; judgment?: Judgment; user?: ApprovalDecision; note?: string;
  approvalDigest?: string; userAt?: number; judgedAt?: number; judgeAllowedAt?: number; timeoutAt?: number; expiredAt?: number; callEffect?: Effect;
};
export const Reviews = conversationDoc<{ byId: Record<string, Review> }>("approval-reviews", () => ({ byId: {} }));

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
const Decision = defineSignal({ name: "alter.permission", version: 1, schema: obj({ allow: bool(), note: opt(str()) }) });
const Reviewed = defineSignal({ name: "alter.reviewed", version: 1, schema: bool() });
type Answer = { requestId: string; decision: ApprovalDecision; note?: string };
export const approvalClocks = new WeakMap<Conversation, () => number>();
const expiredMessage = "Approval expired without a decision";
const deferredMessage = (tool: string, capability: string) =>
  `${tool}（${capability}）暂未获批，已向用户显示审批卡片。可等待或先做其他事，获批后再重试。`;
const expiredConfig = JSON.stringify(configFailure("expired", "配置修改审批已过期，文件未改动", "如仍需要修改，重新提交提案并等待用户决定"));

function isPlainCodexCommand(args: unknown) {
  if (!args || typeof args !== "object") return false;
  const { command, kind, networkApprovalContext, additionalPermissions } = args as Record<string, unknown>;
  return typeof command === "string" && !!command.trim() && (kind == null || kind === "command") &&
    networkApprovalContext == null && additionalPermissions == null;
}

const onceWindow = 10 * 60_000;
const shellUsageSuffix = "-usage";
const ShellWindow = conversationDoc<{ expiresAt?: number; reminded?: true }>("shell-window", () => ({}));
const shellUseTitle = "主会话正在使用额外能力";
const shellReminder = "这类工作如果要继续或变得复杂，建议用 dispatch_task 派任务。";

function shellPreview(args: unknown) {
  const command = (args as { command: string }).command.trim();
  return command.length > 500 ? command.slice(0, 499) + "…" : command;
}

async function rememberOnce(tx: Tx, caller: ConversationId, tool: string, clickedAt: number, effect?: Effect) {
  const scope = await tx.doc(ScopeDoc, caller);
  const expiresAt = clickedAt + onceWindow;
  if (scope.late.some(item => item.tool === tool && item.effect === effect && item.expiresAt >= expiresAt)) return;
  scope.late = scope.late.filter(item => (item.tool !== tool || item.effect !== effect) && item.expiresAt > clickedAt);
  scope.late.push({ tool, expiresAt, ...(effect && { effect }) });
}

async function currentCaller(tx: Tx, main: Conversation, taskId: string, task?: TaskRecord) {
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
        await rememberOnce(tx, caller, req.tool, now, req.callEffect);
      } else if (decision === "capability") {
        if (task) {
          granted = true;
          const scope = await tx.doc(ScopeDoc, caller);
          scope.capabilities ??= [];
          if (!scope.capabilities.includes(req.capability)) scope.capabilities.push(req.capability);
        } else if (req.leaseId) {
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
      if (decision !== "always" && (other.taskId !== req.taskId || caller === undefined)) continue;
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

export async function migrateRequests(tx: Tx, main: Conversation, at: number, timeout: number) {
  const { pending } = await tx.doc(Requests, main.id);
  const tasks = (await tx.doc(Tasks, main.id)).byId;
  const audit = await tx.doc(Audit, main.id);
  for (const entry of audit.entries) {
    if (entry.decision === "park" && !entry.audience && (Reflect.get(entry, "tainted") || tasks[entry.taskId]?.permission === "auto")) {
      entry.audience = "user";
    }
    const effect = normalizeEffect(entry.effect);
    if (entry.effect !== effect) entry.effect = effect;
    Reflect.deleteProperty(entry, "tainted");
  }
  for (const lease of Object.values((await tx.doc(LeaseHistory, main.id)).byId)) Reflect.deleteProperty(lease, "tainted");
  for (const review of Object.values((await tx.doc(Reviews, main.id)).byId)) {
    if (review.timeoutAt !== undefined && review.judgment?.inScope && review.itemCount && !review.ended && !review.user) {
      review.judgeAllowedAt ??= review.timeoutAt;
    }
    if ((review.user as string | undefined) === "statement") review.user = "once";
    // Only restore tool-wide windows from approvals that granted them.
    if (review.user === "once" && review.userAt !== undefined && review.userAt + onceWindow > at &&
        review.tool && review.tool !== "brain_bash" && review.taskId && !Reflect.get(review, "exact")) {
      const caller = await currentCaller(tx, main, review.taskId, tasks[review.taskId]);
      if (caller !== undefined) await rememberOnce(tx, caller, review.tool, review.userAt, review.callEffect);
    }
    if ((review.user as string | undefined) === "task-full") {
      review.user = "capability";
      const task = review.taskId && tasks[review.taskId];
      if (!task || (await tx.doc(TaskIdentity, task.conversationId)).taskId !== review.taskId) continue;
      const scope = await tx.doc(ScopeDoc, task.conversationId);
      const capability = audit.entries.find(e => e.taskId === review.taskId && e.tool === review.tool)?.capability;
      Reflect.deleteProperty(scope, "full");
      if (capability) {
        scope.capabilities ??= [];
        if (!scope.capabilities.includes(capability)) scope.capabilities.push(capability);
      }
    }
  }
  for (const req of Object.values(pending)) {
    Reflect.deleteProperty(req, "effect");
    Reflect.deleteProperty(req, "taint");
    Reflect.deleteProperty(req, "tainted");
    if (req.taskId === "main" && req.tool === "enable_tool") {
      await tx.signal(req.toolTask, Decision, req.wakeKey ?? req.id, { allow: true });
      delete pending[req.id];
      continue;
    }
    if (req.taskId === "main" && !req.leaseId) {
      const leases = await tx.doc(Leases, main.id);
      const key = activeLease(leases.lastUsed, req.capability, req.tool.slice(req.capability.length + 1));
      const id = key && leases.records?.[key];
      // A replacement lease has a newer tool task than the old card.
      if (key && (!id || Number(id) < req.toolTask)) req.leaseId = id ?? key;
    }
    if (req.audience === "main" || req.tool === "request_capability") {
      await tx.signal(req.toolTask, Decision, req.id, { allow: false });
      delete pending[req.id];
    } else {
      req.expiresAt ??= at + timeout;
      req.statement ??= [];
    }
  }
}

async function expire(tx: Tx, main: Conversation, req: Request, at: number) {
  const { byId } = await tx.doc(Reviews, main.id);
  byId[req.id] = { ...byId[req.id], taskId: req.taskId, tool: req.tool, ended: "expired", expiredAt: at,
    ...(req.approvalDigest && { approvalDigest: req.approvalDigest }) };
  delete (await tx.doc(Requests, main.id)).pending[req.id];
}

export function createBroker(getMain: () => Conversation, registry: CapabilityRegistry, timeout: number, defaultMs: number,
  mainControl: (name: string) => boolean, mode: () => ApprovalMode, judge: (statement: PermissionItem[], call: ApprovalCall, owner: { taskId?: string; wakeId?: string }, context?: ApprovalContext) => Promise<Judgment>,
  sendAnswer: (node: string, answer: ApprovalAnswer) => void,
  nodes: (tx: Tx) => Promise<Parameters<CapabilityRegistry["locations"]>[1]>) {
  const review = defineTask<{ id: string; conversationId?: ConversationId; taskId?: string; wakeId?: string; toolTask: TaskId; statement: PermissionItem[]; tool: string; argumentsJson: string },
    { phase: "review" }, null>({
    name: "alter.approval-review", version: 1, initial: () => ({ phase: "review" }),
    phases: { async review({ input }, api, ctx) {
      const main = getMain();
      const call = { tool: input.tool, arguments: JSON.parse(input.argumentsJson) };
      const { conversationId } = input;
      const metadata = conversationId === undefined ? undefined : await registry.describe(call, {
        conversationId, snapshot: doc => api.snapshot(doc, conversationId, ctx),
        location: (await api.snapshot(ToolLocations, conversationId, ctx))?.byTask[input.toolTask],
      });
      const judgment = await judge(input.statement, call, { taskId: input.taskId, wakeId: input.wakeId }, metadata);
      await api.commit(async tx => {
        const reviews = await tx.doc(Reviews, main.id);
        reviews.byId[input.id] = { ...reviews.byId[input.id], judgment, judgedAt: api.now() };
        await tx.signal(input.toolTask, Reviewed, input.id, true);
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
    } },
    abort: (_, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  const expiry = defineTask<{ id: string }, { phase: "expire" }, null>({
    name: "alter.deferred-expiry", version: 1, initial: () => ({ phase: "expire" }),
    phases: { expire: ({ input }, api, ctx) => api.commit(async tx => {
      const main = getMain();
      const req = (await tx.doc(Requests, main.id)).pending[input.id];
      if (req && api.now() < req.expiresAt) return { status: "sleeping", checkpoint: { phase: "expire" }, until: req.expiresAt };
      if (req) await expire(tx, main, req, api.now());
      return { status: "terminal", outcome: { status: "completed", result: null } };
    }, ctx) },
    abort: (_, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  type Remote = Pick<ApprovalRequest, "taskId" | "requestId" | "effect" | "summary" | "tool"> & {
    capability: string; node: string; argumentsJson: string;
  };
  async function evaluate(call: { id: string; parent?: { callId: string }; name: string; arguments: unknown },
    api: Pick<ToolExecutionApi, "now" | "conversationId" | "taskId" | "readSignal" | "snapshot">, ctx: Context, remote?: Remote, shellUsage = false) {
    const main = getMain();
    const isMain = api.conversationId === main.id;
    const builtin = remote ? undefined : builtinToolAction(call.name);
    const control = builtin?.capability === "task";
    const descriptor: ToolAction | undefined = remote ? { capability: remote.capability, action: call.name, effect: remote.effect }
      : builtin && (control || isMain) && (call.name !== "send_file" ||
        call.arguments && typeof call.arguments === "object" && "recipient" in call.arguments) ? builtin
      : registry.toolActions.get(call.name);
    const borrowed = call.parent && /^ext:([a-z0-9-]+):([^:]+):\d+$/.exec(call.id.slice(call.parent.callId.length + 1));
    const borrower = borrowed?.[1];
    if (isMain && !descriptor && !borrower && mainControl(call.name)) {
      if (call.name === "dispatch_task") await main.commit(async tx => {
        const audit = await tx.doc(Audit, main.id);
        (audit.mainUsage ??= {})[`permission-${api.taskId}`] ??= { at: api.now(), kind: "dispatchTask" };
      }, ctx);
      return;
    }
    const identity = isMain ? undefined : await api.snapshot(TaskIdentity, api.conversationId, ctx);
    const taskId = remote?.taskId ?? (isMain ? "main" : identity?.taskId ?? "");
    const approvalId = `permission-${api.taskId}`;
    const id = approvalId + (shellUsage ? shellUsageSuffix : "");
    const signal = await api.readSignal(Decision, id, ctx);
    const { capability, action } = descriptor ?? { capability: "unknown", action: call.name };
    const client = !descriptor?.mainOnly && registry.commandCapabilities.get(capability);
    const commandEffect = isMain && client ? declaredCommandEffect(call) : undefined;
    const commandName = client && commandEffect ? client + " " + action.replaceAll("_", "-") : undefined;
    let effect = actionEffect(descriptor, call.arguments);
    return main.commit(async tx => {
      if (isMain && client && !commandEffect) return { block: "Use the capability command in brain_bash" };
      const task = (await tx.doc(Tasks, main.id)).byId[taskId];
      const leasedCall = isMain && !commandEffect && !descriptor?.mainOnly && registry.toolActions.has(call.name) && capability !== "memory" && capability !== "schedule";
      const leases = leasedCall ? await tx.doc(Leases, main.id) : undefined;
      const key = leases && activeLease(leases.lastUsed, capability, action);
      if (leases && !key) return { block: "No active lease" };
      const leaseId = key && leases?.records?.[key];
      const history = leaseId ? await tx.doc(LeaseHistory, main.id) : undefined;
      const lease = leaseId ? history?.byId[leaseId] : undefined;
      const wake = lease ? await activeWake(tx, main.id, api.now()) : undefined;
      const audit = await tx.doc(Audit, main.id);
      const { pending } = await tx.doc(Requests, main.id);
      const at = api.now();
      const kind = shellUsage ? "brainBash" : commandEffect ? "commandCalls" : undefined;
      if (isMain && kind) (audit.mainUsage ??= {})[approvalId] ??= { at, kind };
      function record(decision: AuditEntry["decision"]) {
        if (audit.last[id] === decision) return;
        audit.entries.push({ taskId, tool: call.name, capability, action, effect, decision, at, ...(borrower && { borrower }),
          ...(decision === "park" && { audience: "user" as const }) });
        audit.last[id] = decision;
        if (decision === "allow" && key && leases) {
          leases.lastUsed[key] = leases.turns + 1;
          if (lease && leaseId && history) {
            lease.calls++;
            if (wake && !lease.useWakeIds.includes(wake.wakeId)) lease.useWakeIds.push(wake.wakeId);
            history.inFlight[id] = leaseId;
          }
        }
      }
      function block(message: string, status?: "denied" | "awaiting_approval") {
        record("deny");
        return { block: commandEffect && status ? commandApprovalBlock(status, message) : message };
      }
      if (!isMain && task?.status !== "running") return block("Inactive task");
      if (remote && (await tx.doc(NodeRuns, api.conversationId)).byId[taskId]?.stopping) return block("Task is stopping");
      if (descriptor?.mainOnly && (!isMain || borrower)) return block("Tool is only available in the main session");
      const manifest = !remote && registry.manifests.find(cap => cap.id === capability);
      if (manifest && !shellUsage) {
        const select = registry.selector(capability);
        if (select) {
          const locations = await tx.doc(ToolLocations, api.conversationId);
          try {
            const pinned = Object.hasOwn(locations.byTask, api.taskId);
            const location = pinned ? locations.byTask[api.taskId]! : await select(tx, call.arguments, call.name);
            const policy = registry.locationPolicy(capability)?.(location, call.name, call.arguments);
            if (policy) effect = policy.effect;
            if (pinned && locations.revisions?.[api.taskId] !== policy?.revision)
              return block("电脑上的浏览器后端已变更，请重新调用工具");
            if (!pinned) {
              locations.byTask[api.taskId] = location;
              if (policy?.revision !== undefined) {
                locations.revisions ??= {};
                locations.revisions[api.taskId] = policy.revision;
              }
            }
          } catch (error) { return block(error instanceof Error ? error.message : String(error)); }
        } else if (manifest.runsOn === "node" || manifest.runsOn === "both") {
          const locations = await registry.locations(manifest, await nodes(tx));
          if (!locations.server && !locations.nodes.length) return block("没有在线的电脑提供 " + capability);
        }
      }
      if (commandEffect && commandEffect !== effect) return block("命令效果已变化，请重新调用。");
      if (borrowed && (!descriptor || !permitsBorrow(borrowed[2]!, effect))) return block("Borrow exceeds calling effect");
      if (identity?.sourcePlugin && effect !== "read") return block("Message sources can only borrow read tools");
      if (task?.proactive && !control && (effect !== "read" || capability !== "browser")) return block("Proactive research is read-only");
      const { byId } = await tx.doc(Reviews, main.id);
      const result = byId[id];
      let req = pending[id];
      const configApproval = !remote && call.name === "brain_bash" && (req?.preview?.kind === "settings" || !!result?.approvalDigest);
      if (result?.ended) return result.ended === "expired" ? block(configApproval ? expiredConfig : expiredMessage)
        : block(deferredMessage(commandName || call.name, capability), "awaiting_approval");
      const legacy = req && signal && "value" in signal ? signal.value : undefined;
      const user = result?.user ?? (legacy && (legacy.allow ? "once" : "deny"));
      const priorEffect = req?.callEffect ?? result?.callEffect;
      if (priorEffect && !permitsBorrow(priorEffect, effect) && user !== "always" && user !== "capability" && user !== "deny") {
        delete pending[id];
        return block("Tool effect changed while awaiting approval; call the tool again");
      }
      if (user) {
        delete pending[id];
        if (user === "deny") {
          if (legacy && !isMain) {
            audit.refused ??= {};
            audit.refused[`${taskId} ${call.name}`] = true;
          }
          const note = result?.note ?? legacy?.note;
          if (configApproval) return block(JSON.stringify(configFailure("denied", "用户拒绝了这次配置修改，文件未改动", "不要换方式重试", note)));
          return block(`The user declined this ${commandName || call.name} call. ${note ?? ""} Do not retry it; finish and report that it was declined.`, "denied");
        }
        record("allow");
        return;
      }
      // The main session's own notes, schedules and notifications are bookkeeping, not actions on the outside world.
      const internal = control || (isMain && !leasedCall && (call.name === "stay_silent" || capability === "memory" || capability === "schedule"));
      const setting = mode();
      let approval: ReturnType<NonNullable<ToolAction["explicitApproval"]>>;
      try { approval = req?.onceOnly || shellUsage ? {} : descriptor?.explicitApproval?.(call.arguments); }
      catch (error) {
        return block(call.name === "brain_bash" ? JSON.stringify(configWriteFailure(error))
          : error instanceof Error ? error.message : "Could not preview this change");
      }
      let route = approval ? "ask" : approvalRoute(effect, { internal, permission: task?.permission, canReview: setting === "on" });
      // The node labels all Codex shell commands irreversible. Review the command itself,
      // while preserving its effect for grants and keeping explicit permission requests with the user.
      if (route === "ask" && setting === "on" && remote?.capability === "node:codex" && call.name === "exec_command" &&
          isPlainCodexCommand(call.arguments)) route = "review";
      if (req && at >= req.expiresAt) { await expire(tx, main, req, at); return block(configApproval ? expiredConfig : expiredMessage); }
      const scope = await tx.doc(ScopeDoc, api.conversationId);
      const always = await tx.doc(AllowedCapabilities, main.id);
      if (shellUsage && !req && (always.capabilities.includes(capability) || ((await tx.doc(ShellWindow, main.id)).expiresAt ?? 0) > at)) return;
      // The first usage card also authorizes this exact shell invocation, including a script in the preview.
      // Config edits still have their own diff and skill edits retain their own approval policy.
      if (!shellUsage && call.name === "brain_bash" && approval && !approval.preview && !req &&
          byId[approvalId + shellUsageSuffix]?.user) {
        record("allow");
        return;
      }
      // "10 minutes" and "always" cover every plain shell call in that span; capability writes inside are still judged one by one.
      if (!shellUsage && call.name === "brain_bash" && approval && !approval.preview && !approval.digest && !req &&
          (always.capabilities.includes(capability) || ((await tx.doc(ShellWindow, main.id)).expiresAt ?? 0) > at)) {
        record("allow");
        return;
      }
      const granted = (call.name !== "brain_bash" && always.capabilities.includes(capability)) || (leases
        ? holdsLease(leases, capability, leases.grants?.[capability])
        : scope.capabilities?.includes(capability));
      if (!granted && !isMain && audit.refused?.[`${taskId} ${call.name}`]) {
        delete pending[id];
        return block(`The user already declined ${call.name} in this task. Do not retry it; finish and report that the user declined.`);
      }
      if (!approval && (route === "allow" || granted || audit.last[id] === "allow" ||
          !descriptor?.reviewScope && scope.late.some(item => item.tool === call.name && item.expiresAt > at &&
            (item.effect ? permitsBorrow(item.effect, effect) : !descriptor?.effectFor)))) {
        delete pending[id];
        record("allow");
        return;
      }
      if (!req) {
        const argumentsJson = canonicalArguments(call.arguments);
        if (!remote && Object.values(pending).some(r => r.taskId === taskId && r.deferred && r.tool === call.name &&
          !!r.choices === shellUsage && r.argumentsJson === argumentsJson && r.expiresAt > at)) {
          return block(deferredMessage(commandName || call.name, capability), "awaiting_approval");
        }
        const reviewedScope = descriptor?.reviewScope?.(call.arguments);
        let items = shellUsage ? [] : descriptor?.reviewScope ? (reviewedScope ? [reviewedScope] : []) :
          isMain ? (await recentUserText(tx, main.id, at) ?? []).map(purpose => ({ tool: "", target: "", purpose })) : scope.items;
        if (remote && task && !items.length) items = [{ tool: call.name, target: task.cwd ?? "", purpose: task.brief }];
        const checking = route === "review" && items.length > 0;
        const reason = shellUsage ? shellUseTitle : remote?.summary || task?.brief || "Main session tool call";
        pending[id] = { id, toolTask: api.taskId, taskId, audience: "user", capability, tool: call.name, callEffect: effect,
          argumentsJson, ...(key && { leaseId: leaseId ?? key }), reason: (borrower ? "插件 " + borrower + " 借用：" : "") + reason, expiresAt: at + timeout,
          statement: items.map((item, index) => ({ ...item, isNew: scope.shown !== undefined && index >= scope.shown })),
          ...(!remote && { defaultAt: at + (approval ? timeout : Math.min(defaultMs, timeout)) }), ...(checking && { checking: true }),
          ...(commandName && { title: commandName }),
          ...(shellUsage ? { choices: [...shellChoices], title: shellUseTitle, commandLine: shellPreview(call.arguments) } :
            approval && { onceOnly: true, ...(approval.preview ? { preview: approval.preview } :
              call.name === "brain_bash" && { commandLine: shellPreview(call.arguments) }),
            ...(approval.digest && { approvalDigest: approval.digest }) }) };
        req = pending[id]!;
        if (checking) {
          byId[id] = { taskId, tool: call.name, itemCount: items.length };
          await tx.createTask(review, { id, taskId, ...(!remote && { conversationId: api.conversationId }), ...(task?.wakeId && { wakeId: task.wakeId }), toolTask: api.taskId, statement: items,
            tool: call.name, argumentsJson }, { ownership: { kind: "conversation" }, background: true });
        }
      }
      if (route === "review" && req.checking) {
        if (byId[id]?.itemCount !== undefined && !result?.judgment) {
          req.wakeKey = id + "-review";
          return { sleep: { until: req.expiresAt, signals: [Reviewed.key(id), Decision.key(req.wakeKey)] } };
        }
        if (result?.judgment?.inScope && result.itemCount) {
          result.judgeAllowedAt = at;
          delete pending[id];
          record("allow");
          (await tx.doc(Ledger, main.id)).entries.push({ taskId, at, summary: `审批模型放行：${call.name}（${result.judgment.reason}）`,
            refs: [{ kind: "approval", ref: id }] });
          return;
        }
      }
      if (req.checking) {
        delete req.checking;
        if (!remote) req.defaultAt = Math.min(at + defaultMs, req.expiresAt);
      }
      if (audit.last[id] !== "park") {
        if (!shellUsage) scope.shown = req.statement?.length ?? 0;
        record("park");
      }
      if (remote) {
        delete req.defaultAt;
        delete req.wakeKey;
        return { sleep: { until: req.expiresAt, signals: [Decision.key(id)] } };
      }
      const defaultReached = req.defaultAt !== undefined && at >= req.defaultAt;
      if (defaultReached) {
        if (!req.deferred) {
          req.deferred = true;
          byId[id] = { ...byId[id], taskId, tool: call.name, ended: "deferred", timeoutAt: at };
          await tx.createTask(expiry, { id }, { ownership: { kind: "conversation" }, background: true });
        }
        return block(deferredMessage(commandName || call.name, capability), "awaiting_approval");
      }
      delete req.wakeKey;
      return { sleep: { until: req.defaultAt ?? req.expiresAt, signals: [Decision.key(id)] } };
    }, ctx);
  }
  const nodeApproval = defineTask<Remote, { phase: "check" }, null>({
    name: "alter.node-approval", version: 1, initial: () => ({ phase: "check" }),
    phases: { async check({ input }, api, ctx) {
      const result = await evaluate({ id: input.requestId, name: input.tool, arguments: JSON.parse(input.argumentsJson) }, api, ctx, input);
      if (result?.sleep) {
        await api.commit(() => ({ status: "sleeping", checkpoint: { phase: "check" }, ...result.sleep }), ctx);
        return;
      }
      let answer: ApprovalAnswer | undefined;
      await api.commit(async tx => {
        const run = (await tx.doc(NodeRuns, api.conversationId)).byId[input.taskId]!;
        const review = (await tx.doc(Reviews, getMain().id)).byId[`permission-${api.taskId}`];
        answer = { type: "approval.answer", requestId: input.requestId, taskId: input.taskId,
          decision: result?.block ? "deny" : review?.user === "window" ? "once" : review?.user ?? "once",
          ...(result?.block && { note: review?.note || result.block }) };
        run.approvals["request-" + input.requestId]!.answer = answer;
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
      if (answer) sendAnswer(input.node, answer);
    } },
    abort: (_, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  const extension = defineExtension({
    name: "alter.broker", tasks: [review, expiry, nodeApproval],
    hooks: [hook(ToolTask, {
      async beforeTool(call, api, ctx) {
        if (call.name === "brain_bash" && registry.toolActions.has(call.name) && api.conversationId === getMain().id) {
          const usage = await evaluate(call, api, ctx, undefined, true);
          if (usage) return usage;
        }
        return evaluate(call, api, ctx);
      },
      async afterTool(call, result, api, ctx) {
        const action = registry.toolActions.get(call.name);
        const main = getMain();
        if (!action || registry.selector(action.capability)) await main.commit(async tx => {
          const { byTask, revisions } = await tx.doc(ToolLocations, api.conversationId);
          delete byTask[api.taskId];
          if (revisions) delete revisions[api.taskId];
        }, ctx);
        if (api.conversationId !== main.id || (!action && !result.isError)) return;
        const remind = await main.commit(async tx => {
          const id = `permission-${api.taskId}`;
          const history = await tx.doc(LeaseHistory, main.id);
          const leaseId = history.inFlight[id];
          if (leaseId) {
            history.byId[leaseId]![result.isError ? "failed" : "succeeded"]++;
            delete history.inFlight[id];
          }
          if (result.isError) {
            const { pending } = await tx.doc(Requests, main.id);
            if (!pending[id]?.deferred) delete pending[id];
            if (!pending[id + shellUsageSuffix]?.deferred) delete pending[id + shellUsageSuffix];
          }
          if (call.name === "brain_bash") {
            const window = await tx.doc(ShellWindow, main.id);
            if ((window.expiresAt ?? 0) > api.now() && !window.reminded) {
              window.reminded = true;
              return true;
            }
          }
        }, ctx);
        if (remind) return { ...result, output: [...result.output ?? [], { type: "text", text: "\n" + shellReminder }] };
      },
    })],
  });
  async function request(tx: Tx, task: TaskRecord, message: ApprovalRequest) {
    const { requestId, taskId, tool, effect, summary } = message;
    const runner = task.runner!;
    await tx.createTask(nodeApproval, { taskId, requestId, effect, summary, tool, node: runner.node,
      capability: "node:" + runner.harness, argumentsJson: JSON.stringify(message.args) ?? "null" },
    { conversationId: task.conversationId, ownership: { kind: "conversation" }, background: true });
  }
  return { extension, request };
}
