import { awaitWithContext, withCancel } from "@earendil-works/chord/context";
import {
  conversationDoc, defineTask, InboxDoc, LiveDoc, reply, ROOT_CONVERSATION_ID,
  type Context, type ConversationHandle, type ConversationId, type Harness, type LiveState, type TaskId, type ToolRegistration, type Tx,
} from "./runtime.ts";

const toolGraceMs = 10_000;
type RunTarget = { generation: TaskId; input?: number };
type Interruption = RunTarget & {
  at: number;
  tool?: { task: TaskId; call: string };
};
export const MainInterruption = conversationDoc<{ active?: Interruption }>("main-interruption", () => ({}));

export function mainRunTarget(run: NonNullable<LiveState["run"]>): RunTarget {
  const input = run.inputs[0];
  return { generation: run.taskId, ...(input !== undefined && { input }) };
}

function matches(target: RunTarget, run: NonNullable<LiveState["run"]>) {
  // The Harness hands the run to a new generation between tool rounds.
  return target.generation === run.taskId || (target.input !== undefined && target.input === run.inputs[0]);
}

export async function interruptingMain(tx: Tx) {
  const { active } = await tx.doc(MainInterruption, ROOT_CONVERSATION_ID);
  if (!active) return;
  const { run } = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
  if (run && matches(active, run)) return active;
}

export async function abortMainRun(harness: Harness, id: ConversationId, target: RunTarget, ctx: Context) {
  for (;;) {
    const run = (await harness.snapshot(LiveDoc, id, ctx))?.run;
    if (!run || !matches(target, run)) return;
    await harness.abortTask(run.taskId, ctx);
    await harness.waitForTask(run.taskId, ctx);
  }
}

export const mainInterruptions = new WeakMap<ConversationHandle, ReturnType<typeof createMainInterruption>["prepare"]>();

export function createMainInterruption(harness: () => Harness, now: () => number) {
  async function clear(tx: Tx, id: ConversationId, generation: TaskId) {
    const state = await tx.doc(MainInterruption, id);
    if (state.active?.generation === generation) delete state.active;
  }
  const stop = defineTask<Interruption, { phase: "stop" }, null>({
    name: "alter.interrupt-main", version: 1, initial: () => ({ phase: "stop" }),
    phases: {
      async stop({ input }, runtime, ctx) {
        const remaining = input.at + toolGraceMs - runtime.now();
        if (input.tool && remaining > 0) {
          const wait = withCancel(ctx);
          const disarm = runtime.setTimer(() => wait.cancel(), remaining);
          try {
            await runtime.waitForTask(input.tool.task, wait.context);
          } catch (error) {
            if (!wait.context.abortSignal?.aborted || ctx.abortSignal?.aborted) throw error;
          } finally { disarm(); }
        }
        await abortMainRun(harness(), runtime.conversationId, input, ctx);
        const main = (await runtime.conversation(runtime.conversationId, ctx))!;
        await runtime.commit(async tx => {
          await clear(tx, main.id, input.generation);
          if (!(await tx.doc(LiveDoc, main.id)).run && (await tx.doc(InboxDoc, main.id)).items.length) {
            await main.submit(tx, { type: "continue" });
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
      },
    },
    abort: ({ input }, runtime, ctx) => runtime.commit(async tx => {
      await clear(tx, runtime.conversationId, input.generation);
      return { status: "terminal", outcome: { status: "aborted" } };
    }, ctx),
  });

  async function prepare(tx: Tx, main: ConversationHandle) {
    const live = await tx.doc(LiveDoc, main.id);
    const run = live.run;
    if (!run || run.afterRun) return;
    const state = await tx.doc(MainInterruption, main.id);
    if (state.active && matches(state.active, run)) return;
    const running = live.tools?.find(slot => slot.status === "running" && slot.taskId !== undefined);
    const unfinished = [...new Set(live.tools?.filter(slot => slot.status !== "done").map(slot => slot.name))];
    const interrupt: Interruption = {
      ...mainRunTarget(run), at: now(),
      ...(running?.taskId !== undefined && { tool: { task: running.taskId, call: running.callId } }),
    };
    // The same commit stores the new input, its context note, and the cancellation request.
    state.active = interrupt;
    return {
      note: "上一回合被用户新消息打断。" + (unfinished.length ? "当时未完成的工具调用：" + unfinished.join("、") +
        "。请查看工具结果，确认完成情况后再决定是否续做。" : "上一回合的处理尚未结束，请根据新消息决定是否续做。"),
      schedule: () => tx.createTask(stop, interrupt, { ownership: { kind: "conversation" } }),
    };
  }
  return { stop, prepare };
}

// A successor generation can become runnable before the interruption task gets its turn.
export function waitForMainAbort(ctx: Context) {
  return awaitWithContext(new Promise<never>(() => {}), ctx);
}

export async function blockedMainTool(tx: Tx, callId: string) {
  const interrupt = await interruptingMain(tx);
  if (interrupt && !(interrupt.tool && callId.startsWith(interrupt.tool.call + "/"))) {
    return "上一回合被用户新消息打断，工具未执行。";
  }
}

export function interruptibleMainTool(tool: ToolRegistration): ToolRegistration {
  return { ...tool, async execute(args, api, ctx) {
    if (api.conversationId !== ROOT_CONVERSATION_ID) return tool.execute(args, api, ctx);
    const blocked = await api.commit(tx => blockedMainTool(tx, api.callId), ctx);
    if (blocked) return reply(blocked, true);
    ctx.abortSignal?.throwIfAborted();
    // A plugin can ignore its signal. End the Harness invocation on cancellation;
    // its tool API can no longer commit even if the plugin returns later.
    return awaitWithContext(Promise.resolve(tool.execute(args, api, ctx)), ctx);
  } };
}
