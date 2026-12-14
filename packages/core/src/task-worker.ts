import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { maxTaskReportLength, saveTaskReport, unescapeNewlines } from "@alter/task-workspace/report";
import type { TaskEnd } from "@alter/node-protocol";
import { Audit, Requests, withdrawNodeRequests } from "./broker.ts";
import { Runs } from "./heartbeat-runs.ts";
import { recordAdoption } from "./heartbeat-state.ts";
import { NodeRuns } from "./node-state.ts";
import {
  defineExtension, defineSignal, defineTask, defineTool, GenerationTask, hook, hookTask, InboxDoc, LiveDoc, reply,
  ROOT_CONVERSATION_ID, SubmissionSettled, type Context, type ConversationHandle, type ConversationId, type ToolExecutionApi, type Tx, type YieldDecision,
} from "./runtime.ts";
import { nativeSessionManagement, SessionManagement } from "./session-management.ts";
import { Ledger, TaskIdentity, Tasks, taskSource, type TaskRecord } from "./state.ts";
import { finishReminder, headlineFromSummary, reportContent, settleTask } from "./task-lifecycle.ts";
import { nativeSessionForTask } from "./task-messages.ts";
import { taskResult } from "./task-workspace.ts";
import { submitWake } from "./timeline.ts";
import { budgetExhausted } from "./usage.ts";

const nonempty = str({ minLength: 1 });
export const reminder = finishReminder;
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
  if (task.pluginId) return;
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
    "任务来源：" + { heartbeat: "巡检", scheduled: "定时", plugin: "插件", user: "用户委托" }[source],
    heartbeatAt === undefined ? "" : "巡检时间：" + new Date(heartbeatAt).toISOString(),
    run?.conclusion ? "巡检结论摘录：" + Array.from(run.conclusion.trim()).slice(0, 1000).join("") : "",
  ].filter(Boolean).join("\n");
  await submitWake(tx, main, {
    id: `${failed ? "failure" : "report"}-${taskId}`, kind: "alter.task-report",
    at, content: reportContent(details + "\n\n" + text),
    data: {
      taskId, at, text, source, ...(task.heartbeatId && { heartbeatId: task.heartbeatId }), ...(heartbeatAt !== undefined && { heartbeatAt }),
      ...(task.runner && { runner: task.runner }), ...(task.originSilent && { originSilent: true }), ...(task.wakeId && { wakeId: task.wakeId }),
      ...(task.watch && { wakeSource: "watch" }),
    },
  });
}

export async function endNodeTask(
  tx: Tx, main: ConversationHandle, taskId: string, task: TaskRecord, at: number,
  status: TaskEnd["status"], result: TaskEnd["report"], source: TaskEnd["reportSource"],
) {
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
    if (title) task.headline = task.pluginId ? "[" + task.pluginId + "] " + title : title;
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
