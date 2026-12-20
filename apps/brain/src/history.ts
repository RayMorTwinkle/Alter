import { taskStage, type SurfaceState, type TimelineItem, type TaskStage } from "@alter/core";
import { HttpError } from "@alter/core/static";

const limits = { timeline: 40, tasks: 30, ledger: 20, notifications: 20 };
type HistoryKind = keyof typeof limits;
type Item<K extends HistoryKind> = SurfaceState[K][number];
type Position = { at: number; key: string | number };
type Row<T> = Position & { item: T; index: number; pinned: boolean };
export type WebSnapshot = Omit<SurfaceState, "tasks"> & { tasks: (SurfaceState["tasks"][number] & { stage: TaskStage })[]; more?: Partial<Record<HistoryKind, string>> };

const positions: { [K in HistoryKind]: (item: Item<K>, index: number) => Position & { pinned?: boolean } } = {
  timeline: item => ({ at: item.at, key: item.id }),
  tasks: item => ({ at: item.endedAt ?? item.createdAt ?? 0, key: item.taskId, pinned: item.status === "running" || item.status === "queued" }),
  // Ledger entries are append-only and a task can have several at the same time.
  ledger: (item, index) => ({ at: item.at, key: index }),
  notifications: item => ({ at: item.at, key: item.id, pinned: item.status === "unread" }),
};

function newestFirst(a: Position, b: Position) {
  return b.at - a.at || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
}

function rank<K extends HistoryKind>(kind: K, items: readonly Item<K>[]): Row<Item<K>>[] {
  return items.map((item, index) => ({ item, index, pinned: false, ...positions[kind](item, index) })).sort(newestFirst);
}

const rankedTimelines = new WeakMap<readonly TimelineItem[], Row<TimelineItem>[]>();
function rankTimeline(items: readonly TimelineItem[]) {
  let rows = rankedTimelines.get(items);
  if (!rows) rankedTimelines.set(items, rows = rank("timeline", items));
  return rows;
}

function cursor(kind: HistoryKind, { at, key }: Position, skipPinned: boolean) {
  return Buffer.from(JSON.stringify([kind, at, key, skipPinned])).toString("base64url");
}

function readCursor(kind: HistoryKind, value: string) {
  if (/^[\w-]+$/.test(value)) {
    try {
      const decoded: unknown = JSON.parse(Buffer.from(value, "base64url").toString());
      if (Array.isArray(decoded) && decoded.length === 4) {
        const [list, at, key, skipPinned]: unknown[] = decoded;
        if (list === kind && typeof at === "number" && Number.isFinite(at) && typeof skipPinned === "boolean" &&
          ((typeof key === "number" && kind === "ledger" && Number.isSafeInteger(key) && key >= 0) ||
            (typeof key === "string" && kind !== "ledger"))) {
          return { at, key, skipPinned };
        }
      }
    } catch { /* Invalid cursor. */ }
  }
  throw new HttpError(400, "Invalid history cursor");
}

function recent<T>(kind: HistoryKind, rows: Row<T>[], more: NonNullable<WebSnapshot["more"]>) {
  const limit = limits[kind];
  const window = rows.slice(0, limit);
  const older = rows.slice(limit);
  const pin = kind === "tasks";
  if (older.some(row => !pin || !row.pinned)) more[kind] = cursor(kind, window.at(-1)!, pin);
  if (pin) window.push(...older.filter(row => row.pinned));
  // Snapshots retain the surface's ordering, including timeline ties.
  return window.sort((a, b) => a.index - b.index).map(row => row.item);
}

export function historyWindow<K extends Exclude<HistoryKind, "timeline">>(kind: K, items: readonly Item<K>[], more: NonNullable<WebSnapshot["more"]> = {}) {
  const window = recent(kind, rank(kind, items), more);
  return kind === "tasks" ? window.map(item => {
    const task = item as SurfaceState["tasks"][number];
    return { ...task, stage: taskStage(task, task.pending.length) };
  }) as typeof window : window;
}

export function webSnapshot(state: SurfaceState, timeline: readonly TimelineItem[]): WebSnapshot {
  const more: NonNullable<WebSnapshot["more"]> = {};
  return { ...state, timeline: recent("timeline", rankTimeline(timeline), more), tasks: historyWindow("tasks", state.tasks, more) as WebSnapshot["tasks"],
    ledger: historyWindow("ledger", state.ledger, more), notifications: historyWindow("notifications", state.notifications, more),
    ...(Object.keys(more).length && { more }) };
}

export function historyPage(kind: string, query: URLSearchParams, state: SurfaceState, timeline: readonly TimelineItem[]) {
  if (!Object.hasOwn(limits, kind)) throw new HttpError(404, "Unknown history kind");
  const list = kind as HistoryKind;
  const limitsRequested = query.getAll("limit");
  const cursors = query.getAll("before");
  const size = limitsRequested[0] ?? "50";
  const limit = Number(size);
  if (limitsRequested.length > 1 || !/^\d+$/.test(size) || limit < 1 || limit > 100) {
    throw new HttpError(400, "Expected limit from 1 to 100");
  }
  if (cursors.length > 1) throw new HttpError(400, "Invalid history cursor");
  const before = cursors[0] === undefined ? undefined : readCursor(list, cursors[0]);
  const tasks = list === "tasks" ? state.tasks.map(task => ({ ...task, stage: taskStage(task, task.pending.length) })) : state.tasks;
  const rows = list === "timeline" ? rankTimeline(timeline) : list === "tasks" ? rank("tasks", tasks) : rank(list, state[list]);
  let start = 0;
  if (before) {
    let end = rows.length;
    while (start < end) {
      const mid = Math.floor((start + end) / 2);
      if (newestFirst(rows[mid]!, before) <= 0) start = mid + 1;
      else end = mid;
    }
  }
  const page = [];
  for (let index = start; index < rows.length; index++) {
    const row = rows[index]!;
    // Older notification cursors skipped unread rows that were pinned in their snapshot.
    if (before?.skipPinned && row.pinned) continue;
    if (page.length === limit) return { items: page.map(row => row.item), more: cursor(list, page.at(-1)!, before?.skipPinned ?? false) };
    page.push(row);
  }
  return { items: page.map(row => row.item) };
}
