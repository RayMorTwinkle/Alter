import { matches, nativeSessionForTask, nativeSessionKey, resolveTaskSession, taskReplyPrefix, taskSessionStatus, TaskMessageError, type NativeSessionTarget } from "./task-messages.ts";
import { nativeSessionManagement, SessionManagement } from "./session-management.ts";
import { finishReminder, headlineFromSummary, reportContent, settleTask } from "./task-lifecycle.ts";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { defineDocFamily } from "@earendil-works/pi-durable";
import { attachmentPrompt, type Attachment } from "./attachments.ts";
import { interacted } from "./feedback-settings.ts";
import { createWorkspace, existingWorkspace, workspacePath } from "@alter/task-workspace";
import { maxTaskReportLength, saveTaskReport, unescapeNewlines } from "@alter/task-workspace/report";
import type { TaskEnd } from "@alter/node-protocol";
import { harnessSchema, NodeRuns, type NodeRunner } from "./node-state.ts";
import type { NodeHub } from "./nodes.ts";
import { hasArgument, missingArguments, withStrictToolArguments } from "./tool-validation.ts";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { contentText } from "@earendil-works/pi-ai";
import { proactivePrinciple, recordAdoption } from "./heartbeat-state.ts";
import { Runs } from "./heartbeat-runs.ts";
import { activeHeartbeat, recentUserText, submitWake } from "./timeline.ts";
import { LeaseHistory, Leases } from "./leases.ts";
import { Audit, Requests, withdrawNodeRequests } from "./broker.ts";
import type { inputClock } from "./clock.ts";
import {
  configure, context, defineExtension, defineSignal, defineTask, defineTool, GenerationTask, hook, hookTask, InboxDoc, LiveDoc, ProviderDoc, reply,
  ROOT_CONVERSATION_ID, SubmissionSettled, type Conversation, type ConversationHandle, type ConversationId, type Cursor, type Harness, type Extension, type ModelRef, type ModelThinkingLevel, type TaskId, type Tx, type ToolExecutionApi, type Context, type YieldDecision,
} from "./runtime.ts";
import { activeWake, Wakes } from "./wake.ts";
import { budgetExhausted } from "./usage.ts";
import { Ledger, ScopeDoc, TaskIdentity, Tasks, taskSource, type TaskRecord } from "./state.ts";
import { findTask } from "./history.ts";
import { startWorkspace, taskResult } from "./task-workspace.ts";

const nonempty = str({ minLength: 1 });
const reminder = finishReminder;
const maxReminders = 3;
export const workerInstructions = "Carry out the assigned brief using the enabled plugin tools. " +
  "Call the tool directly; the system handles approval. If approval is pending, work on something else or finish and report. " +
  "Do not retry a declined operation using another tool or task. " + reminder;

