import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessId } from "@alter/node-protocol";
import type { NodeHub } from "./nodes.ts";
import { context, type Conversation, type Harness, type Tx } from "./runtime.ts";
import { TaskIdentity, Tasks, type TaskRecord } from "./state.ts";
import { queueTaskMessage, type createDispatcher } from "./tasks.ts";

export type NativeSessionTarget = { node: string; harness: HarnessId; sessionId: string };
export type TaskMessageTarget = { taskId: string } | NativeSessionTarget;

export class TaskMessageError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function nativeSessionForTask(task: TaskRecord): NativeSessionTarget | undefined {
  const sessionId = task.nativeSessionId ?? task.runner?.session;
  if (sessionId && task.runner) return { node: task.runner.node, harness: task.runner.harness, sessionId };
}

function activeTask(task: Pick<TaskRecord, "status">) {
  return task.status === "running" || task.status === "queued";
}

function matches(native: NativeSessionTarget | undefined, target: NativeSessionTarget) {
  return native?.node === target.node && native.harness === target.harness && native.sessionId === target.sessionId;
}

function nativeSessionTask(tasks: Record<string, TaskRecord>, target: NativeSessionTarget) {
  let latest: [string, TaskRecord] | undefined;
  for (const [id, task] of Object.entries(tasks)) {
    const native = nativeSessionForTask(task);
    if (!matches(native, target)) continue;
    if (!latest || task.createdAt >= latest[1].createdAt) latest = [id, task];
  }
  return latest;
}

async function resolveTaskSession(tx: Tx, main: Conversation, target: TaskMessageTarget) {
  const { byId } = await tx.doc(Tasks, main.id);
  if (!("taskId" in target)) return { native: target, latest: nativeSessionTask(byId, target) };
  if (!Object.hasOwn(byId, target.taskId)) throw new TaskMessageError(404, "Unknown task");
  const task = byId[target.taskId]!;
  const identity = await tx.doc(TaskIdentity, task.conversationId);
  const latestId = identity.taskId && Object.hasOwn(byId, identity.taskId) ? identity.taskId : target.taskId;
  const latest = byId[latestId]!;
  const native = nativeSessionForTask(latest) ?? nativeSessionForTask(task);
  return { native, latest: (native && nativeSessionTask(byId, native)) ?? [latestId, latest] as [string, TaskRecord] };
}

export function taskSessionStatus(main: Conversation, target: TaskMessageTarget) {
  return main.commit(async tx => {
    const { native, latest } = await resolveTaskSession(tx, main, target);
    const task = latest?.[1];
    return { native, taskId: latest?.[0], running: !!task && activeTask(task),
      conversationId: task?.conversationId, nodeTask: !!task?.runner };
  }, context);
}

export function createTaskMessaging(main: Conversation, harness: Harness, nodes: NodeHub, dispatch: ReturnType<typeof createDispatcher>, now: () => number) {
  return async (target: TaskMessageTarget, text: string) => {
    const id = randomUUID();
    const taskId = `task-${id}`, requestId = `message-${id}`;
    const deadline = performance.now() + 5000;
    let verified: (NativeSessionTarget & { cwd: string }) | undefined;
    while (true) {
      const session = await taskSessionStatus(main, target);
      const child = session.conversationId !== undefined && !session.nodeTask ? await harness.conversation(session.conversationId, context) : undefined;
      if (session.conversationId !== undefined && !session.nodeTask && !child) throw new TaskMessageError(404, "Unknown conversation");
      if (session.native && !matches(verified, session.native) && !session.running) {
        const meta = await nodes.readSession(session.native.node, session.native.harness, session.native.sessionId, { limit: 0 });
        if (!meta.cwd) throw new TaskMessageError(502, "节点未返回会话工作目录");
        verified = { ...session.native, cwd: meta.cwd };
      }
      const result = await main.commit(async tx => {
        const { native, latest } = await resolveTaskSession(tx, main, target);
        const task = latest?.[1];
        if (latest && task && activeTask(task)) {
          if (!task.runner && child?.id !== task.conversationId) return { retry: true } as const;
          const queued = await queueTaskMessage(tx, latest[0], task, text, requestId, now(), child);
          if (queued === "queued") return { taskId: latest[0], node: task.runner?.node } as const;
          if (queued === "starting" || queued === "ended") return { retry: true } as const;
          throw new TaskMessageError(409, queued === "stopping" ? "Task is stopping" : "Watch is sleeping");
        }
        const args = { brief: text, context: "fresh", permission: "restricted", userMessage: true } as const;
        if (native) {
          if (!verified || !matches(verified, native)) return { retry: true } as const;
          if (!(await nodes.list(tx)).some(n => n.id === native.node)) throw new TaskMessageError(404, "找不到电脑");
          const selected = await nodes.selectRunner(tx, { node: native.node, harness: native.harness, session: native.sessionId });
          if ("error" in selected) throw new TaskMessageError(409, selected.error);
          const continuedFrom = "taskId" in target ? latest?.[0] : undefined;
          await dispatch(tx, main.id, taskId, { ...args, runner: selected.runner, cwd: verified.cwd, continuedFrom });
          return { taskId, node: native.node } as const;
        }
        if (!latest || !task) throw new TaskMessageError(404, "Unknown task");
        if (task.runner) throw new TaskMessageError(409, "节点任务没有可接续的原生会话");
        const worker = await tx.task(task.worker);
        if (worker && worker.state.status !== "terminal") return { wait: task.worker } as const;
        await dispatch(tx, main.id, taskId, { ...args, continuedFrom: latest[0] });
        return { taskId } as const;
      }, context);
      if (result.taskId) {
        if (result.node) await nodes.flush(result.node);
        return result.taskId;
      }
      if (result.wait !== undefined) await harness.waitForTask(result.wait, context);
      else {
        if (performance.now() >= deadline) throw new TaskMessageError(409, "Task is changing state, try again");
        await delay(10);
      }
    }
  };
}
