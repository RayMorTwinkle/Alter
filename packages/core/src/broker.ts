import type { ApprovalAnswer, ApprovalRequest } from "@alter/node-protocol";
import type { ApprovalCall, ApprovalContext, Judgment } from "./approval-model.ts";
import {
  Audit, builtinToolAction, CommandWindows, Decision, deferredMessage, expiredConfig, expiredMessage, expireRequest,
  isPlainCodexCommand, Requests, Reviewed, Reviews, shellChoices, shellPreview, shellReminder,
  shellUsageSuffix, shellUseTitle, ShellWindow, type AuditEntry,
} from "./broker-state.ts";
import { actionEffect, permitsBorrow, ToolLocations, type CapabilityRegistry, type ToolAction } from "./capabilities.ts";
import { commandApprovalBlock, declaredCommandEffect } from "./commands.ts";
import { approvalRoute, canonicalArguments } from "./effect-policy.ts";
import { activeLease, holdsLease, LeaseHistory, Leases } from "./leases.ts";
import { NodeRuns } from "./node-state.ts";
import {
  defineExtension, defineTask, hook, ToolTask,
  type Context, type Conversation, type ConversationId, type TaskId, type ToolExecutionApi, type Tx,
} from "./runtime.ts";
import { AllowedCapabilities, configFailure, configWriteFailure, type ApprovalMode } from "./settings.ts";
import { Ledger, ScopeDoc, TaskIdentity, Tasks, type PermissionItem, type TaskRecord } from "./state.ts";
import { recentUserText } from "./timeline.ts";
import { activeWake } from "./wake.ts";

export {
  answerUserPermission, approvalClocks, approvalCounts, approvalStats, Audit, builtinToolAction, choices,
  isApprovalDecision, recoverRequests, parseApprovalDecision, Requests, Reviews, withdrawNodeRequests,
  type ApprovalDecision, type AuditEntry, type MainUsage, type PermissionState, type Review,
} from "./broker-state.ts";

type RemoteCall = Pick<ApprovalRequest, "taskId" | "requestId" | "effect" | "summary" | "tool"> & {
  capability: string; node: string; argumentsJson: string;
};

type ToolCallInput = { id: string; parent?: { callId: string }; name: string; arguments: unknown };

function resolveDescriptor(registry: CapabilityRegistry, call: ToolCallInput, isMain: boolean, remote?: RemoteCall): ToolAction | undefined {
  if (remote) return { capability: remote.capability, action: call.name, effect: remote.effect };
  const builtin = builtinToolAction(call.name);
  const control = builtin?.control;
  if (builtin && (control || isMain) && (call.name !== "send_file" ||
      (call.arguments && typeof call.arguments === "object" && "recipient" in call.arguments))) {
    return builtin;
  }
  return registry.toolActions.get(call.name);
}

