import { context, Ledger, Notifications, Tasks, type Notification, type TaskRecord } from "@alter/core";
import { expect, it, vi } from "vitest";
import type { HistoryKind, HistoryPage } from "../../web/src/types.ts";
import { setup, stream } from "./web-fixture.ts";

const at = Date.parse("2026-12-01T16:05Z");

async function seed(web: Awaited<ReturnType<typeof setup>>, timeline: number, completed: number, ledger: number, read: number, active = 0) {
  const { main } = web.app;
  await main.commit(async tx => {
    for (let i = 0; i < timeline; i++) {
      await tx.appendEntry(main.id, { kind: "alter.cli-input", model: [{ role: "user", content: `${i}:${"t".repeat(550)}`,
        timestamp: at + Math.floor(i / 10) }] });
    }
    const { byId } = await tx.doc(Tasks, main.id);
    const task = { conversationId: main.id, worker: 1 as TaskRecord["worker"], thinking: "off", context: "fresh", permission: "auto" } as const;
    for (let i = 0; i < completed; i++) {
      byId[`finished-${i}`] = { ...task, status: i === 0 ? "cancelled" : i === 1 ? "interrupted" : i === 2 ? "failed" : "completed",
        brief: "b".repeat(540), createdAt: at - i, ...(i > 0 && { endedAt: at + Math.floor(i / 10) }) };
    }
    for (let i = 0; i < active; i++) {
      byId[`active-${i}`] = { ...task, status: i % 2 ? "queued" : "running", brief: "active", createdAt: at - 1000 };
    }
    const ledgerDoc = await tx.doc(Ledger, main.id);
    for (let i = 0; i < ledger; i++) {
      ledgerDoc.entries.push({ taskId: "main", summary: `${i}:${"l".repeat(750)}`, refs: [], at: at + Math.floor(i / 10) });
    }
    const notices = await tx.doc(Notifications, main.id);
    const base = { level: "now", source: "history-test" } as const;
    for (let i = 0; i < active; i++) {
      notices.entries.push({ ...base, id: `unread-${i}`, kind: "notify", title: "unread", status: "unread", at: at - 1000 });
    }
    for (let i = 0; i < read; i++) {
      notices.entries.unshift({ ...base, id: `read-${i}`, kind: "event", title: "read", body: "n".repeat(650),
        status: "read", at: at + Math.floor(i / 10) });
    }
  }, context);
}

it("omits history cursors at the snapshot boundaries and authenticates and validates history requests", async () => {
  const web = await setup();
  expect((await web.read("/api/history/timeline")).status).toBe(401);
  await web.login();
  await seed(web, 200, 50, 50, 50, 104);
  const snapshot = await web.state();
  expect([snapshot.timeline.length, snapshot.tasks.length, snapshot.ledger.length, snapshot.notifications.length]).toEqual([200, 154, 50, 154]);
  expect(snapshot.tasks.filter(item => item.status === "running")).toHaveLength(52);
  expect(snapshot.tasks.filter(item => item.status === "queued")).toHaveLength(52);
  expect(snapshot.notifications.filter(item => item.status === "unread")).toHaveLength(104);
  expect(snapshot).not.toHaveProperty("more");
  expect((await web.read("/api/history/toString")).status).toBe(404);
  for (const query of ["limit=0", "limit=101", "limit=1.5", "limit=1e1", "limit=", "limit=1&limit=2", "before=", "before=bogus", "before=x&before=y"]) {
    expect((await web.read(`/api/history/timeline?${query}`)).status, query).toBe(400);
  }
  const first = await (await web.read("/api/history/timeline")).json();
  expect(first.items).toHaveLength(50);
  expect((await web.read(`/api/history/tasks?before=${first.more}`)).status).toBe(400);
  expect(await (await web.read("/api/history/ledger?limit=100")).json()).toEqual({ items: [...snapshot.ledger].reverse() });
});

