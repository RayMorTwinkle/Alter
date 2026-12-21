import { context, Ledger, Notifications, Requests, Tasks, type Notification, type TaskRecord } from "@alter/core";
import { expect, it, vi } from "vitest";
import type { HistoryKind, HistoryPage } from "../../web/src/types.ts";
import { setup, stream } from "./web-fixture.ts";

const at = Date.parse("2026-12-01T16:05Z");

it("derives a historical task title from the ledger in the snapshot, stream and sessions", async () => {
  const web = await setup();
  await web.login();
  const { main } = web.app;
  await main.commit(async tx => {
    (await tx.doc(Tasks, main.id)).byId.legacy = { conversationId: main.id, worker: 1 as TaskRecord["worker"], thinking: "off",
      context: "fresh", permission: "auto", status: "completed", brief: "定时整理资料", triggerSource: "scheduled", createdAt: at, endedAt: at + 1000 };
    (await tx.doc(Ledger, main.id)).entries.push({ taskId: "legacy", summary: "# 完成报告\n**结果**\n已整理原始资料。下一步另议。", refs: [], at });
  }, context);
  const fields = { taskId: "legacy", headline: "已整理原始资料", source: "scheduled" };
  expect((await web.state()).tasks).toMatchObject([fields]);
  const feed = await stream(web.read);
  expect(feed.events[0]).toMatchObject({ data: { tasks: [fields] } });
  const sessions = await (await web.read("/api/sessions")).json();
  expect(sessions.computers[0].harnesses[0].sessions).toMatchObject([{ ...fields, title: fields.headline }]);
  expect((await web.app.harness.snapshot(Tasks, main.id, context))!.byId.legacy).not.toHaveProperty("headline");
});