export function createBroker(
  getMain: () => Conversation,
  registry: CapabilityRegistry,
  timeout: number,
  defaultMs: number,
  mainControl: (name: string) => boolean,
  mode: () => ApprovalMode,
  judge: (statement: PermissionItem[], call: ApprovalCall, owner: { taskId?: string; wakeId?: string }, context?: ApprovalContext) => Promise<Judgment>,
  sendAnswer: (node: string, answer: ApprovalAnswer) => void,
  nodes: (tx: Tx) => Promise<Parameters<CapabilityRegistry["locations"]>[1]>,
) {
  const review = defineTask<{
    id: string; conversationId?: ConversationId; taskId?: string; wakeId?: string; toolTask: TaskId;
    statement: PermissionItem[]; tool: string; argumentsJson: string;
  }, { phase: "review" }, null>({
    name: "alter.approval-review", version: 1, initial: () => ({ phase: "review" }),
    phases: {
      async review({ input }, api, ctx) {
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
      },
    },
    abort: (_, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

  const expiry = defineTask<{ id: string }, { phase: "expire" }, null>({
    name: "alter.deferred-expiry", version: 1, initial: () => ({ phase: "expire" }),
    phases: {
      expire: ({ input }, api, ctx) => api.commit(async tx => {
        const main = getMain();
        const req = (await tx.doc(Requests, main.id)).pending[input.id];
        if (req && api.now() < req.expiresAt) return { status: "sleeping", checkpoint: { phase: "expire" }, until: req.expiresAt };
        if (req) await expireRequest(tx, main, req, api.now());
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx),
    },
    abort: (_, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

  async function evaluate(
    call: ToolCallInput,
    api: Pick<ToolExecutionApi, "now" | "conversationId" | "taskId" | "snapshot">,
    ctx: Context,
    remote?: RemoteCall,
    shellUsage = false,
  ) {
    const main = getMain();
    const isMain = api.conversationId === main.id;
    const descriptor = resolveDescriptor(registry, call, isMain, remote);
    const control = !remote && builtinToolAction(call.name)?.control === true;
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
    const { capability, action } = descriptor ?? { capability: "unknown", action: call.name };
    const client = !descriptor?.mainOnly && registry.commandCapabilities.get(capability);
    const commandEffect = isMain && client ? declaredCommandEffect(call) : undefined;
    const source = remote ? "node" : commandEffect ? "command" : "tool";
    const commandName = client && commandEffect ? client + " " + action.replaceAll("_", "-") : undefined;
    let effect = actionEffect(descriptor, call.arguments);

    return main.commit(async tx => {
      if (isMain && client && !commandEffect)
        return { block: "Use the capability command in brain_bash" };
      const task = (await tx.doc(Tasks, main.id)).byId[taskId];
      const leasedCall = isMain && !commandEffect && !descriptor?.mainOnly && registry.toolActions.has(call.name);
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

      // 1. Scope & execution location checks
      if (!isMain && task?.status !== "running") return block("Inactive task");
      if (identity?.agent && call.name !== "finish" && !identity.agent.tools.includes(call.name))
        return block("Tool not granted to this plugin");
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

      // 2. Previously decided / expired / deferred requests
      const { byId } = await tx.doc(Reviews, main.id);
      const result = byId[id];
      let req = pending[id];
      const configApproval = !remote && call.name === "brain_bash" && (req?.preview?.kind === "settings" || !!result?.approvalDigest);
      if (result?.ended) return result.ended === "expired" ? block(configApproval ? expiredConfig : expiredMessage)
        : block(deferredMessage(commandName || call.name, capability), "awaiting_approval");
      const user = result?.user;
      const priorEffect = req?.callEffect ?? result?.callEffect;
      if (priorEffect && !permitsBorrow(priorEffect, effect) && user !== "always" && user !== "capability" && user !== "deny") {
        delete pending[id];
        return block("Tool effect changed while awaiting approval; call the tool again");
      }
      if (user) {
        delete pending[id];
        if (user === "deny") {
          const note = result?.note;
          if (configApproval) return block(JSON.stringify(configFailure("denied", "用户拒绝了这次配置修改，文件未改动", "不要换方式重试", note)));
          return block(`The user declined this ${commandName || call.name} call. ${note ?? ""} Do not retry it; finish and report that it was declined.`, "denied");
        }
        record("allow");
        return;
      }

      // 3. Policy route & existing grants / windows
      const internal = control || (isMain && !remote && !leasedCall && mainControl(call.name) && call.name !== "send_file");
      const setting = mode();
      let approval: ReturnType<NonNullable<ToolAction["explicitApproval"]>>;
      try { approval = req?.onceOnly || shellUsage ? {} : descriptor?.explicitApproval?.(call.arguments); }
      catch (error) {
        return block(call.name === "brain_bash" ? JSON.stringify(configWriteFailure(error))
          : error instanceof Error ? error.message : "Could not preview this change");
      }
      let route = approval ? "ask" : approvalRoute(effect, { internal, permission: task?.permission, canReview: setting === "on" });
      if (route === "ask" && setting === "on" && remote?.capability === "node:codex" && call.name === "exec_command" &&
          isPlainCodexCommand(call.arguments)) route = "review";
      if (req && at >= req.expiresAt) { await expireRequest(tx, main, req, at); return block(configApproval ? expiredConfig : expiredMessage); }

      const scope = await tx.doc(ScopeDoc, api.conversationId);
      const always = await tx.doc(AllowedCapabilities, main.id);
      const shellWindowActive = always.capabilities.includes(capability) || ((await tx.doc(ShellWindow, main.id)).expiresAt ?? 0) > at;
      if (shellUsage && !req && shellWindowActive) return;
      if (!shellUsage && call.name === "brain_bash" && approval && !approval.preview && !req && byId[approvalId + shellUsageSuffix]?.user) {
        record("allow");
        return;
      }
      if (!shellUsage && call.name === "brain_bash" && approval && !approval.preview && !approval.digest && !req && shellWindowActive) {
        record("allow");
        return;
      }

      const granted = (call.name !== "brain_bash" && always.capabilities.includes(capability)) || (commandEffect
        ? (await tx.doc(CommandWindows, main.id)).grants.some(g => g.capability === capability && g.expiresAt > at)
        : leases ? holdsLease(leases, capability, leases.grants?.[capability])
        : scope.capabilities?.includes(capability));
      if (!granted && !isMain && audit.refused?.[`${taskId} ${call.name}`]) {
        delete pending[id];
        return block(`The user already declined ${call.name} in this task. Do not retry it; finish and report that the user declined.`);
      }
      if (!approval && (route === "allow" || granted || audit.last[id] === "allow" ||
          !descriptor?.reviewScope && scope.late.some(item => item.source === source && item.tool === call.name && item.expiresAt > at &&
            (item.effect ? permitsBorrow(item.effect, effect) : !descriptor?.effectFor)))) {
        delete pending[id];
        record("allow");
        return;
      }

      // 4. Create pending approval card & optionally invoke judge model
      if (!req) {
        const argumentsJson = canonicalArguments(call.arguments);
        if (!remote && Object.values(pending).some(r => r.source === source && r.taskId === taskId && r.deferred && r.tool === call.name &&
          !!r.choices === shellUsage && r.argumentsJson === argumentsJson && r.expiresAt > at)) {
          return block(deferredMessage(commandName || call.name, capability), "awaiting_approval");
        }
        const reviewedScope = descriptor?.reviewScope?.(call.arguments);
        let items = shellUsage ? [] : descriptor?.reviewScope ? (reviewedScope ? [reviewedScope] : []) :
          isMain ? (await recentUserText(tx, main.id, at) ?? []).map(purpose => ({ tool: "", target: "", purpose })) : scope.items;
        if (remote && task && !items.length) items = [{ tool: call.name, target: task.cwd ?? "", purpose: task.brief }];
        const checking = route === "review" && items.length > 0;
        const reason = shellUsage ? shellUseTitle : remote?.summary || task?.brief || "Main session tool call";
        pending[id] = {
          id, toolTask: api.taskId, taskId, audience: "user", capability, tool: call.name, callEffect: effect,
          source, scope: !isMain ? "task" : commandEffect ? "command-window" : key ? "lease" : "main",
          argumentsJson, ...(key && { leaseId: leaseId ?? key }), reason: (borrower ? "插件 " + borrower + " 借用：" : "") + reason, expiresAt: at + timeout,
          statement: items.map((item, index) => ({ ...item, isNew: scope.shown !== undefined && index >= scope.shown })),
          ...(!remote && { defaultAt: at + (approval ? timeout : Math.min(defaultMs, timeout)) }), ...(checking && { checking: true }),
          ...(commandName && { title: commandName }),
          ...(shellUsage ? { choices: [...shellChoices], title: shellUseTitle, commandLine: shellPreview(call.arguments) } :
            approval && {
              onceOnly: true, ...(approval.preview ? { preview: approval.preview } :
                call.name === "brain_bash" && { commandLine: shellPreview(call.arguments) }),
              ...(approval.digest && { approvalDigest: approval.digest }),
            }),
        };
        req = pending[id]!;
        byId[id] = { taskId, tool: call.name, source, scope: req.scope, ...(req.leaseId && { leaseId: req.leaseId }),
          ...(checking && { itemCount: items.length }) };
        if (checking) {
          await tx.createTask(review, {
            id, taskId, ...(!remote && { conversationId: api.conversationId }), ...(task?.wakeId && { wakeId: task.wakeId }),
            toolTask: api.taskId, statement: items, tool: call.name, argumentsJson,
          }, { ownership: { kind: "conversation" }, background: true });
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
          (await tx.doc(Ledger, main.id)).entries.push({
            taskId, at, summary: `审批模型放行：${call.name}（${result.judgment.reason}）`,
            refs: [{ kind: "approval", ref: id }],
          });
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

  const nodeApproval = defineTask<RemoteCall, { phase: "check" }, null>({
    name: "alter.node-approval", version: 1, initial: () => ({ phase: "check" }),
    phases: {
      async check({ input }, api, ctx) {
        const result = await evaluate({ id: input.requestId, name: input.tool, arguments: JSON.parse(input.argumentsJson) }, api, ctx, input);
        if (result?.sleep) {
          await api.commit(() => ({ status: "sleeping", checkpoint: { phase: "check" }, ...result.sleep }), ctx);
          return;
        }
        let answer: ApprovalAnswer | undefined;
        await api.commit(async tx => {
          const run = (await tx.doc(NodeRuns, api.conversationId)).byId[input.taskId]!;
          const rev = (await tx.doc(Reviews, getMain().id)).byId[`permission-${api.taskId}`];
          answer = {
            type: "approval.answer", requestId: input.requestId, taskId: input.taskId,
            decision: result?.block ? "deny" : rev?.user === "window" ? "once" : rev?.user ?? "once",
            ...(result?.block && { note: rev?.note || result.block }),
          };
          run.approvals["request-" + input.requestId]!.answer = answer;
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
        if (answer) sendAnswer(input.node, answer);
      },
    },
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
    await tx.createTask(nodeApproval, {
      taskId, requestId, effect, summary, tool, node: runner.node,
      capability: "node:" + runner.harness, argumentsJson: JSON.stringify(message.args) ?? "null",
    }, { conversationId: task.conversationId, ownership: { kind: "conversation" }, background: true });
  }

  return { extension, request };
}
