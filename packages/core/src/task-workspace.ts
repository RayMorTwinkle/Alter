import type { Report } from "@alter/node-protocol";
import { snapshotWorkspace, workspaceChanges, type WorkspaceSnapshot } from "@alter/task-workspace";
import { conversationDoc, ROOT_CONVERSATION_ID, type Context, type ToolExecutionApi, type Tx } from "./runtime.ts";
import { TaskIdentity, Tasks, type TaskRecord } from "./state.ts";

const Baselines = conversationDoc<{ byTask: Record<string, WorkspaceSnapshot> }>("task-workspace", () => ({ byTask: {} }));

export async function startWorkspace(tx: Tx, taskId: string, task: TaskRecord) {
  if (task.cwd) (await tx.doc(Baselines, task.conversationId)).byTask[taskId] = await snapshotWorkspace(task.cwd);
}

export async function taskWorkingDirectory(api: Pick<ToolExecutionApi, "conversationId" | "snapshot">, ctx: Context) {
  if (api.conversationId === ROOT_CONVERSATION_ID) return;
  const id = (await api.snapshot(TaskIdentity, api.conversationId, ctx))?.taskId;
  const task = id && (await api.snapshot(Tasks, ROOT_CONVERSATION_ID, ctx))?.byId[id];
  return task && !task.runner ? task.cwd : undefined;
}

export async function taskResult(tx: Tx, taskId: string, task: TaskRecord, result: Report) {
  let { artifacts, artifactScanFailed } = result;
  if (task.cwd && !task.runner) {
    const { byTask } = await tx.doc(Baselines, task.conversationId);
    const baseline = byTask[taskId];
    if (baseline !== undefined) {
      ({ artifacts, artifactScanFailed } = await workspaceChanges(task.cwd, baseline));
      delete byTask[taskId];
    }
  }
  const refs = [...result.refs];
  const known = new Set(refs.filter(ref => ref.kind === "file").map(ref => ref.ref));
  for (const path of artifacts ?? []) if (!known.has(path)) { known.add(path); refs.push({ kind: "file", ref: path }); }
  const lines = [result.summary];
  if (artifacts?.length) lines.push("任务目录产物（新增或修改）", ...artifacts.map(path => "- " + (/\p{Cc}/u.test(path) ? JSON.stringify(path) : path)));
  if (artifactScanFailed) lines.push("未能完整盘点任务目录产物。");
  return { summary: lines.join("\n"), refs };
}
