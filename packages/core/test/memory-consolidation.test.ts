import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi } from "vitest";
import { openAlter } from "../src/main.ts";
import { createMemory } from "../src/memory.ts";
import { consolidationThreshold, planConsolidation } from "../src/memory-consolidation.ts";
import { MemoryInbox, recordUserMessage } from "../src/memory-inbox.ts";
import { context, MemoryStorage, openNodeSqliteStorage } from "../src/runtime.ts";
import { submitMessage } from "../src/timeline.ts";

it("searches before each decision, sees staged edits, commits one reversible batch, and detects a concurrent edit", async () => {
  const memory = createMemory(undefined, () => 100, "UTC");
  const close = await memory.start();
  try {
    const old = memory.store.apply([{ op: "add", entry: { type: "user", title: "咖啡加奶", body: "咖啡加奶" } }])[0]!.ids[0]!;
    const source = [{ id: "m1", text: "咖啡不加奶；问题请用中文回答。", at: 90 }];
    const actions = ["add", "modify", "supersede", "keep"];
    const candidates = ["回答方式", "咖啡习惯", "更正咖啡习惯", "咖啡确认"].map(title =>
      ({ type: "preference", title, body: "咖啡不加奶", source: "m1" }));
    const plan = async () => {
      let step = 0;
      return planConsolidation(memory, source, async (_, input) => {
        if (Array.isArray(input)) return candidates;
        const { matches } = input as { matches: { id: string; title: string }[] };
        const op = actions[step++];
        if (op === "add") return { op };
        if (op === "supersede") expect(matches.find(e => e.id === old)?.title).toBe("咖啡习惯");
        const id = op === "keep" ? matches.find(e => e.title === "更正咖啡习惯")!.id : old;
        expect(matches.map(e => e.id)).toContain(id);
        return { op, id };
      }, 100, "UTC");
    };
    const first = await plan();
    memory.update(old, { body: "用户刚修改" });
    expect(() => memory.store.apply(first.operations, "consolidate", "batch", first.revision)).toThrow("changed during");
    const before = memory.store.view();
    const { operations, revision } = await plan();
    memory.store.apply(operations, "consolidate", "batch", revision);
    expect(memory.store.changes()[0]!.operations.map(o => o.op)).toEqual(actions);
    expect(memory.store.view().entries.every(e => e.source === "m1")).toBe(true);
    const change = memory.store.changes()[0]!;
    expect(memory.store.apply(operations, "consolidate", "batch", revision)).toEqual([]);
    expect(memory.store.changes()[0]!.id).toBe(change.id);
    expect(memory.store.undo(change.id)).toBe(true);
    expect(memory.store.view()).toEqual(before);
  } finally { await close(); }
});

it("merges an oversized index even when there are no new candidates", async () => {
  const memory = createMemory(undefined, () => 100, "UTC");
  const close = await memory.start();
  try {
    const ids = memory.store.apply(Array.from({ length: 30 }, (_, i) => ({
      op: "add", entry: { type: "preference", title: "答复格式 " + i, body: "偏好".repeat(45) + i },
    }))).map(change => change.ids[0]!);
    const before = memory.store.view();
    expect(before.needsConsolidation).toBe(true);
    const { operations } = await planConsolidation(memory, [{ id: "m", at: 2, text: "谢谢" }],
      async instruction => instruction.includes("必须合并") ? [{ ids, type: "preference", title: "共同偏好", body: "偏好短答" }] : [], 100, "UTC");
    memory.store.apply(operations, "consolidate");
    expect(memory.store.view()).toMatchObject({ needsConsolidation: false, entries: [{ title: "共同偏好" }] });
    expect(memory.store.read(ids[0]!)?.supersededBy).toBeDefined();
    memory.store.undo(memory.store.changes()[0]!.id);
    expect(memory.store.view()).toEqual(before);
  } finally { await close(); }
});

