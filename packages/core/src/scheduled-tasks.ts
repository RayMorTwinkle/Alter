import type { NodeHub } from "./nodes.ts";
import { randomUUID } from "node:crypto";
import { arr, bool, compile, int, lit, num, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { calendarTime } from "./calendar-time.ts";
import type { ScheduleEvents, Capability } from "./capabilities.ts";
import {
  context, conversationDoc, createRegistry, defineExtension, defineSignal, defineTask, defineTool, reply,
  ROOT_CONVERSATION_ID as root, type Conversation, type Harness, type TaskId, type Tx,
} from "./runtime.ts";
import { addNotification } from "./notifications.ts";
import type { ScheduleItem } from "./scheduler.ts";
import { submitWake } from "./timeline.ts";
import { TaskIdentity } from "./state.ts";
import { findTask } from "./history.ts";
import type { createDispatcher } from "./tasks.ts";
import { budgetExhausted, type ProactiveBudget } from "./usage.ts";
import { hasArgument, withStrictToolArguments } from "./tool-validation.ts";

const text = str({ pattern: "\\S" });
const minute = 60_000;
const trigger = union([
  obj({ kind: lit("at"), at: str() }),
  obj({ kind: lit("every"), minutes: num({ minimum: 5 }) }),
  obj({ kind: lit("daily"), time: str(), weekdays: opt(arr(int({ minimum: 0, maximum: 6 }), { minItems: 1 })) }),
  obj({ kind: lit("event"), eventId: text, offsetMinutes: num(), anchor: oneOf(["start", "end"]) }),
]);
const parameters = obj({ brief: text, trigger, type: oneOf(["reminder", "task", "wake"]),
  continue_from: opt(text), thinking: opt(oneOf(["low", "medium", "high", "max"])) });
const changes = obj({ id: text, trigger: opt(trigger), brief: opt(text),
  thinking: opt(oneOf(["low", "medium", "high", "max"])), status: opt(oneOf(["active", "paused", "deleted"])) });
const updateFields = ["trigger", "brief", "thinking", "status"] as const;
const noChanges = 'provide at least one updatable field: "trigger", "brief", "thinking" or "status"';
const schedulePatchError = (input: Static<typeof changes>) => {
  if (!hasArgument(input, updateFields)) return noChanges;
  if (input.status === "deleted" && hasArgument(input, ["trigger", "brief", "thinking"])) return 'omit "trigger", "brief" and "thinking" when "status" is "deleted"';
};
const continueFromMismatch = (input: Input) => input.type !== "task" && input.continue_from !== undefined
  ? 'provide "continue_from" only when "type" is "task"' : undefined;
const changeSchema = compile(changes);
const inputSchema = compile(parameters);
type Input = Static<typeof parameters>;
export type ScheduledTask = Input & {
  eventSource?: string; action?: Input["type"]; id: string; createdAt: number; nextAt: number | null; paused: boolean;
  lastRun?: { dueAt: number; at: number; missed: boolean; skipped?: string; taskId?: string };
};
type Row = { item: ScheduledTask; worker: TaskId; wakeKey?: string };
export const ScheduledTasks = conversationDoc<{ byId: Record<string, Row>; removed: Record<string, true> }>(
  "scheduled-tasks", () => ({ byId: {}, removed: {} }),
);
const Changed = defineSignal({ name: "alter.scheduled-task-changed", version: 1, schema: bool() });
const complete = { status: "terminal", outcome: { status: "completed", result: null } } as const;
type Services = { nodes: NodeHub; harness: Harness; dispatch: ReturnType<typeof createDispatcher>; budget: ProactiveBudget };

function timestamp(ms: number) {
  if (!Number.isSafeInteger(ms) || !Number.isFinite(new Date(ms).getTime())) throw new Error("Trigger time is out of range");
  return ms;
}

export function createScheduledTasks(main: () => Conversation, registry: ReturnType<typeof createRegistry>, timeZone: string,
  now: () => number, getEvents: () => ReadonlyMap<string, ScheduleEvents>, services: () => Services) {
  const time = calendarTime(timeZone);
  const openedAt = now();
  function sourceFor(trigger: Input["trigger"], legacy = false) {
    if (trigger.kind !== "event") return;
    const matches = [...getEvents()].filter(([, source]) => source.get(trigger.eventId));
    if (matches.length > 1) {
      if (legacy) return;
      throw new Error("Ambiguous schedule event ID");
    }
    return matches[0]?.[0];
  }
  function eventSource(item: ScheduledTask) {
    // Older rows only have an event ID. Bind them when the owning provider comes online.
    const id = item.eventSource ?? sourceFor(item.trigger, true);
    if (id === undefined) return;
    item.eventSource = id;
    return getEvents().get(id);
  }
  function next(trigger: Input["trigger"], after: number, base: number, sourceId?: string) {
    switch (trigger.kind) {
      case "at": return time.parse(trigger.at).ms;
      case "every": {
        const period = Math.round(trigger.minutes * minute);
        return timestamp(base + (Math.floor((after - base) / period) + 1) * period);
      }
      case "daily": return time.nextDaily(after, trigger.time, trigger.weekdays);
      case "event": {
        const event = sourceId === undefined ? undefined : getEvents().get(sourceId)?.get(trigger.eventId);
        return event ? timestamp(event[trigger.anchor] + Math.round(trigger.offsetMinutes * minute)) : null;
      }
    }
  }
  async function signal(tx: Tx, row: Row) {
    if (row.wakeKey) await tx.signal(row.worker, Changed, row.wakeKey, true);
  }
  async function setEventTime(tx: Tx, item: ScheduledTask, due: number | null) {
    if (due === null) {
      const doc = await tx.doc(ScheduledTasks, root);
      delete doc.byId[item.id];
      doc.removed[item.id] = true;
      await tx.appendEntry(root, { kind: "alter.schedule-notice",
        data: { at: now(), text: `绑定日程已删除，定时任务已取消：${item.brief}` } });
    } else item.nextAt = due;
  }

  async function fire(tx: Tx, item: ScheduledTask, dueAt: number, at: number) {
    const missed = dueAt < openedAt || at - dueAt >= minute;
    const run: NonNullable<ScheduledTask["lastRun"]> = { dueAt, at, missed };
    const { budget, dispatch } = services();
    if (item.type === "reminder") {
      await addNotification(tx, { id: `${item.id}-${dueAt}`, at, kind: "reminder", level: time.quietHours(at) ? "digest" : "now",
        title: "提醒", body: item.brief, source: "schedule", status: "unread" });
    } else if (!await budget.available(at)) run.skipped = budgetExhausted;
    else if (item.type === "wake") {
      const content = `[主会话自己的定时安排${missed ? " · missed 补跑" : ""}]\n${item.brief}`;
      await submitWake(tx, main(), { id: `wake-${item.id}-${dueAt}`, kind: "alter.schedule", at, content,
        data: { scheduleId: item.id, at, dueAt, missed, text: content, ...(item.thinking && { thinking: item.thinking }) } });
    } else {
      const previous = item.continue_from ? await findTask(tx, root, item.continue_from) : undefined;
      if (item.continue_from && !previous) run.skipped = "接续任务不存在";
      if (previous) {
        const identity = await tx.doc(TaskIdentity, previous.conversationId);
        const latest = await findTask(tx, root, identity.taskId) ?? previous;
        if (previous.runner && !(await services().nodes.list(tx)).some(n => n.id === previous.runner!.node)) run.skipped = "节点已吊销";
        else if (previous.runner && !previous.nativeSessionId) run.skipped = "节点任务没有可接续的原生会话";
        else if (latest.status === "running" || latest.status === "queued") run.skipped = "接续任务仍在运行";
        else if ((await tx.task(latest.worker))?.state.status !== "terminal") return latest.worker;
      }
      if (!run.skipped) {
        run.taskId = `task-${item.id}-${dueAt}`;
        const brief = missed ? "[定时任务 · missed 补跑]\n" + item.brief : item.brief;
        await dispatch(tx, root, run.taskId, { brief, thinking: item.thinking, triggerSource: "scheduled",
          context: previous?.context ?? "fresh", permission: previous?.permission ?? "restricted", continuedFrom: item.continue_from });
      }
    }
    item.lastRun = run;
    item.nextAt = item.trigger.kind === "daily" || item.trigger.kind === "every" ? next(item.trigger, at, item.createdAt) : null;
  }

  const worker = defineTask<string, { phase: "tick" }, null>({
    name: "alter.scheduled-task", version: 1, initial: () => ({ phase: "tick" }),
    phases: { tick: ({ input: id }, runtime, ctx) => runtime.commit(async tx => {
      const doc = await tx.doc(ScheduledTasks, root);
      const row = doc.byId[id];
      if (!row || row.worker !== runtime.taskId) return complete;
      const item = row.item;
      item.type ??= item.action!;
      const at = runtime.now();
      const activeSource = item.trigger.kind === "event" && eventSource(item);
      if (activeSource && item.nextAt !== null) {
        const due = next(item.trigger, at, item.createdAt, item.eventSource);
        if (due !== item.nextAt) await setEventTime(tx, item, due);
        if (due === null) return complete;
      }
      const active = !item.paused && (item.trigger.kind !== "event" || !!activeSource);
      if (active && item.nextAt !== null && item.nextAt <= at) {
        const settling = await fire(tx, item, item.nextAt, at);
        if (settling) return { status: "waiting", on: [settling], policy: "allSettled", checkpoint: { phase: "tick" } };
      }
      if (item.nextAt === null) return complete;
      row.wakeKey = randomUUID();
      return { status: "sleeping", ...(active && { until: item.nextAt }), checkpoint: { phase: "tick" },
        signals: [Changed.key(row.wakeKey)] };
    }, ctx).catch(async error => {
      if (runtime.signal.aborted) throw error;
      console.warn(`Scheduled task ${id} failed, retrying in one minute`, error);
      await runtime.sleepUntil(runtime.now() + minute, { phase: "tick" }, ctx);
    }) },
    abort: (_, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  registry.install(defineExtension({ name: worker.definition.name, tasks: [worker] }));

  async function create(input: Input, id: string = randomUUID()) {
    if (!inputSchema.check(input)) throw new Error("Invalid scheduled task");
    const mismatch = continueFromMismatch(input);
    if (mismatch) throw new Error(mismatch);
    return main().commit(async tx => {
      const { byId, removed } = await tx.doc(ScheduledTasks, root);
      if (Object.hasOwn(byId, id) || Object.hasOwn(removed, id)) return id;
      if (input.continue_from && !await findTask(tx, root, input.continue_from)) throw new Error("Unknown task");
      const createdAt = now();
      const eventSource = sourceFor(input.trigger);
      const nextAt = next(input.trigger, createdAt, createdAt, eventSource);
      if (nextAt === null) throw new Error("Unknown or deleted event");
      const task = await tx.createTask(worker, id, { ownership: { kind: "conversation" }, background: true });
      byId[id] = { worker: task, item: { ...input, ...(eventSource && { eventSource }), action: input.type, id, paused: false, nextAt, createdAt } };
      return id;
    }, context);
  }
  async function list() {
    const doc = await services().harness.snapshot(ScheduledTasks, root, context);
    return Object.values(doc?.byId ?? {}).map(row => row.item);
  }
  function set(patch: Static<typeof changes>) {
    if (!changeSchema.check(patch)) throw new Error("Invalid schedule changes");
    const issue = schedulePatchError(patch);
    if (issue) throw new Error(issue);
    return main().commit(async tx => {
      const { byId, removed } = await tx.doc(ScheduledTasks, root);
      const { id, status, brief, trigger, thinking } = patch;
      if (!Object.hasOwn(byId, id)) return false;
      const row = byId[id]!;
      const item = row.item;
      if (status === "deleted") {
        await signal(tx, row);
        delete byId[id];
        removed[id] = true;
        return true;
      }
      if (item.nextAt === null && !trigger) return false;
      const resumed = item.paused && status === "active";
      const at = now();
      if (trigger || (resumed && (item.trigger.kind === "every" || item.trigger.kind === "daily"))) {
        const source = trigger ? sourceFor(trigger) : item.eventSource;
        const due = next(trigger ?? item.trigger, at, item.createdAt, source);
        if (due === null) throw new Error("Unknown or deleted event");
        await signal(tx, row);
        if (item.nextAt === null) {
          row.worker = await tx.createTask(worker, id, { ownership: { kind: "conversation" }, background: true });
          delete row.wakeKey;
        }
        item.nextAt = due;
        if (source) item.eventSource = source;
        else delete item.eventSource;
      } else if (status && item.paused !== (status === "paused")) await signal(tx, row);
      if (trigger) item.trigger = trigger;
      if (status) item.paused = status === "paused";
      if (brief !== undefined) item.brief = brief;
      if (thinking) item.thinking = thinking;
      return true;
    }, context);
  }
  async function importReminder(tx: Tx, item: ScheduleItem) {
    const { byId, removed } = await tx.doc(ScheduledTasks, root);
    if (item.status === "cancelled") { removed[item.id] = true; return; }
    if (byId[item.id] || removed[item.id]) return;
    const trigger: Input["trigger"] = item.repeat ? { kind: "daily", time: item.repeat.daily } : { kind: "at", at: new Date(item.at).toISOString() };
    const task = await tx.createTask(worker, item.id, { ownership: { kind: "conversation" }, background: true });
    byId[item.id] = { worker: task, item: { type: "reminder", action: "reminder", id: item.id, brief: item.text, trigger,
      createdAt: item.createdAt, nextAt: item.status === "done" ? null : item.at, paused: false } };
  }
  async function start() {
    function sync(sourceId?: string, eventId?: string, deleted = false) {
      return main().commit(async tx => {
        const { byId } = await tx.doc(ScheduledTasks, root);
        const changes = [];
        for (const row of Object.values(byId)) {
          row.item.type ??= row.item.action!;
          const { trigger, nextAt, createdAt } = row.item;
          if (trigger.kind !== "event" || nextAt === null || (eventId && eventId !== trigger.eventId)) continue;
          const source = eventSource(row.item);
          if (sourceId !== undefined && sourceId !== row.item.eventSource) continue;
          const due = deleted ? null : source ? next(trigger, now(), createdAt, row.item.eventSource) : nextAt;
          if (!eventId || due !== nextAt) changes.push({ row, due });
        }
        // Admit every signal read before the first table write, including timeline entries.
        await Promise.all(changes.map(({ row }) => signal(tx, row)));
        for (const { row, due } of changes) if (due !== row.item.nextAt) await setEventTime(tx, row.item, due);
      }, context);
    }
    let pending = Promise.resolve();
    const stops: (() => void)[] = [];
    const stop = () => { for (const off of stops) off(); };
    try {
      for (const [sourceId, source] of getEvents()) stops.push(source.subscribe(id => {
        pending = sync(sourceId, id, !source.get(id)).catch(error => console.error("Schedule event refresh failed", error));
      }));
      await sync();
    } catch (error) { stop(); throw error; }
    return async () => { stop(); await pending; };
  }
  const actions: Capability["actions"] = [
    { name: "create", effect: "write" }, { name: "list", effect: "read" },
    { name: "set", effect: "write" },
  ];
  const tools = [
    withStrictToolArguments(defineTool({ name: "schedule_create", description: "Create a reminder (notify directly), task (dispatch a worker), or wake (ask main). Only task accepts continue_from. Event offsets are signed minutes.",
      parameters, replay: "safe", execute: async (args, api) => {
        const id = await create(args, `scheduled-${api.taskId}`);
        return { ...reply(id), details: { actionId: id } };
      } }), continueFromMismatch),
    defineTool({ name: "schedule_list", description: "List all schedules with IDs, types and next times.", parameters: obj({}), replay: "safe",
      execute: async () => reply(JSON.stringify(await list())) }),
    withStrictToolArguments(defineTool({ name: "schedule_set", description: "Edit the trigger, brief or thinking, pause, resume or delete a schedule by ID. Supply at least one field to change.",
      parameters: changes, replay: "safe", execute: async args => await set(args) ? { ...reply(args.id), details: { actionId: args.id } } : reply("Unknown or finished schedule", true) }), schedulePatchError),
  ];
  async function schedule() {
    return (await list()).map(({ id, brief, type, trigger, paused, nextAt, eventSource }) => {
      const offline = trigger.kind === "event" && (!eventSource || !getEvents().has(eventSource));
      let reason: string;
      switch (trigger.kind) {
        case "at": reason = `在 ${trigger.at} 执行一次`; break;
        case "every": reason = `从创建时间起每 ${trigger.minutes} 分钟执行`; break;
        case "daily": reason = `${trigger.weekdays ? "每周" + trigger.weekdays.map(d => "日一二三四五六"[d]).join("、") : "每天"} ${trigger.time} 执行`; break;
        case "event": reason = `按日程 ${trigger.eventId} 的${trigger.anchor === "start" ? "开始" : "结束"}时间偏移 ${trigger.offsetMinutes} 分钟执行`; break;
      }
      return { id, brief, type, trigger, paused, nextAt: paused || offline ? null : nextAt,
        reason: reason + (paused ? "，当前已暂停。" : offline ? "，等待日程来源可用。" : nextAt === null ? "，已结束。" : "。") };
    });
  }
  return { create, list, set, importReminder, start, actions, tools, schedule,
    pause: (id: string, paused: boolean) => set({ id, status: paused ? "paused" : "active" }),
    cancel: (id: string) => set({ id, status: "deleted" }) };
}