it("pages the retained history through tied timestamps, keeps live items, and shrinks a production-sized snapshot", async () => {
  const web = await setup(undefined, false, undefined, () => at + 1000);
  const completed = 380;
  const ledgerCount = 450;
  const read = 390;
  const active = 64;
  await seed(web, 550, completed, ledgerCount, read, active);
  await web.login();
  const before = await web.state();
  await web.close();
  const reopened = await web.reopen();
  await reopened.login();
  const delivered = vi.spyOn(reopened.app.notifications, "delivered");
  const response = await reopened.read("/api/state");
  const body = await response.text();
  const snapshot = JSON.parse(body) as typeof before;
  expect(snapshot).toEqual(before);
  const feed = await stream(reopened.read);
  expect(feed.events[0]?.data).toEqual(snapshot);
  expect(Object.keys(snapshot.more!).sort()).toEqual(["ledger", "notifications", "tasks", "timeline"]);
  expect([snapshot.timeline.length, snapshot.tasks.length, snapshot.ledger.length, snapshot.notifications.length]).toEqual([200, 114, 50, 114]);
  expect(snapshot.tasks.filter(item => item.status === "running")).toHaveLength(32);
  expect(snapshot.tasks.filter(item => item.status === "queued")).toHaveLength(32);
  expect(snapshot.tasks).toContainEqual(expect.objectContaining({ taskId: `finished-${completed - 1}` }));
  expect(snapshot.tasks).not.toContainEqual(expect.objectContaining({ taskId: "finished-0" }));
  expect(snapshot.notifications.filter(item => item.status === "unread")).toHaveLength(64);
  expect(delivered).toHaveBeenCalledOnce();
  expect(delivered.mock.calls[0]![0].map(item => item.id).sort()).toEqual(snapshot.notifications.filter(item => item.status === "unread").map(item => item.id).sort());

  async function collect<K extends HistoryKind>(kind: K, limit: number, before?: string) {
    const items: HistoryPage<K>["items"] = [];
    const cursors = new Set<string>();
    do {
      const query = new URLSearchParams({ limit: String(limit) });
      if (before !== undefined) query.set("before", before);
      const response = await reopened.read(`/api/history/${kind}?${query}`);
      expect(response.status).toBe(200);
      const page: HistoryPage<K> = await response.json();
      expect(page.items.length).toBeLessThanOrEqual(limit);
      items.push(...page.items);
      before = page.more;
      if (before !== undefined) {
        expect(cursors.has(before)).toBe(false);
        cursors.add(before);
      } else expect(page).not.toHaveProperty("more");
    } while (before !== undefined);
    return items;
  }

  const [timeline, tasks, ledger, notifications] = await Promise.all([
    collect("timeline", 83), collect("tasks", 81), collect("ledger", 84), collect("notifications", 82),
  ]);
  expect([timeline.length, tasks.length, ledger.length, notifications.length]).toEqual([550, completed + active, ledgerCount, read + active]);
  for (const rows of [timeline, ledger, notifications]) {
    const times = rows.map(row => row.at);
    expect(times).toEqual(times.toSorted((a, b) => b - a));
  }
  const [olderTimeline, olderTasks, olderLedger, olderNotices] = await Promise.all([
    collect("timeline", 97, snapshot.more!.timeline), collect("tasks", 47, snapshot.more!.tasks),
    collect("ledger", 53, snapshot.more!.ledger), collect("notifications", 51, snapshot.more!.notifications),
  ]);
  expect(snapshot.timeline.map(row => row.id).sort()).toEqual(timeline.slice(0, 200).map(row => row.id).sort());
  expect(olderTimeline).toEqual(timeline.slice(200));
  expect([...snapshot.ledger.toReversed(), ...olderLedger]).toEqual(ledger);
  expect(olderTasks).toEqual(tasks.filter(item => item.status !== "running" && item.status !== "queued").slice(50));
  expect(olderNotices).toEqual(notifications.filter(item => item.status === "read").slice(50));
  expect(new Set([...snapshot.tasks, ...olderTasks].map(item => item.taskId)).size).toBe(tasks.length);
  expect(new Set([...snapshot.notifications, ...olderNotices].map(item => item.id)).size).toBe(notifications.length);
  expect(Buffer.byteLength(JSON.stringify({ ...snapshot, more: undefined, tasks, ledger, notifications }))).toBeGreaterThan(1_000_000);
  expect(Buffer.byteLength(body)).toBeLessThan(300_000);

  const transcript = await reopened.read("/api/tasks/finished-0/transcript");
  expect(transcript.status).toBe(200);
  expect((await transcript.json()).items[0]).toMatchObject({ kind: "user", text: `0:${"t".repeat(550)}` });
  const funnel = await (await reopened.read("/api/funnel?days=1")).json();
  expect(funnel.days[0]).toMatchObject({ triggered: read + active, read });

  const newest: Notification = { id: "live-notice", at: at + 500, kind: "notify", level: "silent", title: "live", source: "test", status: "unread" };
  await reopened.app.main.commit(async tx => {
    await tx.appendEntry(reopened.app.main.id, { kind: "alter.schedule-notice", data: { text: "live", at: at + 500 } });
    (await tx.doc(Notifications, reopened.app.main.id)).entries.unshift(newest);
  }, context);
  await feed.seen(e => e.event === "timeline" && e.data.text === "live");
  await feed.seen(e => e.event === "notifications" && e.data.length === read + active + 1 && e.data[0]?.id === newest.id);
  const page = await (await reopened.read(`/api/history/timeline?before=${snapshot.more!.timeline}&limit=1`)).json();
  expect(page.items).toEqual(olderTimeline.slice(0, 1));
});
