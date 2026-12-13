import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPluginCommand, defineDocFamily, defineTool, historyDays, reply, schema, withStrictToolArguments, type AlterPlugin, type ScheduleEvents } from "@alter/core";
import { calendarTime } from "./time.ts";

const { bool, obj, opt, str } = schema;
const id = str({ minLength: 1 });
const title = str({ minLength: 1 });
const date = str({ description: "ISO date-time with optional offset, or YYYY-MM-DD. Unqualified times use the configured time zone." });
const fields = { end: opt(date), allDay: opt(bool()), location: opt(str()), notes: opt(str()) };
type Changes = { title?: string; start?: string; end?: string; allDay?: boolean; location?: string; notes?: string };
type Row = { id: string; title: string; start: number; end: number; startZone: string; endZone: string; allDay: number;
  location: string | null; notes: string | null; deletedAt: number | null; createdAt: number; updatedAt: number; external?: number };
const columns = "id,title,start,end,startZone,endZone,allDay,location,notes,deletedAt,createdAt,updatedAt";
const Created = defineDocFamily<{ id?: string }, null>({ kind: "alter.calendar-create", version: 1,
  scope: "session", family: true, initial: () => ({}), checkpointWhen: () => false });
const day = 86_400_000;

export type AgendaEvent = { id: string; title: string; start: number; end: number; allDay: boolean; location?: string; notes?: string };
export type CalendarPlugin = AlterPlugin & {
  timeZone: string;
  agenda(days?: number): AgendaEvent[];
  subscribe(listener: () => void): () => void;
};

