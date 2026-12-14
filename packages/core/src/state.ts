import type { TaskEnd } from "@alter/node-protocol";
import type { NodeRunner } from "./node-state.ts";
import { conversationDoc, type ConversationId, type EntryId, type ModelThinkingLevel, type TaskId } from "./runtime.ts";

import type { Effect, WatchWhere } from "./capabilities.ts";

export type WatchSettings = { where: WatchWhere; until: number; keywords: string[]; wakes: number[]; finished?: true; pollError?: string };
export type Permission = "restricted" | "auto" | "full";
export type TaskRecord = {
  conversationId: ConversationId;
  brief: string;
  headline?: string;
  worker: TaskId;
  heartbeatReview?: TaskId;
  lastEntry?: EntryId;
  continuedFrom?: string;
  thinking: ModelThinkingLevel;
  messages?: { at: number; text: string }[];
  context: "fork" | "fresh";
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  wakeId?: string;
  originSilent?: true;
  permission: Permission;
  runner?: NodeRunner;
  cwd?: string;
  nativeSessionId?: string;
  reportSource?: TaskEnd["reportSource"];
  status: "queued" | "interrupted" | "running" | "completed" | "failed" | "cancelled";
  failure?: string;
  stopped?: true;
  pluginId?: string;
  triggerSource?: "scheduled" | "plugin";
  proactive?: true;
  watch?: WatchSettings;
  heartbeatAt?: number; heartbeatId?: string;
  goal?: { text: string; timeZone: string };
};

export type TaskSource = "plugin" | "heartbeat" | "scheduled" | "user";

export function taskSource(task: Pick<TaskRecord, "heartbeatId" | "heartbeatAt" | "triggerSource">): TaskSource {
  if (task.heartbeatId !== undefined || task.heartbeatAt !== undefined) return "heartbeat";
  return task.triggerSource ?? "user";
}

export type TaskStage = "needs-you" | "failed" | "queued" | "running" | "done" | "stopped";

export function taskStage(task: Pick<TaskRecord, "status" | "stopped" | "failure">, pending = 0): TaskStage {
  if (pending > 0) return "needs-you";
  switch (task.status) {
    case "queued": return "queued";
    case "running": return "running";
    case "completed": return "done";
    case "cancelled": return "stopped";
    case "interrupted": return task.stopped || task.failure === "已取消排队任务" || task.failure?.split("\n", 1)[0] === "用户停止任务" ? "stopped" : "failed";
    case "failed": return task.stopped || task.failure === "cancelled" ? "stopped" : "failed";
  }
}

export const Tasks = conversationDoc<{ byId: Record<string, TaskRecord> }>("tasks", () => ({ byId: {} }));
export const TaskIdentity = conversationDoc<{ taskId: string; reminders: number; agent?: { pluginId: string; nodeId: string | null; tools: string[]; prepaid?: true }; sourcePlugin?: string; wakeId?: string; scheduled?: true;
  watchWakeId?: string; usesDefaultThinking?: true }>(
  "task-identity", () => ({ taskId: "", reminders: 0 }),
);
export type LedgerEntry = { taskId: string; summary: string; refs: { kind: string; ref: string }[]; at: number };
export const Ledger = conversationDoc<{ entries: LedgerEntry[]; archived?: number }>("ledger", () => ({ entries: [] }));

export type PermissionItem = { tool: string; target: string; purpose: string };
type Scope = { items: PermissionItem[]; shown?: number; capabilities?: string[];
  late: { source: "command" | "tool" | "node"; tool: string; expiresAt: number; effect?: Effect }[] };
export const ScopeDoc = conversationDoc<Scope>("permission-scope", () => ({ items: [], late: [] }));
