import type { HarnessId } from "@alter/node-protocol";
import { context, type Conversation, type Tx } from "./runtime.ts";
import { TaskIdentity, Tasks, type TaskRecord } from "./state.ts";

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

export function matches(native: NativeSessionTarget | undefined, target: NativeSessionTarget) {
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

export async function resolveTaskSession(tx: Tx, main: Conversation, target: TaskMessageTarget) {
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