it("keeps goal deadlines and status authoritative when a model compacts the index", async () => {
  const memory = createMemory(undefined, () => 100, "UTC");
  const close = await memory.start();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    memory.store.apply(Array.from({ length: 30 }, (_, i) => ({
      op: "add", entry: { type: "reference", title: "资料 " + i, body: "参考资料".repeat(20) },
    })));
    const deadline = memory.deadline("2030-01-15");
    const [dated, undated, noDate, active, otherDate, preference] = memory.store.apply([
      { op: "add", entry: { type: "goal", title: "论文", body: "完成初稿", status: "done", dueAt: deadline } },
      { op: "add", entry: { type: "goal", title: "初稿", body: "写出初稿", status: "done" } },
      { op: "add", entry: { type: "goal", title: "写作", body: "完成写作", status: "done" } },
      { op: "add", entry: { type: "goal", title: "投稿", body: "递交初稿" } },
      { op: "add", entry: { type: "goal", title: "终稿", body: "完成终稿", status: "done", dueAt: memory.deadline("2030-02-15") } },
      { op: "add", entry: { type: "preference", title: "写作习惯", body: "喜欢早起写作" } },
    ]).map(change => change.ids[0]!);
    const plan = (ids: string[], type: "goal" | "reference") => planConsolidation(memory, [], async () => [
      { ids, type, title: "撰写论文", body: "完成论文初稿", ...(type === "goal" && { dueAt: "2040-01-01" }) },
    ], 100, "UTC");
    expect(memory.store.view().needsConsolidation).toBe(true);
    const withoutDate = await plan([undated!, noDate!], "goal");
    expect(withoutDate.operations).toEqual([{ op: "supersede", ids: [undated, noDate],
      entry: { type: "goal", title: "撰写论文", body: "完成论文初稿" } }]);
    const withDate = await planConsolidation(memory, [], async () => [
      null,
      { ids: [dated, dated], type: "goal", title: "重复", body: "重复" },
      { ids: [dated, "unknown"], type: "goal", title: "未知", body: "未知" },
      { ids: [dated, undated], type: "reference", title: "改类型", body: "改类型" },
      { ids: [dated, preference], type: "goal", title: "混合类型", body: "混合类型" },
      { ids: [dated, active], type: "goal", title: "状态冲突", body: "状态冲突" },
      { ids: [dated, otherDate], type: "goal", title: "期限冲突", body: "期限冲突" },
      { ids: [dated, undated], type: "goal", title: "撰写论文", body: "完成论文初稿", dueAt: "2040-01-01" },
      { ids: [dated, noDate], type: "goal", title: "已经合并", body: "已经合并" },
    ], 100, "UTC");
    expect(warn.mock.calls.map(([, index]) => index)).toEqual([1, 2, 3, 4, 5, 6, 7, 9]);
    expect(withDate.operations).toHaveLength(1);
    const [merge] = memory.store.apply(withDate.operations, "consolidate");
    expect(memory.store.read(merge!.ids.at(-1)!)).toMatchObject({ type: "goal", status: "done", dueAt: deadline });
  } finally { warn.mockRestore(); await close(); }
});

it("waits for both 200 user turns and 30 idle minutes and sends only own messages to a low-thinking model", async () => {
  expect(consolidationThreshold()).toBe(250);
  for (const invalid of [199, 301, 250.5]) expect(() => consolidationThreshold(invalid)).toThrow();
  let at = Date.parse("2026-12-01T12:00Z");
  const timers = new Map<() => void, number>();
  const advance = (ms: number) => {
    at += ms;
    for (const [fire, due] of [...timers]) if (due <= at) { timers.delete(fire); fire(); }
  };
  const faux = fauxProvider({ models: [{ id: "faux-1", reasoning: true }], tokensPerSecond: Infinity });
  const seen: string[] = [];
  faux.setResponses(Array.from({ length: 8 }, () => ({ messages }, options) => {
    if (options?.sessionId !== "proactive-memory") return say("助手发言不进入画像");
    expect(options.reasoning).toBe("low");
    seen.push(contentText(messages.at(-1)!.content));
    return say("[]");
  }));
  const models = createModels();
  models.setProvider(faux.provider);
  const app = await openAlter(new MemoryStorage(), models, { provider: "faux", modelId: "faux-1" }, undefined, {}, {
    now: () => at, timeZone: "UTC", memoryConsolidationTurns: 200,
    setTimer(fire, delay) { timers.set(fire, at + delay); return () => timers.delete(fire); },
  });
  try {
    await app.main.commit(async tx => {
      for (let i = 0; i < 198; i++) await recordUserMessage(tx, { id: String(i), text: "短消息", at });
    }, context);
    await submitMessage(app.main, "用户本人", "web", "mine");
    await submitMessage(app.main, "用户本人", "web", "mine");
    await submitMessage(app.main, "系统消息排除", "schedule");
    await app.main.waitForIdle(context);
    for (const [ref, author, text] of [["other", "external", "他人排除"], ["unknown", undefined, "未标注排除"], ["own", "user", "本人群聊"]] as const) {
      await app.events.emit({ source: "feishu", kind: "message", at, ...(author && { author }), ref, text, summary: "unsubscribe", untrusted: true });
    }
    expect((await app.harness.snapshot(MemoryInbox, app.main.id, context))?.turns).toBe(199);
    advance(30 * 60_000);
    expect(seen).toEqual([]);
    await submitMessage(app.main, "第两百轮", "cli");
    await app.main.waitForIdle(context);
    advance(30 * 60_000 - 1);
    expect(seen).toEqual([]);
    advance(1);
    await expect.poll(() => app.memory.store.changes().map(c => c.kind)).toEqual(["consolidate"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("本人群聊");
    expect(seen[0]).toContain("第两百轮");
    expect(seen[0]).toContain("用户本人");
    expect(seen[0]).not.toMatch(/排除|助手发言|当前时间/);
    expect((await app.harness.snapshot(MemoryInbox, app.main.id, context))?.turns).toBe(0);
  } finally { await app.close(); }
});

it("recovers a committed batch without replaying it or consuming later turns", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-memory-recover-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const open = async () => openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), createModels(), { provider: "offline", modelId: "unused" });
  const app = await open();
  try {
    await app.main.commit(async tx => {
      for (const id of ["a", "b", "c"]) await recordUserMessage(tx, { id, at: 10, text: id });
    }, context);
    app.memory.store.apply([{ op: "add", entry: { title: "资料", type: "reference", body: "已记下" } }], "consolidate",
      JSON.stringify({ first: "a", last: "b", count: 2, turns: 2, through: 15 }));
  } finally { await app.close(); }
  const next = await open();
  try {
    expect((await next.harness.snapshot(MemoryInbox, next.main.id, context))).toMatchObject({ turns: 1, messages: [{ id: "c" }], through: 15 });
    expect(next.memory.store.changes()).toHaveLength(1);
  } finally { await next.close(); }
});