async function seed(web: Awaited<ReturnType<typeof setup>>, timeline: number, completed: number, ledger: number, read: number, active = 0, unread = active) {
  const { main } = web.app;
  await main.commit(async tx => {
    for (let i = 0; i < timeline; i++) {
      await tx.appendEntry(main.id, { kind: "alter.user-input", data: { source: "web", userChannel: true }, model: [{ role: "user", content: `${i}:${"t".repeat(550)}`,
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
    for (let i = 0; i < unread; i++) {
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
  await seed(web, 40, 30, 20, 15, 104, 5);
  const snapshot = await web.state();
  expect([snapshot.timeline.length, snapshot.tasks.length, snapshot.ledger.length, snapshot.notifications.length]).toEqual([40, 134, 20, 20]);
  expect(snapshot.tasks.filter(item => item.status === "running")).toHaveLength(52);
  expect(snapshot.tasks.filter(item => item.status === "queued")).toHaveLength(52);
  expect(snapshot.tasks.find(item => item.taskId === "finished-0")).toMatchObject({ stage: "stopped" });
  expect(snapshot.tasks.find(item => item.taskId === "finished-1")).toMatchObject({ stage: "failed" });
  expect(snapshot.tasks.find(item => item.taskId === "finished-3")).toMatchObject({ stage: "done" });
  expect(snapshot.tasks.find(item => item.taskId === "active-0")).toMatchObject({ stage: "running" });
  expect(snapshot.tasks.find(item => item.taskId === "active-1")).toMatchObject({ stage: "queued" });
  expect(snapshot.notifications.filter(item => item.status === "unread")).toHaveLength(5);
  expect(snapshot).not.toHaveProperty("more");
  expect((await web.read("/api/history/toString")).status).toBe(404);
  for (const query of ["limit=0", "limit=101", "limit=1.5", "limit=1e1", "limit=", "limit=1&limit=2", "before=", "before=bogus", "before=x&before=y"]) {
    expect((await web.read(`/api/history/timeline?${query}`)).status, query).toBe(400);
  }
  const first = await (await web.read("/api/history/timeline?limit=10")).json();
  expect(first.items).toHaveLength(10);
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
  expect([snapshot.timeline.length, snapshot.tasks.length, snapshot.ledger.length, snapshot.notifications.length]).toEqual([40, 94, 20, 20]);
  expect(snapshot.tasks.filter(item => item.status === "running")).toHaveLength(32);
  expect(snapshot.tasks.filter(item => item.status === "queued")).toHaveLength(32);
  expect(snapshot.tasks).toContainEqual(expect.objectContaining({ taskId: `finished-${completed - 1}` }));
  expect(snapshot.tasks).not.toContainEqual(expect.objectContaining({ taskId: "finished-0" }));
  expect(snapshot.notifications.every(item => item.status === "read")).toBe(true);
  expect(delivered).toHaveBeenCalledOnce();
  expect(delivered.mock.calls[0]![0].map(item => item.id).sort()).toEqual(Array.from({ length: active }, (_, i) => `unread-${i}`).sort());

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
  expect(snapshot.timeline.map(row => row.id).sort()).toEqual(timeline.slice(0, 40).map(row => row.id).sort());
  expect(olderTimeline).toEqual(timeline.slice(40));
  expect([...snapshot.ledger.toReversed(), ...olderLedger]).toEqual(ledger);
  expect(olderTasks).toEqual(tasks.slice(30).filter(item => item.status !== "running" && item.status !== "queued"));
  expect(olderNotices).toEqual(notifications.slice(20));
  expect(new Set([...snapshot.tasks, ...olderTasks].map(item => item.taskId)).size).toBe(tasks.length);
  expect(new Set([...snapshot.notifications, ...olderNotices].map(item => item.id)).size).toBe(notifications.length);
  expect(Buffer.byteLength(JSON.stringify({ ...snapshot, more: undefined, tasks, ledger, notifications }))).toBeGreaterThan(1_000_000);
  expect(Buffer.byteLength(body)).toBeLessThan(150_000);

  const transcript = await reopened.read("/api/tasks/finished-0/transcript");
  expect(transcript.status).toBe(200);
  expect((await transcript.json()).items[0]).toMatchObject({ kind: "user", text: `0:${"t".repeat(550)}` });
  const funnel = await (await reopened.read("/api/funnel?days=1")).json();
  expect(funnel.days[0]).toMatchObject({ triggered: read + active, read });

  const newest: Notification = { id: "live-notice", at: at + 500, kind: "notify", level: "silent", title: "live", source: "test", status: "unread" };
  await reopened.app.main.commit(async tx => {
    await tx.appendEntry(reopened.app.main.id, { kind: "alter.schedule-notice", data: { text: "live", at: at + 500 } });
    (await tx.doc(Notifications, reopened.app.main.id)).entries.unshift(newest);
    (await tx.doc(Ledger, reopened.app.main.id)).entries.push({ taskId: "main", at: at + 500, summary: "live ledger", refs: [] });
    const active = (await tx.doc(Tasks, reopened.app.main.id)).byId["active-0"]!;
    active.status = "completed";
    active.endedAt = at + 500;
  }, context);
  await feed.seen(e => e.event === "timeline" && e.data.text === "live");
  await feed.seen(e => e.event === "notifications" && e.data.length === 20 && e.data[0]?.id === newest.id);
  await feed.seen(e => e.event === "ledger" && e.data.length === 20 && e.data.some(item => item.summary === "live ledger"));
  await feed.seen(e => e.event === "tasks" && e.data.some(item => item.taskId === "active-0" && item.status === "completed" && "stage" in item && item.stage === "done"));
  const current = await reopened.state();
  for (const kind of ["tasks", "ledger", "notifications"] as const) {
    const event = feed.events.findLast(e => e.event === kind);
    expect(event?.data).toEqual(current[kind]);
  }
  expect(current.tasks).toHaveLength(93);
  expect(current.tasks.filter(item => item.status === "running" || item.status === "queued")).toHaveLength(63);
  const page = await (await reopened.read(`/api/history/timeline?before=${snapshot.more!.timeline}&limit=1`)).json();
  expect(page.items).toEqual(olderTimeline.slice(0, 1));
});

it("preserves every pending approval and its taskId beyond the snapshot history window", async () => {
  const web = await setup();
  await web.login();
  await seed(web, 45, 45, 25, 25, 65);
  const requests = Array.from({ length: 65 }, (_, i) => ({ id: `permission-${i}`, taskId: `active-${i}`, audience: "user" as const,
    source: "tool" as const, scope: "task" as const, tool: "outbox_send", capability: "outbox", reason: "approval test", expiresAt: at + 5000 }));
  await web.app.main.commit(async tx => {
    const { pending } = await tx.doc(Requests, web.app.main.id);
    for (const request of requests) pending[request.id] = { ...request, toolTask: 1 as TaskRecord["worker"], argumentsJson: "{}" };
  }, context);
  const snapshot = await web.state();
  expect(snapshot.more).toHaveProperty("tasks");
  expect(snapshot.pending).toEqual(requests.map(request => ({ ...request, arguments: {} })));
  expect(snapshot.tasks.filter(task => task.taskId.startsWith("active-")).every(task => task.stage === "needs-you")).toBe(true);
  expect(snapshot.tasks.flatMap(task => task.pending.map(request => [task.taskId, request.id])))
    .toEqual(requests.map(request => [request.taskId, request.id]));
});