export function createCalendarPlugin({ dataDir, timeZone, now = Date.now }: {
  dataDir: string; timeZone: string; now?: () => number;
}): CalendarPlugin {
  const time = calendarTime(timeZone);
  const listeners = new Set<(id: string) => void>();
  let db: DatabaseSync;

  function subscribe(listener: (id: string) => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function changed(id: string) {
    for (const listener of listeners) listener(id);
  }

  function display({ external, ...row }: Row) {
    const start = time.describe(row.start);
    const end = time.describe(row.end);
    const created = time.describe(row.createdAt);
    const updated = time.describe(row.updatedAt);
    const deleted = row.deletedAt === null ? undefined : time.describe(row.deletedAt);
    return { ...row, start: start.iso, end: end.iso, startLabel: start.label, endLabel: end.label,
      allDay: Boolean(row.allDay), location: row.location ?? undefined, notes: row.notes ?? undefined,
      createdAt: created.iso, createdAtLabel: created.label, updatedAt: updated.iso, updatedAtLabel: updated.label,
      deletedAt: deleted?.iso, deletedAtLabel: deleted?.label };
  }

  function overlapping(from: number, to: number, includeDeleted: boolean, except = "") {
    return db.prepare(`SELECT * FROM all_calendar_events WHERE start < ? AND end > ? AND (? OR deletedAt IS NULL)
      AND id != ? ORDER BY start, id`).all(to, from, Number(includeDeleted), except) as Row[];
  }

  function eventRow(args: Changes, eventId: string, old?: Row): Row {
    const title = args.title ?? old?.title;
    if (!title?.trim()) throw new Error("An event title is required");
    const allDay = args.allDay ?? Boolean(old?.allDay);
    const inputStart = args.start === undefined ? undefined : time.parse(args.start);
    const inputEnd = args.end === undefined ? undefined : time.parse(args.end);
    let start = inputStart?.ms ?? old?.start;
    if (start === undefined) throw new Error("An event start is required");
    if (allDay && (inputStart || !old?.allDay)) start = time.midnight(start);

    let end = inputEnd?.ms ?? old?.end;
    if (end === undefined) end = allDay ? time.midnight(start, 1) : start + 3_600_000;
    else if (allDay && inputEnd) end = time.midnight(end);
    else if (allDay && !old?.allDay && end !== time.midnight(end)) end = time.midnight(end, 1);
    if (end <= start) throw new Error("Event end must be after start");

    const at = now();
    const startZone = inputStart?.zone ?? old?.startZone ?? timeZone;
    return { id: eventId, title, start, end, startZone,
      endZone: inputEnd?.zone ?? old?.endZone ?? (allDay ? timeZone : startZone),
      allDay: Number(allDay), location: args.location ?? old?.location ?? null, notes: args.notes ?? old?.notes ?? null,
      createdAt: old?.createdAt ?? at, updatedAt: at, deletedAt: null };
  }

  function transaction<T>(work: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try { const value = work(); db.exec("COMMIT"); return value; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  function promote(id: string) {
    db.prepare(`INSERT INTO events(${columns}) SELECT ${columns} FROM events_archive WHERE id=?`).run(id);
    db.prepare("DELETE FROM events_archive WHERE id=?").run(id);
  }

  function save(args: Changes, eventId: string, edit = false) {
    const row = transaction(() => {
      const old = db.prepare("SELECT * FROM all_calendar_events WHERE id = ?").get(eventId) as Row | undefined;
      if (edit && (!old || old.deletedAt !== null)) throw new Error("Unknown or deleted event");
      if (!edit && old) return old;
      const row = eventRow(args, eventId, old);
      if (edit) {
        promote(eventId);
        db.prepare(`UPDATE events SET title=?, start=?, end=?, startZone=?, endZone=?,
          allDay=?, location=?, notes=?, updatedAt=? WHERE id=?`)
          .run(row.title, row.start, row.end, row.startZone, row.endZone, row.allDay, row.location, row.notes, row.updatedAt, row.id);
      } else {
        db.prepare(`INSERT INTO events (id,title,start,end,startZone,endZone,allDay,location,notes,createdAt,updatedAt,deletedAt)
          VALUES ($id,$title,$start,$end,$startZone,$endZone,$allDay,$location,$notes,$createdAt,$updatedAt,$deletedAt)`).run(row);
      }
      return row;
    });
    const conflicts = overlapping(row.start, row.end, false, row.id).map(display);
    changed(row.id);
    return reply(JSON.stringify({ event: display(row), conflicts }));
  }

  function setDeleted(id: string, deleted: boolean) {
    const at = now();
    const row = transaction(() => {
      promote(id);
      return db.prepare(`UPDATE events SET updatedAt = CASE WHEN (deletedAt IS NOT NULL) = ? THEN updatedAt ELSE ? END,
        deletedAt = CASE WHEN ? THEN COALESCE(deletedAt, ?) ELSE NULL END WHERE id = ? RETURNING *`)
        .get(Number(deleted), at, Number(deleted), at, id) as Row | undefined;
    });
    if (!row) throw new Error("Unknown event");
    changed(id);
    return reply(JSON.stringify(display(row)));
  }

  const scheduleEvents: ScheduleEvents = {
    get(id) {
      return db.prepare("SELECT start, end FROM all_calendar_events WHERE id = ? AND deletedAt IS NULL").get(id) as
        Pick<AgendaEvent, "start" | "end"> | undefined;
    },
    subscribe,
  };
  const capability: AlterPlugin["capability"] = { id: "calendar", summary: "calendar（日历，可管理标题、时间、地点、备注）", mainLeasable: true, actions: [
    { name: "list", effect: "read" }, { name: "create", effect: "write" }, { name: "update", effect: "write" },
    { name: "delete", effect: "write" }, { name: "restore", effect: "write" },
  ] };
  const tools = [
    defineTool({ name: "calendar_list", description: "List events overlapping [from, to), sorted by start. Defaults to seven local dates from today.",
      parameters: obj({ from: opt(date), to: opt(date), includeDeleted: opt(bool()) }), replay: "safe",
      execute: async ({ from, to, includeDeleted }) => {
        const start = from === undefined ? time.midnight(now()) : time.parse(from).ms;
        const end = to === undefined ? time.midnight(start, 7) : time.parse(to).ms;
        if (end <= start) throw new Error("Range end must be after start");
        const rows = overlapping(start, end, includeDeleted ?? false);
        return reply(JSON.stringify(rows.map(display)));
      } }),
    defineTool({ name: "calendar_create", description: "Create a calendar event. Default duration is one hour or one local date for all-day events. All-day end dates are exclusive.",
      parameters: obj({ title, start: date, ...fields }), replay: "safe", async execute(args, api, ctx) {
        const id = await api.commit(async tx => {
          const intent = await tx.doc(Created, String(api.taskId), null);
          return intent.id ??= `evt_${randomUUID()}`;
        }, ctx);
        return save(args, id);
      } }),
    withStrictToolArguments(defineTool({ name: "calendar_update", description: "Edit at least one field of an event by ID. Set both start and end to replace the interval.",
      parameters: obj({ id, title: opt(title), start: opt(date), ...fields }),
      execute: async ({ id, ...args }) => save(args, id, true) }),
    ({ id: _, ...args }) => Object.values(args).some(value => value !== undefined) ? undefined
      : 'provide at least one updatable field: "title", "start", "end", "allDay", "location" or "notes"'),
    defineTool({ name: "calendar_delete", description: "Soft-delete an event by ID.",
      parameters: obj({ id }), execute: async ({ id }) => setDeleted(id, true) }),
    defineTool({ name: "calendar_restore", description: "Restore a soft-deleted event by ID.",
      parameters: obj({ id }), execute: async ({ id }) => setDeleted(id, false) }),
  ];
  const command = createPluginCommand({
    name: "cal", description: "本地日历日程管理", capability, tools,
    examples: { update: { id: "evt_123", title: "项目周会" }, list: { from: "2026-04-01", to: "2026-04-08" }, create: { title: "周会", start: "2026-04-02T10:00" } },
  });
  return {
    timeZone,
    describe({ tool, arguments: { id } }) {
      if (typeof id !== "string" || !["calendar_update", "calendar_delete", "calendar_restore"].includes(tool)) return;
      const row = db.prepare("SELECT title, start, end FROM all_calendar_events WHERE id = ?").get(id) as Pick<Row, "title" | "start" | "end"> | undefined;
      if (row) return { id, title: row.title, start: time.describe(row.start).iso, end: time.describe(row.end).iso };
    },
    scheduleEvents, calendarEvents: scheduleEvents,
    agenda(days = 7) {
      const from = time.midnight(now());
      return overlapping(from, time.midnight(from, days), false).map(row => ({
        id: row.id, title: row.title, start: row.start, end: row.end, allDay: Boolean(row.allDay),
        ...(row.location && { location: row.location }), ...(row.notes && { notes: row.notes }),
      }));
    },
    subscribe,
    capability,
    command,
    tools,
    async start() {
      await mkdir(dataDir, { recursive: true });
      db = new DatabaseSync(join(dataDir, "calendar.sqlite"));
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, title TEXT NOT NULL,
          start INTEGER NOT NULL, end INTEGER NOT NULL CHECK(end > start), startZone TEXT NOT NULL, endZone TEXT NOT NULL,
          allDay INTEGER NOT NULL, location TEXT, notes TEXT, deletedAt INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS events_start ON events(start);
          CREATE TABLE IF NOT EXISTS events_archive AS SELECT ${columns} FROM events WHERE 0;
          CREATE UNIQUE INDEX IF NOT EXISTS events_archive_id ON events_archive(id);
          CREATE INDEX IF NOT EXISTS events_archive_end ON events_archive(end);
          CREATE VIEW IF NOT EXISTS all_calendar_events AS
            SELECT ${columns} FROM events UNION ALL SELECT ${columns} FROM events_archive;`);
        archive();
      } catch (error) {
        db.close();
        throw error;
      }
      const timer = setInterval(() => {
        try { archive(); } catch { console.warn("Alter calendar maintenance will retry"); }
      }, day).unref();
      return async () => { clearInterval(timer); db.close(); };
    },
  };
  function archive() {
    const cutoff = now() - historyDays * day;
    const old = "updatedAt < ? AND (end < ? OR deletedAt < ?)";
    transaction(() => {
      db.prepare(`INSERT INTO events_archive SELECT ${columns} FROM events WHERE ${old}`).run(cutoff, cutoff, cutoff);
      db.prepare("DELETE FROM events WHERE " + old).run(cutoff, cutoff, cutoff);
    });
  }
}

export { calendarDescription, calendarInstance, calendarWeb, type Agenda } from "./settings.ts";