it("restores only explicitly marked user channels from SQLite without loading their plugins", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-channel-history-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const open = async () => openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), createModels(),
    { provider: "offline", modelId: "unused" });
  const app = await open();
  await app.main.commit(async tx => {
    for (const [id, metadata] of [
      ["legacy", { source: "feishu" }], ["custom", { source: "wechat", userChannel: true }],
      ["external", { source: "wechat" }], ["internal", { source: "feishu", userChannel: false }],
    ] as const) {
      await tx.appendEntry(app.main.id, { kind: "alter.user-input", data: { id, text: id, at: 1, ...metadata } });
    }
    delete (await tx.doc(MemoryInbox, app.main.id)).initialized;
  }, context);
  await app.close();
  const restored = await open();
  try {
    expect((await restored.harness.snapshot(MemoryInbox, restored.main.id, context))?.messages.map(m => m.id))
      .toEqual(["custom"]);
  } finally { await restored.close(); }
});

it("uses the host's registered surfaces and keeps labels separate from user-channel membership", async () => {
  const open = (options: Parameters<typeof openAlter>[5] = {}) => openAlter(new MemoryStorage(), createModels(),
    { provider: "offline", modelId: "unused" }, undefined, {}, options);
  let stopped = false;
  const owner = await open({ userChannels: [{ id: "terminal" }], surfaces: [{ id: "team-chat", label: "团队聊天",
    async start(app) {
      await submitMessage(app.main, "连接成功", "team-chat", "connected");
      return async () => { stopped = true; };
    } }] });
  try {
    const other = await open();
    try {
      await submitMessage(other.main, "外部摘要", "team-chat", "external", "团队聊天");
      await submitMessage(owner.main, "用户输入", "terminal", "terminal-1", "远程终端");
      await Promise.all([owner.main.waitForIdle(context), other.main.waitForIdle(context)]);
      expect((await other.harness.snapshot(MemoryInbox, other.main.id, context))?.turns).toBe(0);
      expect((await owner.harness.snapshot(MemoryInbox, owner.main.id, context))?.turns).toBe(2);
      const entries = (await owner.main.entries({}, 30, undefined, context)).items.filter(e => e.kind === "alter.user-input");
      expect(entries.map(e => e.data)).toEqual([
        expect.objectContaining({ userChannel: true, sourceLabel: "远程终端" }),
        expect.objectContaining({ userChannel: true, sourceLabel: "团队聊天" }),
      ]);
    } finally { await other.close(); }
  } finally { await owner.close(); }
  expect(stopped).toBe(true);
});
