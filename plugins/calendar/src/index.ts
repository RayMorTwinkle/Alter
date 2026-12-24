import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { definePlugin, type Context, type AgendaEvent, type Plugin } from "@alter/plugin-sdk";
import { calendarTime } from "@alter/plugin-sdk/calendar-time";

type Changes = { title?: string; start?: string; end?: string; allDay?: boolean; location?: string; notes?: string };
type Row = { id: string; title: string; start: number; end: number; startZone: string; endZone: string; allDay: number;
  location: string | null; notes: string | null; deletedAt: number | null; createdAt: number; updatedAt: number };
const columns = "id,title,start,end,startZone,endZone,allDay,location,notes,deletedAt,createdAt,updatedAt";
const day = 86_400_000;
const historyDays = 90;

export default definePlugin(() => {
  let db: DatabaseSync;
  let timeZone: string, time: ReturnType<typeof calendarTime>, now: () => number;
  let timer: NodeJS.Timeout;
  function snapshot() {
    const rows = db.prepare("SELECT * FROM all_calendar_events WHERE deletedAt IS NULL ORDER BY start,id LIMIT 10001").all() as Row[];
    const items: AgendaEvent[] = rows.map(({ id, title, start, end, allDay, location, notes }) => ({
      id, title, start, end, allDay: Boolean(allDay), ...(location && { location }), ...(notes && { notes }),
    }));
    if (items.length > 10000 || Buffer.byteLength(JSON.stringify(items)) > 3 * 1024 * 1024) throw Error("Agenda exceeds 10000 entries or 3 MiB");
    return items;
  }
  function mutate<A extends object>(fn: (args: A, ctx: Context) => unknown) {
    return async (args: object, ctx: Context) => {
      const { result, items } = transaction(() => ({ result: fn(args as A, ctx), items: snapshot() }));
      await ctx.publishAgenda(items);
      return JSON.parse(JSON.stringify(result));
    };
  }

  function display(row: Row) {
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
    const row = (() => {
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
    })();
    const conflicts = overlapping(row.start, row.end, false, row.id).map(display);
    return { event: display(row), conflicts };
  }

  function setDeleted(id: string, deleted: boolean) {
    const at = now();
    promote(id);
    const row = db.prepare(`UPDATE events SET updatedAt = CASE WHEN (deletedAt IS NOT NULL) = ? THEN updatedAt ELSE ? END,
        deletedAt = CASE WHEN ? THEN COALESCE(deletedAt, ?) ELSE NULL END WHERE id = ? RETURNING *`)
        .get(Number(deleted), at, Number(deleted), at, id) as Row | undefined;
    if (!row) throw new Error("Unknown event");
    return display(row);
  }

  const tools: Plugin["tools"] = {
    list({ from, to, includeDeleted }: { from?: string; to?: string; includeDeleted?: boolean }) {
      const start = from === undefined ? time.midnight(now()) : time.parse(from).ms;
      const end = to === undefined ? time.midnight(start, 7) : time.parse(to).ms;
      if (end <= start) throw new Error("Range end must be after start");
      return JSON.parse(JSON.stringify(overlapping(start, end, includeDeleted ?? false).map(display)));
    },
    create: mutate<Changes>((args, { callId }) => {
      db.prepare("INSERT OR IGNORE INTO creations VALUES (?,?)").run(callId, "evt_" + randomUUID());
      const { id } = db.prepare("SELECT id FROM creations WHERE callId=?").get(callId)!;
      return save(args, String(id));
    }),
    update: mutate<Changes & { id: string }>(({ id, ...args }) => save(args, id, true)),
    delete: mutate<{ id: string }>(({ id }) => setDeleted(id, true)),
    restore: mutate<{ id: string }>(({ id }) => setDeleted(id, false)),
  };
  return {
    tools,
    describe({ tool, arguments: { id } }) {
      if (typeof id !== "string" || !["calendar_update", "calendar_delete", "calendar_restore"].includes(tool)) return;
      const row = db.prepare("SELECT title, start, end FROM all_calendar_events WHERE id = ?").get(id) as Pick<Row, "title" | "start" | "end"> | undefined;
      if (row) return { id, title: row.title, start: time.describe(row.start).iso, end: time.describe(row.end).iso };
    },
    async init(ctx) {
      timeZone = ctx.timeZone;
      time = calendarTime(timeZone);
      now = ctx.now;
      db = new DatabaseSync(join(ctx.dataDir, "calendar.sqlite"));
      db.exec(`
          CREATE TABLE IF NOT EXISTS creations(callId TEXT PRIMARY KEY,id TEXT NOT NULL);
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
      await ctx.publishAgenda(snapshot());
      timer = setInterval(() => {
        try { archive(); } catch { console.warn("Alter calendar maintenance will retry"); }
      }, day).unref();
    },
    async close() { clearInterval(timer); db?.close(); },
  };
  function archive() {
    const cutoff = now() - historyDays * day;
    const old = "updatedAt < ? AND (end < ? OR deletedAt < ?)";
    transaction(() => {
      db.prepare(`INSERT INTO events_archive SELECT ${columns} FROM events WHERE ${old}`).run(cutoff, cutoff, cutoff);
      db.prepare("DELETE FROM events WHERE " + old).run(cutoff, cutoff, cutoff);
    });
  }
});
