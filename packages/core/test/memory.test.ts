import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createMemory } from "../src/memory.ts";

it("persists memories and keeps both substring search paths in sync with edits and deletes", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-memory-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  let at = 100;
  const open = () => createMemory(dir, () => at);
  const memory = open();
  const close = await memory.start();
  try {
    const profile = memory.store.apply([{ op: "add", entry: { type: "user", title: "回答要简短", body: "回答要简短" } }])[0]!.ids[0]!;
    const goal = memory.store.apply([{ op: "add", entry: { type: "goal", title: "12 月中考试", body: "12 月中考试", dueAt: 101 } }])[0]!.ids[0]!;
    const fact = memory.store.apply([{ op: "add", entry: { type: "reference", title: '考试占 5%（"abc"）', body: '考试占 5%（"abc"）' } }])[0]!.ids[0]!;
    expect(memory.search("考试").map(row => row.id)).toEqual([fact, goal]);
    expect(memory.search("考试", "goal").map(row => row.id)).toEqual([goal]);
    expect(memory.search("中考试").map(row => row.id)).toEqual([goal]);
    expect(memory.search("%").map(row => row.id)).toEqual([fact]);
    expect(memory.search("_")).toEqual([]);
    expect(memory.search('"abc"').map(row => row.id)).toEqual([fact]);

    at = 101;
    expect(memory.list().find(row => row.id === goal)?.status).toBe("active");
    at++;
    expect(memory.search("考试", "goal")).toMatchObject([{ id: goal, type: "goal", body: "12 月中考试",
      dueAt: 101, status: "pending", createdAt: 100, updatedAt: at }]);
    at++;
    expect(memory.update(goal, { title: "申请实习", body: "申请实习", dueAt: null, status: "done" })).toBe(true);
    expect(memory.search("中考试")).toEqual([]);
    expect(memory.search("请实习")).toMatchObject([{ id: goal, type: "goal", body: "申请实习",
      status: "done", createdAt: 100, updatedAt: at }]);
    expect(() => memory.update(profile, { dueAt: 200 })).toThrow("Only goals");
    expect(memory.delete(fact)).toBe(true);
    expect(memory.delete(fact)).toBe(false);
    expect(memory.search('"abc"')).toEqual([]);
  } finally {
    await close();
  }
  const reopened = open();
  const stop = await reopened.start();
  try {
    expect(reopened.list().map(row => row.body)).toEqual(["申请实习", "回答要简短"]);
    expect(reopened.search("请实习")[0]?.status).toBe("done");
  } finally { await stop(); }
});

it("takes ISO deadlines in the user's time zone and revives a goal whose deadline moves forward", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-memory-due-"));
  const at = Date.parse("2026-11-22T07:00:00Z");
  const memory = createMemory(dir, () => at, "Asia/Shanghai");
  const close = await memory.start();
  try {
    const call = (name: string, args: Record<string, unknown>) =>
      memory.tools.find(tool => tool.name === name)!.execute(args as never, {} as never, {} as never);
    await call("memory_write", { type: "goal", title: "操作系统期末", body: "准备操作系统期末考试。", dueAt: "2026-12-15" }); // op defaults to add.
    const goal = memory.list()[0]!;
    // A date means the whole local day: the deadline is midnight at the start of Dec 16 in Shanghai.
    expect(goal.dueAt).toBe(Date.parse("2026-12-15T16:00:00Z"));
    expect(memory.summary()).toContain("期限 2026-12-16 00:00");
    memory.update(goal.id, { dueAt: at - 1 });
    expect(memory.list()[0]!.status).toBe("pending");
    await call("memory_write", { op: "modify", id: goal.id, dueAt: "2026-12-15T09:00" });
    expect(memory.list()[0]).toMatchObject({ status: "active", dueAt: Date.parse("2026-12-15T01:00:00Z") });
    await expect(call("memory_write", { op: "modify", id: goal.id, dueAt: "12/15" })).rejects.toThrow("ISO");
    await call("memory_write", { op: "modify", id: goal.id, status: "done" });
    expect(memory.store.read(goal.id)).toMatchObject({ status: "done", dueAt: Date.parse("2026-12-15T01:00:00Z") });
    await call("memory_write", { op: "modify", id: goal.id, status: "active", dueAt: null });
    expect(memory.store.read(goal.id)?.status).toBe("active");
    expect(memory.store.read(goal.id)?.dueAt).toBeUndefined();
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("undo restores an entire supersession, preserves intervening unrelated edits and rejects conflicting edits", async () => {
  const memory = createMemory(undefined, () => 10);
  const stop = await memory.start();
  try {
    const call = async (name: string, args: object) => {
      const result = await memory.tools.find(t => t.name === name)!.execute(args as never, {} as never, {} as never);
      if (!("output" in result) || result.output?.[0]?.type !== "text") throw new Error("Expected text result");
      return result.output[0].text;
    };
    const entry = { type: "preference", title: "回答方式", body: "回答时给出细节。" };
    const id = await call("memory_write", { op: "add", ...entry });
    const original = memory.store.read(id);
    const next = await call("memory_write", { op: "supersede", id, ...entry, body: "请简洁。" });
    const change = memory.store.changes()[0]!;
    expect(JSON.parse(await call("memory_read", { ids: [id, next] }))).toMatchObject([{ supersededBy: next }, { id: next }]);
    expect(memory.store.search("回答方式").map(e => e.id)).toEqual([next]);
    expect(memory.store.search("给出细节")).toEqual([]);
    await call("memory_write", { op: "modify", id: next, title: "作答风格" });
    expect(() => memory.store.undo(change.id)).toThrow("newer changes");
    memory.store.undo(memory.store.changes()[0]!.id);
    memory.store.apply([{ op: "add", entry: { type: "reference", title: "无关条目", body: "无关条目" } }]);
    expect(memory.store.undo(change.id)).toBe(true);
    expect(memory.store.read(id)).toEqual(original);
    expect(memory.store.read(next)).toBeUndefined();
    expect(memory.store.search("给出细节")[0]?.id).toBe(id);
    expect(memory.store.search("无关")).toHaveLength(1);
    const revision = memory.store.revision();
    expect(() => memory.store.apply([{ op: "delete", id }, { op: "modify", id: next, patch: { title: "错" } }])).toThrow();
    expect(memory.store.revision()).toBe(revision);
    expect(memory.store.read(id)).toEqual(original);
  } finally { await stop(); }
});
