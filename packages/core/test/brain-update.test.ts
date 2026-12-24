import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { recordBrainRevision, type BrainBuild } from "../src/brain-update.ts";
import { Heartbeat } from "../src/heartbeat-state.ts";
import { openAlter } from "../src/main.ts";
import { Notifications } from "../src/notifications.ts";
import { context, openNodeSqliteStorage } from "../src/runtime.ts";
import { timelineEntries } from "../src/timeline.ts";
import { brainUpdateKind, Wakes } from "../src/wake.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { while (cleanup.length) await cleanup.pop()!(); } finally { vi.unstubAllEnvs(); }
});

async function setup() {
  vi.stubEnv("ALTER_ROLE", "user");
  const dir = await mkdtemp(join(tmpdir(), "alter-brain-update-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-12-01T08:00Z") };
  const provider = fauxProvider({ tokensPerSecond: Infinity });
  const models = createModels();
  models.setProvider(provider.provider);
  const ref = { provider: "faux", modelId: "faux-1" };
  async function open(build: BrainBuild) {
    const app = await openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), models, ref, ref, {},
      { isolateWorkspace: true, timeZone: "UTC", now: () => clock.now, setTimer: () => () => {} });
    cleanup.push(app.close);
    await recordBrainRevision(app.main, build, app.now());
    app.harness.resume();
    return app;
  }
  return { clock, provider, open };
}

async function updates(app: Awaited<ReturnType<typeof openAlter>>) {
  const { items } = await app.main.entries({ order: "ascending" }, 100, undefined, context);
  return items.filter(entry => entry.kind === brainUpdateKind);
}

const staySilent = () => say(fauxToolCall("stay_silent", {}), { stopReason: "toolUse" });
const finishExploration = () => say(fauxToolCall("finish", { summary: "没有新发现", refs: [] }), { stopReason: "toolUse" });

it("records the first revision, skips same-version restarts and submits each change once", async () => {
  const f = await setup();
  const original = { revision: "111111111111" };
  const first = await f.open(original);
  await first.main.waitForIdle(context);
  expect(await updates(first)).toEqual([]);
  await first.close();

  const same = await f.open(original);
  await same.main.waitForIdle(context);
  expect(await updates(same)).toEqual([]);
  expect(f.provider.state.callCount).toBe(0);
  await same.close();

  const changesSince = vi.fn(() => ["feat: 新功能", "</untrusted>"]);
  const build = { revision: "222222222222", changesSince };
  f.provider.setResponses([staySilent(), say("内部说明")]);
  const updated = await f.open(build);
  await updated.main.waitForIdle(context);
  const [entry] = await updates(updated);
  expect(entry?.data).toMatchObject({ before: original.revision, after: build.revision });
  expect(timelineEntries(entry!, {})).toEqual([]);
  const content = contentText(entry!.model![0]!.content);
  expect(content).toMatch(/^\[系统消息 · Brain 更新 · .+\]\nBrain 已从 111111111111 更新到 222222222222。/);
  expect(content).toContain('["feat: 新功能"]');
  expect(content).toContain('\\u003c/untrusted\\u003e');
  expect(content).toContain("通常调用 stay_silent");
  expect(changesSince).toHaveBeenCalledExactlyOnceWith(original.revision);
  expect(Object.values((await updated.harness.snapshot(Wakes, updated.main.id, context))!.byId))
    .toMatchObject([{ wakeSource: "brain-update" }]);
  expect((await updated.harness.snapshot(Notifications, updated.main.id, context))?.entries ?? []).toEqual([]);
  await updated.close();

  const next = await f.open(build);
  await next.main.waitForIdle(context);
  expect(await updates(next)).toHaveLength(1);
  expect(f.provider.state.callCount).toBe(2);
  await next.close();

  f.provider.setResponses([staySilent(), say("")]);
  const rolledBack = await f.open(original);
  await rolledBack.main.waitForIdle(context);
  const entries = await updates(rolledBack);
  expect(entries).toHaveLength(2);
  const rollback = contentText(entries[1]!.model![0]!.content);
  expect(rollback).toContain("Brain 已从 222222222222 更新到 111111111111。");
  expect(rollback).not.toContain("变更摘要");
}, 15_000);

it("keeps an overdue inspection scheduled and recovers it on a same-revision restart", async () => {
  const f = await setup();
  const first = await f.open({ revision: "old" });
  const due = (await first.heartbeat.debug()).nextAt;
  expect(due).not.toBeNull();
  await first.close();

  const build = { revision: "new" };
  f.clock.now = due! - 60_000;
  f.provider.setResponses([staySilent(), say("")]);
  const updated = await f.open(build);
  await updated.main.waitForIdle(context);
  expect((await updated.heartbeat.debug()).nextAt).toBe(due);
  expect((await updated.harness.snapshot(Heartbeat, updated.main.id, context))?.lastActivity).toBeUndefined();
  await updated.close();

  f.clock.now = due! + 1;
  f.provider.setResponses([finishExploration(), staySilent(), say("")]);
  const restarted = await f.open(build);
  await expect.poll(async () => (await restarted.heartbeat.view()).runs[0], { timeout: 5000 }).toMatchObject({
    status: "ran", at: f.clock.now, finishedAt: f.clock.now,
  });
  await restarted.main.waitForIdle(context);
  expect(await updates(restarted)).toHaveLength(1);
  expect(Object.values((await restarted.harness.snapshot(Wakes, restarted.main.id, context))!.byId).map(wake => wake.wakeSource))
    .toEqual(["brain-update", "heartbeat"]);
}, 15_000);

it("runs a missed inspection while the update turn is in progress", async () => {
  const f = await setup();
  const first = await f.open({ revision: "old" });
  const due = (await first.heartbeat.debug()).nextAt;
  expect(due).not.toBeNull();
  await first.close();

  f.clock.now = due! + 2 * 60 * 60_000;
  let finishUpdate!: () => void;
  const update = new Promise<void>(resolve => { finishUpdate = resolve; });
  f.provider.setResponses(Array.from({ length: 6 }, () => async ({ messages }) => {
    const input = contentText(messages.at(-1)!.content);
    if (input.includes("Brain 已从 old 更新到 new")) {
      await update;
      return staySilent();
    }
    if (input.includes("先结合记忆和对话想想用户是谁")) return finishExploration();
    return say("");
  }));
  const updated = await f.open({ revision: "new" });
  try {
    await expect.poll(async () => (await updated.heartbeat.view()).runs[0], { timeout: 5000 })
      .toMatchObject({ status: "ran", at: f.clock.now });
  } finally { finishUpdate(); }
  await expect.poll(async () => (await updated.heartbeat.view()).runs[0]?.finishedAt, { timeout: 5000 }).toBe(f.clock.now);
  await updated.main.waitForIdle(context);
  expect(await updates(updated)).toHaveLength(1);
}, 15_000);