const ReviewAnswer = defineTask<null, { phase: "review" }, YieldDecision>({
  name: "alter.review-answer", version: 1, initial: () => ({ phase: "review" }),
  phases: {
    review: (_, runtime, ctx) => runtime.commit(async tx => {
      const identity = await tx.doc(TaskIdentity, runtime.conversationId);
      const retry = identity.reminders < maxReminders;
      if (retry) identity.reminders++;
      return { status: "terminal", outcome: { status: "completed", result: retry ? { continue: reminder } : {} } };
    }, ctx),
  },
  abort: (_, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

export const ExplorationEnded = defineSignal({ name: "alter.exploration-ended", version: 1, schema: bool() });

async function report(tx: Tx, main: ConversationHandle, task: TaskRecord, taskId: string, at: number, summary: string, fullReportPath?: string) {
  if (task.heartbeatReview !== undefined) {
    await tx.signal(task.heartbeatReview, ExplorationEnded, taskId, true);
    return;
  }
  const failed = task.status === "failed" || task.status === "interrupted";
  if (!failed && task.heartbeatAt !== undefined) {
    const refused = (await tx.doc(Audit, main.id)).refused ?? {};
    if (!Object.keys(refused).some(key => key.startsWith(taskId + " "))) await recordAdoption(tx, task.heartbeatId ?? task.heartbeatAt);
  }
  if (summary.length > maxTaskReportLength) {
    const path = fullReportPath ?? await saveTaskReport(summary);
    const location = path ? `完整报告已保存到 ${path}` : "完整报告未能写入文件。";
    summary = summary.slice(0, maxTaskReportLength).replace(/[\uD800-\uDBFF]$/u, "") + "\n\n" + location;
  }
  const text = `task ${taskId} ${failed ? task.status : "finished"}: ${summary}`;
  const source = taskSource(task);
  const run = task.heartbeatId ? (await tx.doc(Runs, task.heartbeatId, null)).run : undefined;
  const heartbeatAt = run?.at ?? task.heartbeatAt;
  const details = [
    "任务简报：" + Array.from(task.brief.trim()).slice(0, 800).join(""),
    "任务来源：" + { heartbeat: "巡检", scheduled: "定时", user: "用户委托" }[source],
    heartbeatAt === undefined ? "" : "巡检时间：" + new Date(heartbeatAt).toISOString(),
    run?.conclusion ? "巡检结论摘录：" + Array.from(run.conclusion.trim()).slice(0, 1000).join("") : "",
  ].filter(Boolean).join("\n");
  await submitWake(tx, main, { id: `${failed ? "failure" : "report"}-${taskId}`, kind: "alter.task-report",
    at, content: reportContent(details + "\n\n" + text),
    data: { taskId, at, text, source, ...(task.heartbeatId && { heartbeatId: task.heartbeatId }), ...(heartbeatAt !== undefined && { heartbeatAt }),
      ...(task.runner && { runner: task.runner }), ...(task.originSilent && { originSilent: true }), ...(task.wakeId && { wakeId: task.wakeId }), ...(task.watch && { wakeSource: "watch" }) } });
}

export async function endNodeTask(tx: Tx, main: ConversationHandle, taskId: string, task: TaskRecord, at: number,
  status: TaskEnd["status"], result: TaskEnd["report"], source: TaskEnd["reportSource"]) {
  const summary = task.runner?.harness === "pi" && source === "failure" ? result.summary : unescapeNewlines(result.summary);
  if (!settleTask(task, status, at, status === "completed" ? undefined : summary)) return;
  const headline = task.headline ?? headlineFromSummary(summary);
  if (headline) task.headline = headline;
  task.reportSource = source;
  await withdrawNodeRequests(tx, main.id, taskId);
  const run = (await tx.doc(NodeRuns, task.conversationId)).byId[taskId];
  const artifacts = run?.artifacts ? [...new Set([...run.artifacts, ...(result.artifacts ?? [])])] : result.artifacts;
  if (status === "interrupted" && run?.stopping) task.stopped = true;
  if (run) delete run.artifacts;
  const native = nativeSessionForTask(task);
  if (native) {
    const { overrides } = await tx.doc(SessionManagement, main.id);
    const { byId } = await tx.doc(Tasks, main.id);
    if (!nativeSessionManagement(overrides, byId)(native)) return;
  }
  const filed = await taskResult(tx, taskId, task, { ...result, summary, artifacts });
  (await tx.doc(Ledger, main.id)).entries.push({ taskId, at, ...filed });
  await report(tx, main, task, taskId, at, filed.summary, result.fullReportPath);
}

const finish = defineTool({
  name: "finish", description: "Complete the task, record references, and report to main. Provide a headline in Chinese of at most 30 characters stating the result in one sentence. Call this tool alone.",
  parameters: obj({ summary: nonempty, refs: arr(obj({ kind: nonempty, ref: nonempty })), headline: opt(str({ minLength: 1, maxLength: 30, pattern: "^[^\\r\\n\\u2028\\u2029]+$" })) }),
  replay: "safe",
  execute: (args, api, ctx) => finishTask(args.summary, args.refs, api, ctx, args.headline),
});

export async function finishTask(raw: string, refs: { kind: string; ref: string }[], api: ToolExecutionApi, ctx: Context, headline?: string) {
  const summary = unescapeNewlines(raw);
  if ((await api.snapshot(LiveDoc, api.conversationId, ctx))?.tools?.length !== 1) return reply("Call finish alone.", true);
  const main = (await api.conversation(ROOT_CONVERSATION_ID, ctx))!;
  return api.commit(async tx => {
    const { taskId } = await tx.doc(TaskIdentity, api.conversationId);
    const task = (await tx.doc(Tasks, main.id)).byId[taskId]!;
    if (task.status !== "running") return { ...reply(task.status), control: { terminate: true } };
    if ((await tx.doc(InboxDoc, api.conversationId)).items.some(item => item.mode === "steer")) {
      return reply("Read the incoming task message before calling finish.", true);
    }
    const ledger = await tx.doc(Ledger, main.id);
    const at = api.now();
    settleTask(task, "completed", at);
    const title = headline?.trim() || headlineFromSummary(summary);
    if (title) task.headline = title;
    if (task.watch) task.watch.finished = true;
    const filed = await taskResult(tx, taskId, task, { summary, refs });
    await report(tx, main, task, taskId, at, filed.summary);
    ledger.entries.push({ taskId, at, ...filed });

    return { ...reply(summary), control: { terminate: true } };
  }, ctx);
}

export const TaskTools = defineExtension({
  name: "alter.task-tools", tasks: [ReviewAnswer],
  hooks: [hook(GenerationTask, { onYield: () => ({ tasks: [hookTask(ReviewAnswer, null)] }) })],
  tools: [finish],
});

export async function clearRequests(tx: Tx, mainId: ConversationId, taskId: string, keepDeferred = false) {
  const { pending } = await tx.doc(Requests, mainId);
  for (const request of Object.values(pending)) {
    if (request.taskId === taskId && !(keepDeferred && request.deferred)) delete pending[request.id];
  }
}

async function failTask(tx: Tx, main: ConversationHandle, taskId: string, failure: string, at: number, aborted = false) {
  const task = (await tx.doc(Tasks, main.id)).byId[taskId]!;
  if (!settleTask(task, "failed", at, failure)) return;
  await clearRequests(tx, main.id, taskId, !aborted);
  const filed = await taskResult(tx, taskId, task, { summary: failure, refs: [] });
  if (filed.summary !== failure) (await tx.doc(Ledger, main.id)).entries.push({ taskId, at, ...filed });
  if (!aborted || task.heartbeatReview !== undefined) await report(tx, main, task, taskId, at, filed.summary);
}

// The background task owns the conversation and sleeps until its brief settles. Main stays available.
export const BackgroundTask = defineTask<{ taskId: string; timePrefix?: string }, { phase: "start" | "settled" }, null, {
  onTaskEnd(taskId: string): Promise<void>;
}>({
  name: "alter.background-task", version: 1, initial: () => ({ phase: "start" }),
  phases: {
    async start({ input }, runtime, ctx) {
      const task = (await runtime.snapshot(Tasks, runtime.conversationId, ctx))!.byId[input.taskId]!;
      const child = (await runtime.conversation(task.conversationId, ctx))!;
      await runtime.commit(async tx => {
        if ((await tx.doc(Tasks, runtime.conversationId)).byId[input.taskId]!.status !== "running") {
          return { status: "terminal", outcome: { status: "aborted" } };
        }
        await child.submit(tx, {
          type: "input", content: input.timePrefix ? input.timePrefix + "\n" + task.brief : task.brief,
          entry: { kind: "alter.task-brief", data: { text: task.brief } }, requestId: `brief-${input.taskId}`,
          notify: { taskId: runtime.taskId, key: "settled" },
        });
        return { status: "sleeping", checkpoint: { phase: "settled" }, signals: [SubmissionSettled.key("settled")] };
      }, ctx);
    },
    async settled({ input }, runtime, ctx) {
      const receipt = await runtime.readSignal(SubmissionSettled, "settled", ctx);
      const main = (await runtime.conversation(runtime.conversationId, ctx))!;
      const task = (await runtime.snapshot(Tasks, main.id, ctx))!.byId[input.taskId]!;
      const child = (await runtime.conversation(task.conversationId, ctx))!;
      // A steering input at a final-answer boundary can start a successor run.
      await child.waitForIdle(ctx);
      await runtime.hooks.each("onTaskEnd", end => end(input.taskId));
      await runtime.commit(async tx => {
        const unanswered = receipt && "value" in receipt && receipt.value.status === "unanswered" ? receipt.value : undefined;
        const failure = unanswered?.detail === budgetExhausted ? budgetExhausted : unanswered?.reason ?? "No finish after the reminder limit";
        await failTask(tx, main, input.taskId, failure, runtime.now());
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
    },
  },
  async abort({ input }, runtime, ctx) {
    const task = (await runtime.snapshot(Tasks, runtime.conversationId, ctx))!.byId[input.taskId]!;
    // Ownership of a reused conversation still points to its original worker.
    if (task.continuedFrom) await (await runtime.conversation(task.conversationId, ctx))!.abort(ctx);
    await runtime.hooks.each("onTaskEnd", end => end(input.taskId));
    const main = (await runtime.conversation(runtime.conversationId, ctx))!;
    return runtime.commit(async tx => {
      await failTask(tx, main, input.taskId, "aborted", runtime.now(), true);
      return { status: "terminal", outcome: { status: "aborted" } };
    }, ctx);
  },
});

type DispatchArgs = Pick<TaskRecord, "runner" | "cwd" | "brief" | "context" | "permission" | "continuedFrom" | "triggerSource" | "heartbeatId" | "heartbeatAt"> & {
  thinking?: ModelThinkingLevel; userReply?: true; exactUserMessage?: true;
};
class TaskWorkspaceError extends Error {}
export function createDispatcher(extensions: Extension[], model: ModelRef, clock: ReturnType<typeof inputClock>,
  resolveThinking: (requested?: ModelThinkingLevel) => ModelThinkingLevel, nodes: NodeHub, workspaceRoot: () => string) {
  return async (tx: Tx, mainId: ConversationId, taskId: string, args: DispatchArgs,
    watch?: { createWorker: () => Promise<TaskId>; settings: NonNullable<TaskRecord["watch"]>; tools: Extension; instructions: string }) => {
    const tasks = await tx.doc(Tasks, mainId);
    if (await findTask(tx, mainId, taskId)) return;
    const stamp = clock();
    const inputs = args.exactUserMessage ? [] : await recentUserText(tx, mainId, stamp.at);
    const wake = !args.triggerSource && !args.userReply ? await activeWake(tx, mainId, stamp.at) : undefined;
    const originSilent = wake && (await tx.doc(Wakes, mainId)).silent?.[wake.wakeId];
    const inspection = args.heartbeatId ? { heartbeatId: args.heartbeatId, heartbeatAt: args.heartbeatAt ?? stamp.at } :
      args.triggerSource || args.userReply ? undefined : await activeHeartbeat(tx, mainId);
    const brief = inspection && !args.heartbeatId ? args.brief + "\n" + proactivePrinciple : args.brief;
    const previous = args.continuedFrom ? await findTask(tx, mainId, args.continuedFrom) : undefined;
    const goal = previous?.goal; // Preserve read-only scope when resuming historical research.
    const runner: NodeRunner | undefined = previous?.runner
      ? { node: previous.runner.node, harness: previous.runner.harness, reason: "沿用原任务的电脑和代理", picked: "explicit" }
      : args.runner;
    let cwd = args.userReply && args.cwd ? args.cwd : previous?.cwd ?? args.cwd;
    if (!runner) {
      try {
        // pi-durable runs the commit callback once, then sends its prepared writes to storage.
        // Storage errors fail the session without rerunning this callback.
        cwd = cwd === undefined ? await createWorkspace(workspacePath(workspaceRoot()), stamp.date, args.brief) : await existingWorkspace(cwd);
      } catch (error) {
        throw new TaskWorkspaceError("Cannot prepare task workspace: " + (error instanceof Error ? error.message : String(error)));
      }
    }
    const at = !runner && !previous && args.context === "fork" ? await tx.latestEntryId(mainId) : undefined;
    if (previous) {
      const identity = await tx.doc(TaskIdentity, previous.conversationId);
      const latest = tasks.byId[identity.taskId] ?? await findTask(tx, mainId, identity.taskId) ?? previous;
      if (latest.status === "running" || latest.status === "queued") throw new Error(`Conversation is running as ${identity.taskId}; use task_message`);
      const end = await tx.latestEntryId(previous.conversationId);
      if (end !== undefined && tasks.byId[identity.taskId]) tasks.byId[identity.taskId]!.lastEntry = end;
    }
    const worker = runner ? await tx.createTask(nodes.worker, runner.node, { ownership: { kind: "conversation" }, background: true })
      : watch ? await watch.createWorker() : await tx.createTask(BackgroundTask, { taskId, ...(!args.exactUserMessage && { timePrefix: stamp.prefix }) }, {
      ownership: { kind: "conversation" }, background: true,
    });
    const options = { ownership: { kind: "task" as const, taskId: worker } };
    const childId = previous?.conversationId ?? (at === undefined
      ? await tx.createConversation(options) : await tx.forkConversation(mainId, at, options)).id;
    const thinking = runner ? args.thinking ?? previous?.thinking ?? "high" : resolveThinking(args.thinking);
    if (!runner) await configure(tx, childId, {
      model, thinkingLevel: thinking, tools: null, modelTools: null, maxTurns: 40,
      extensions: watch ? extensions.map(ext => ext === TaskTools ? watch.tools : ext) : extensions,
      ...(watch ? { compaction: { enabled: false } } : previous?.watch ? { compaction: null } : {}),
      instructions: (watch?.instructions ?? (goal ? "完成只读调研后汇报结果。 " + reminder : workerInstructions)) +
        "\n任务工作目录为 " + JSON.stringify(cwd) + "。默认在这里读写任务文件。需要路径的工具请传绝对路径。",
    });
    if (inspection || previous?.heartbeatAt !== undefined) {
      const provider = await tx.doc(ProviderDoc, childId);
      const session = provider.sessionId.replace(/^heartbeat-/, "");
      provider.sessionId = inspection ? "heartbeat-" + session : session;
    }
    const identity = await tx.doc(TaskIdentity, childId);
    if (!runner && args.thinking === undefined) identity.usesDefaultThinking = true;
    else delete identity.usesDefaultThinking;
    const scope = await tx.doc(ScopeDoc, childId);
    scope.items = inputs ? [...inputs.map(purpose => ({ tool: "", target: "", purpose })),
      { tool: "", target: "任务 brief", purpose: brief }] : [];
    if (previous) {
      scope.late = [];
      delete scope.capabilities;
      delete scope.shown;
    }
    const scheduled = args.triggerSource === "scheduled" || wake?.wakeSource === "schedule";
    if (scheduled) identity.scheduled = true;
    else delete identity.scheduled;
    delete identity.watchWakeId;
    identity.taskId = taskId;
    if (wake) identity.wakeId = wake.wakeId;
    else delete identity.wakeId;
    identity.reminders = 0;
    const permission = inspection && args.permission === "full" ? "restricted" : args.permission;
    const resume = previous?.nativeSessionId ?? (!previous || args.userReply ? args.runner?.session : undefined);
    if (runner) {
      const runs = await tx.doc(NodeRuns, childId);
      runs.byId[taskId] = { ackSeq: 0, messages: [], approvals: {}, start: {
        type: "task.start", taskId, harness: runner.harness, brief, permission,
        ...(cwd && { cwd }), ...(resume && { resume }), ...(args.exactUserMessage && { userMessage: true }),
        ...(thinking === "low" || thinking === "medium" || thinking === "high" || thinking === "max" ? { thinking } : {}),
      } };
      await tx.appendEntry(childId, { kind: "alter.node-event", data: { kind: "user", at: stamp.at, text: args.brief } });
    }
    const task: TaskRecord = tasks.byId[taskId] = {
      ...(runner && { runner }), ...(cwd && { cwd }), worker, ...(originSilent && { originSilent: true }), ...(scheduled && { triggerSource: "scheduled" }), ...(watch && { watch: watch.settings }),
      ...(wake && { wakeId: wake.wakeId }), conversationId: childId, brief, context: args.context, createdAt: stamp.at, thinking,
      permission, status: runner ? "queued" : "running", ...(!runner && { startedAt: stamp.at }),
      ...inspection, ...(goal && { proactive: true, goal: { ...goal } }),
      ...(args.continuedFrom && { continuedFrom: args.continuedFrom }),
      ...(previous && resume && { nativeSessionId: resume }),
    };
    if (!runner) await startWorkspace(tx, taskId, task);
  };
}

const autoReport = "。结束后报告会自动送回并唤醒你，本轮直接回复用户即可，不要轮询 task_status。";
const copyTask = (task?: TaskRecord): TaskRecord | undefined => task && JSON.parse(JSON.stringify(task));

export function dispatchTool(dispatch: ReturnType<typeof createDispatcher>, nodes: NodeHub) {
  return withStrictToolArguments(defineTool({
    name: "dispatch_task", description: "写代码、改文件或使用电脑上的编程代理时，传 runner: {}，也可用 runner.node 指定电脑。省略 runner.harness 时自动选择，优先用用户在这台电脑上习惯的执行器，默认 pi。仅在用户明确要求或任务确实需要时指定 runner.harness。不确定哪些可用时先查 node_status。使用日历、邮件等 Alter 能力时省略 runner，并提供 context 和 permission。节点任务默认 fresh 和 restricted。内置 pi 在 restricted 下可读取和修改文件，无需逐次审批，禁用 bash。新任务会创建工作目录，也可传绝对路径 cwd 使用现有目录。续接 node_sessions 查到的会话时指定 runner.node、runner.harness 和 runner.session。续接已结束的 Alter 任务时用 continue_from，并省略 context、permission、runner 和 cwd。",
    parameters: obj({
      brief: nonempty, context: opt(oneOf(["fork", "fresh"])), permission: opt(oneOf(["restricted", "auto", "full"])),
      runner: opt(obj({ node: opt(nonempty), harness: opt(harnessSchema), session: opt(nonempty) })), cwd: opt(nonempty),
      continue_from: opt(nonempty), thinking: opt(oneOf(["low", "medium", "high", "max"])),
    }),
    replay: "safe",
    async execute({ brief, context, permission, continue_from, thinking, runner, cwd }, api, ctx) {
      const taskId = `task-${api.taskId}`;
      const receipt = async (task: TaskRecord) => {
        if (!task.runner) return reply(taskId);
        const { node, harness, reason } = task.runner;
        const label = (await nodes.all()).find(n => n.id === node)?.name ?? node;
        const native = nativeSessionForTask(task);
        const management = native && await api.snapshot(SessionManagement, api.conversationId, ctx);
        const report = native && management && management.overrides[nativeSessionKey(native)] === false
          ? "。这个会话已取消接管，结束后不会自动汇报。" : autoReport;
        return reply(taskId + (task.status === "queued" ? " 已排队，电脑上线后开始。" : " 已开始。") +
          `${label} / ${harness}${reason ? "，" + reason : ""}` + report);
      };
      const existing = await api.commit(async tx => copyTask(await findTask(tx, api.conversationId, taskId)), ctx);
      if (existing) return receipt(existing);
      let target: NodeRunner | undefined;
      if (continue_from) {
        const chain = await api.commit(async tx => {
          const previous = await findTask(tx, api.conversationId, continue_from);
          if (!previous) return;
          const identity = await tx.doc(TaskIdentity, previous.conversationId);
          return { previous: copyTask(previous)!, latest: copyTask(await findTask(tx, api.conversationId, identity.taskId) ?? previous)!, id: identity.taskId };
        }, ctx);
        if (!chain) return reply("Unknown task", true);
        const { previous, latest, id } = chain;
        target = previous.runner;
        if (latest.status === "running" || latest.status === "queued") return reply(`Task ${id} is running; use task_message`, true);
        if (target && !previous.nativeSessionId) return reply("Node task has no native session to resume", true);
        await api.waitForTask(latest.worker, ctx);
        context = previous.context;
        permission = previous.permission;
      }
      // An external agent never sees Alter's conversation, so fork means nothing to it.
      if (runner && !context) context = "fresh";
      // The external agent still asks before acting; restricted routes every ask to approval.
      if (runner && !permission) permission = "restricted";
      const result = await api.commit(async tx => {
        if (runner) {
          const selected = await nodes.selectRunner(tx, runner);
          if ("error" in selected) return reply(selected.error, true);
          target = selected.runner;
        } else if (target && !(await nodes.list(tx)).some(n => n.id === target!.node)) {
          return reply("找不到原任务的电脑", true);
        }
        const args = { brief, thinking, context: context!, permission: permission!, continuedFrom: continue_from, runner: target, cwd };
        try { await dispatch(tx, api.conversationId, taskId, args); }
        catch (error) {
          if (error instanceof TaskWorkspaceError) return reply(error.message, true);
          throw error;
        }
        const leases = await tx.doc(Leases, api.conversationId);
        const history = await tx.doc(LeaseHistory, api.conversationId);
        for (const id of Object.values(leases.records ?? {})) history.byId[id]!.dispatched = true;
      }, ctx);
      if (result) return result;
      if (target) {
        await nodes.flush(target.node);
        return receipt((await api.snapshot(Tasks, api.conversationId, ctx))!.byId[taskId]!);
      }
      return reply(taskId);
    },
  }), args => {
    if (args.continue_from !== undefined) {
      if (hasArgument(args, ["context", "permission", "runner"])) return 'omit "context", "permission" and "runner" when "continue_from" is provided (they are inherited)';
      if (args.cwd !== undefined) return 'omit "cwd" when "continue_from" is provided (the task directory is inherited)';
      return;
    }
    if (args.runner !== undefined) {
      if (args.runner.session && !args.runner.node) return 'provide "runner.node" when resuming "runner.session"';
      return;
    }
    return missingArguments(args, ["context", "permission"], 'when creating a new task without "continue_from" or "runner"');
  });
}

const clip = (value: string, limit: number) => value.length <= limit ? value : value.slice(0, limit - 1) + "…";

async function taskActivity(tx: Tx, taskId: string, task: TaskRecord) {
  if (task.runner) {
    const run = (await tx.doc(NodeRuns, task.conversationId)).byId[taskId]!;
    return { latestMessage: run.latestText && { source: taskId, text: run.latestText }, latestTool: run.latestTool };
  }
  const first = (await tx.submissionByRequest(task.conversationId, `brief-${taskId}`))?.entry;
  let latestMessage: { source: string; text: string } | undefined;
  let latestTool: { name: string; arguments: string } | undefined;
  let cursor: Cursor | undefined;
  if (first === undefined) return {};
  do {
    const page = await tx.scanEntries({ conversationId: task.conversationId, minEntryId: first, maxEntryId: task.lastEntry }, 32, cursor);
    for (const entry of page.items) {
      for (const msg of (entry.model ?? []).toReversed()) {
        if (msg.role !== "assistant") continue;
        const text = contentText(msg.content);
        if (!latestMessage && text) latestMessage = { source: taskId, text: clip(text, 300) };
        const tool = msg.content.findLast(part => part.type === "toolCall");
        if (!latestTool && tool) latestTool = { name: tool.name, arguments: clip(JSON.stringify(tool.arguments), 200) };
      }
    }
    cursor = page.next;
  } while (cursor && !(latestMessage && latestTool));
  return { latestMessage, latestTool };
}

export const taskStatus = defineTool({
  name: "task_status", description: "List tasks, or inspect one task's latest assistant text, tool call and pending approvals.",
  parameters: obj({ taskId: opt(nonempty) }), replay: "safe",
  execute: ({ taskId }, api, ctx) => api.commit(async tx => {
    const tasks = (await tx.doc(Tasks, api.conversationId)).byId;
    const summary = (id: string, task: TaskRecord) => ({
      taskId: id, status: task.status, cwd: task.cwd, ...(task.runner && { runner: task.runner,
        nativeSessionId: task.nativeSessionId, reportSource: task.reportSource }), brief: clip(task.brief, 200), thinking: task.thinking,
      ...(task.continuedFrom && { continuedFrom: task.continuedFrom }),
    });
    if (!taskId) {
      const { overrides } = await tx.doc(SessionManagement, api.conversationId);
      const managed = nativeSessionManagement(overrides, tasks);
      return reply(JSON.stringify(Object.entries(tasks).flatMap(([id, task]) => {
        const native = nativeSessionForTask(task);
        return !native || managed(native) ? [summary(id, task)] : [];
      })));
    }
    const task = await findTask(tx, api.conversationId, taskId);
    if (!task) return reply("Unknown task", true);
    const { pending } = await tx.doc(Requests, api.conversationId);
    const requests = Object.values(pending).filter(req => req.taskId === taskId && !req.checking).map(req => ({
      id: req.id, audience: req.audience, tool: req.tool, arguments: clip(req.argumentsJson, 200),
      remainingMs: Math.max(0, req.expiresAt - api.now()),
    }));
    // Models tend to poll a task they just started; the report wakes main anyway.
    if ((task.status === "running" || task.status === "queued") && !requests.length && task.wakeId !== undefined &&
      (await activeWake(tx, api.conversationId, api.now()))?.wakeId === task.wakeId) {
      const native = nativeSessionForTask(task);
      const { overrides } = await tx.doc(SessionManagement, api.conversationId);
      if (!native || nativeSessionManagement(overrides, tasks)(native)) {
        return reply(`${taskId} 是本轮刚派出的任务，仍在${task.status === "queued" ? "排队" : "运行"}${autoReport}`, true);
      }
    }
    const activity = await taskActivity(tx, taskId, task);
    const failure = task.failure && clip(task.failure, 200);
    return reply(JSON.stringify({ ...summary(taskId, task), ...activity, failure, pending: requests }));
  }, ctx),
});

async function steerTask(tx: Tx, taskId: string, task: TaskRecord, child: ConversationHandle, requestId: string, message: string, at: number) {
  if (task.runner) {
    const run = (await tx.doc(NodeRuns, child.id)).byId[taskId]!;
    if (run.messages.some(m => m.id === requestId)) return "queued";
    if (task.status !== "queued" && task.status !== "running") return "ended";
    if (run.stopping) return "stopping";
    run.messages.push({ id: requestId, text: message });
    await tx.appendEntry(child.id, { kind: "alter.node-event", data: { kind: "user", text: message, at } });
    return "queued";
  }
  if (await tx.submissionByRequest(child.id, requestId)) return "queued";
  if (task.status !== "running") return "ended";
  const live = await tx.doc(LiveDoc, child.id);
  if (task.watch && !live.run) return "sleeping";
  if (!await tx.submissionByRequest(child.id, `brief-${taskId}`)) return "starting";
  if (!live.run) return "ended";
  await child.submit(tx, { type: "input", whenBusy: "steer", whenIdle: "reject", content: message,
    requestId, entry: { kind: "alter.task-message", data: { taskId } } });
  task.messages ??= [];
  task.messages.push({ text: message, at });
  return "queued";
}

export const taskMessage = (nodes: NodeHub) => defineTool({
  name: "task_message", description: "Send a steering message for the running task's next model turn.",
  parameters: obj({ taskId: nonempty, message: nonempty }), replay: "safe",
  async execute({ taskId, message }, api, ctx) {
    const task = await api.commit(async tx => copyTask(await findTask(tx, api.conversationId, taskId)), ctx);
    if (!task) return reply("Unknown task", true);
    if (task.status !== "running" && task.status !== "queued") {
      return reply(task.runner ? "Task has ended" : "Task has ended; use dispatch_task with continue_from", true);
    }
    const child = (await api.conversation(task.conversationId, ctx))!;
    const requestId = `message-${api.taskId}`;
    const result = await api.commit(async tx => {
      const record = await findTask(tx, api.conversationId, taskId) ?? task;
      const status = await steerTask(tx, taskId, record, child, requestId, message, api.now());
      if (status === "queued") return reply("Message queued");
      if (status === "starting") return { sleep: { until: api.now() + 10 } };
      if (status === "sleeping") return reply("Watch is sleeping", true);
      if (status === "stopping") return reply("Task is stopping", true);
      return reply(task.runner ? "Task has ended" : "Task has ended; use dispatch_task with continue_from", true);
    }, ctx);
    if (task.runner) await nodes.flush(task.runner.node);
    return result;
  },
});

const TaskReplies = defineDocFamily<{ taskId?: string; node?: string }, null>({ kind: "alter.task-reply", version: 1,
  family: true, scope: "session", initial: () => ({}), checkpointWhen: () => false });
type TaskReplyResult = { taskId: string; node?: string } | { error: string; status?: number } | { wait: TaskId } | { starting: true };

export function createTaskReplies(main: Conversation, harness: Harness, nodes: NodeHub, dispatch: ReturnType<typeof createDispatcher>, now: () => number) {
  return async (target: string | NativeSessionTarget, text: string, requestId: string, files?: readonly Attachment[], options?: { fresh?: true }) => {
    const message = files?.length ? [text, attachmentPrompt(files)].filter(Boolean).join("\n\n") : text;
    const targetRef = typeof target === "string" ? { taskId: target } : target;
    let settled: TaskId | undefined;
    let verified: (NativeSessionTarget & { cwd: string }) | undefined;
    for (;;) {
      let session;
      try { session = await taskSessionStatus(main, targetRef); }
      catch (error) {
        if (error instanceof TaskMessageError) return { error: "找不到引用的任务。", status: error.status };
        throw error;
      }
      const child = session.conversationId !== undefined ? await harness.conversation(session.conversationId, context) : undefined;
      if (session.conversationId !== undefined && !child) return { error: "找不到引用的任务会话。", status: 404 };
      // A native target without a live task must be validated against the node's
      // current roots before it can be resumed.
      const nativeTarget = typeof target === "string" ? options?.fresh && session.native : target;
      if (nativeTarget && !session.running && !matches(verified, nativeTarget)) {
        const meta = await nodes.readSession(nativeTarget.node, nativeTarget.harness, nativeTarget.sessionId, { limit: 0 });
        if (!meta.cwd) return { error: "节点未返回会话工作目录", status: 502 };
        if (!meta.inRoots) return { error: `這個會話在允許的資料夾之外，只能查看。要接著聊，先在電腦設置裡把 ${meta.cwd} 加進允許的資料夾。`, status: 409 };
        verified = { ...nativeTarget, cwd: meta.cwd };
      }
      const result = await main.commit<TaskReplyResult>(async tx => {
        const receipt = await tx.doc(TaskReplies, requestId, null);
        if (receipt.taskId) return { taskId: receipt.taskId, node: receipt.node };
        const { native, latest } = await resolveTaskSession(tx, main, targetRef);
        const task = latest?.[1];
        const at = now();
        let taskId = latest?.[0];
        let node = task?.runner?.node;
        if (task && taskId && (task.status === "running" || task.status === "queued")) {
          if (!child || child.id !== task.conversationId) return { starting: true };
          const status = await steerTask(tx, taskId, task, child, requestId, message, at);
          if (status === "starting") return { starting: true };
          if (status === "sleeping") return { error: "这个监视任务正在休眠。", status: 409 };
          if (status === "stopping") return { error: "任务正在停止。", status: 409 };
          if (status === "ended") return { wait: task.worker };
        } else {
          if (task && settled !== task.worker) return { wait: task.worker };
          if (typeof target === "string" && task?.runner && !native) return { error: "原任务没有可续接的代理会话。", status: 409 };
          if (task?.runner && !(await nodes.list(tx)).some(n => n.id === task.runner!.node)) return { error: "找不到原任务的电脑。", status: 404 };
          let runner = task?.runner, cwd: string | undefined;
          if (native && (typeof target !== "string" || options?.fresh)) {
            if (!verified || !matches(verified, native)) return { starting: true };
            const selected = await nodes.selectRunner(tx, { node: native.node, harness: native.harness, session: native.sessionId });
            if ("error" in selected) return { error: selected.error, status: 409 };
            runner = selected.runner;
            cwd = verified.cwd;
            node = native.node;
          }
          const previousId = taskId;
          taskId = taskReplyPrefix + randomUUID();
          try {
            await dispatch(tx, main.id, taskId, { brief: message,
              context: options?.fresh ? "fresh" : task?.context ?? "fresh",
              permission: options?.fresh ? "restricted" : task?.permission ?? "restricted",
              ...(previousId && { continuedFrom: previousId }), ...(runner && { runner }), ...(cwd && { cwd }),
              userReply: true, ...(options?.fresh && { exactUserMessage: true }) });
          } catch (error) {
            if (error instanceof TaskWorkspaceError) return { error: error.message, status: 409 };
            throw error;
          }
        }
        if (!taskId) return { error: "找不到引用的任务。", status: 404 };
        await interacted(tx, at);
        receipt.taskId = taskId;
        if (node) receipt.node = node;
        return { taskId, node };
      }, context);
      if ("wait" in result) { await harness.waitForTask(result.wait, context); settled = result.wait; continue; }
      if ("starting" in result) { await setTimeout(10); continue; }
      if ("error" in result) return result;
      if (result.node) await nodes.flush(result.node);
      return { taskId: result.taskId };
    }
  };
}

export function createTaskCancellation(host: () => Harness, nodes: NodeHub) {
  // Persist the stop alongside its receipt so aborting the main turn cannot interrupt cleanup.
  const stop = defineTask<TaskId, { phase: "stop" }, null>({
    name: "alter.stop-task", version: 1, initial: () => ({ phase: "stop" }),
    phases: {
      async stop({ input }, runtime, ctx) {
        await host().abortTask(input, ctx);
        await runtime.waitForTask(input, ctx);
        await runtime.commit(async tx => {
          const tasks = (await tx.doc(Tasks, ROOT_CONVERSATION_ID)).byId;
          const ledger = await tx.doc(Ledger, ROOT_CONVERSATION_ID);
          const entry = ledger.entries.find(e => tasks[e.taskId]?.worker === input && tasks[e.taskId]?.status === "cancelled");
          if (entry) Object.assign(entry, await taskResult(tx, entry.taskId, tasks[entry.taskId]!, entry));
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
      },
    },
    abort: (_, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  async function cancel(tx: Tx, taskId: string, at: number, watchOnly = false) {
    const task = await findTask(tx, ROOT_CONVERSATION_ID, taskId);
    if (!task || (watchOnly && !task.watch)) return reply("Unknown task", true);
    if (task.status === "running") {
      if (task.heartbeatReview !== undefined) await tx.signal(task.heartbeatReview, ExplorationEnded, taskId, true);
      settleTask(task, "cancelled", at);
      await clearRequests(tx, ROOT_CONVERSATION_ID, taskId);
      (await tx.doc(Ledger, ROOT_CONVERSATION_ID)).entries.push({ taskId, summary: "cancelled", refs: [], at });
      await tx.createTask(stop, task.worker, { ownership: { kind: "conversation" }, background: true });
    }
    return task.status === "cancelled" ? task.worker : reply(`Task already ${task.status}`, true);
  }
  const tool = defineTool({
    name: "task_stop", description: "Interrupt a running task and withdraw pending approvals. Resume its conversation later with continue_from.",
    parameters: obj({ taskId: nonempty }), replay: "safe",
    async execute({ taskId }, api, ctx) {
      const task = await api.commit(async tx => copyTask(await findTask(tx, api.conversationId, taskId)), ctx);
      if (task?.runner) {
        const main = (await api.conversation(ROOT_CONVERSATION_ID, ctx))!;
        const result = await api.commit(async tx => {
          const current = await findTask(tx, main.id, taskId) ?? task;
          if (current.status === "queued") {
            current.stopped = true;
            await endNodeTask(tx, main, taskId, current, api.now(), "interrupted", { summary: "已取消排队任务", refs: [] }, "failure");
            return reply("已取消排队任务");
          }
          if (current.status !== "running") return reply("Task already " + current.status, true);
          (await tx.doc(NodeRuns, current.conversationId)).byId[taskId]!.stopping = true;
          await withdrawNodeRequests(tx, main.id, taskId);
          return reply("已请求节点停止任务");
        }, ctx);
        await nodes.flush(task.runner.node);
        return result;
      }
      const result = await api.commit(tx => cancel(tx, taskId, api.now()), ctx);
      if (typeof result !== "number") return result;
      await api.waitForTask(result, ctx);
      return reply(`Task ${taskId}: stopped. Resume with dispatch_task using continue_from.`);
    },
  });
  return { tool, stop, cancel };
}
