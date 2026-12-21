import { AllowedCapabilities } from "../src/settings.ts";
import "../../task-workspace/test/fixtures/mock-home.ts";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import { contentText, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { answerUserPermission, Audit, Requests } from "../src/broker.ts";
import { createCalendarPlugin } from "../../../plugins/calendar/src/index.ts";
import { readTranscript, submitMessage, submitWake } from "../src/timeline.ts";
import { createBrowserPlugin } from "../../../plugins/browser/src/index.ts";
import { fakeEgo } from "../../../plugins/browser/test/fake.ts";
import { createMailPlugin } from "../../../plugins/mail/src/index.ts";
import { Sends } from "../../../plugins/mail/src/send.ts";
import { config as mailConfig, fakeMail, messageId, outgoing } from "../../../plugins/mail/test/fake.ts";
import type { AlterPlugin } from "../src/capabilities.ts";
import { compactMain } from "../src/compaction.ts";
import { Notifications } from "../src/notifications.ts";
import { Events, openAlter } from "../src/main.ts";
import { collapseMainToolRuns } from "../src/main-tool-context.ts";
import { context, defineTool, LiveDoc, MemoryStorage, reply, openNodeSqliteStorage, ToolResultEntry, type HarnessOptions, type Storage } from "../src/runtime.ts";
import { stats } from "../src/stats.ts";
import { Ledger, Tasks, type Permission } from "../src/state.ts";
import { observeSurface, stopMainTurn } from "../src/observe.ts";
import { defaultWorkspaceRoot } from "@alter/task-workspace";
import { unescapeNewlines } from "@alter/task-workspace/report";
import { protocolVersion, type Harness, type HubMessage } from "@alter/node-protocol";

type Alter = Awaited<ReturnType<typeof openAlter>>;
type Route = (text: string, last: Message, history: Message[], offered: string[], signal?: AbortSignal) => AssistantMessage | Promise<AssistantMessage>;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function call(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return say(fauxToolCall(name, args), { stopReason: "toolUse" });
}
function dispatch(brief: string, permission: Permission = "restricted", mode = "fresh") {
  return call("dispatch_task", { brief, permission, context: mode });
}
function finish(summary: string) {
  return call("finish", { summary, refs: [] });
}
async function open(route: Route, storage: Storage = new MemoryStorage(), plugins: AlterPlugin[] = [], approvalTimeoutMs?: number,
  clock: Pick<HarnessOptions, "now" | "setTimer"> & { timeZone?: string } = {}, demos?: boolean, judgeReply?: (text: string) => AssistantMessage) {
  const faux = fauxProvider({ models: [{ id: "faux-1", reasoning: true }] });
  faux.setResponses(Array.from({ length: 160 }, () => ({ messages }, options) => {
    if (options?.metadata?.alterConversation === "judge") return judgeReply?.(contentText(messages.at(-1)!.content)) ?? say(JSON.stringify({
      inScope: JSON.parse(contentText(messages.at(-1)!.content)).statement.some((item: { target: string }) => !item.target), reason: "核对用户要求" }));
    const tools = new Set<string>();
    for (const msg of messages) {
      if (msg.role !== "system") continue;
      for (const tool of msg.toolsRemoved ?? []) tools.delete(tool.name);
      for (const tool of msg.toolsAdded ?? []) tools.add(tool.name);
    }
    const last = messages.findLast(msg => msg.role !== "system")!;
    const text = contentText(last.content);
    return route(last.role === "user" ? text.replace(/^\[(?:当前时间|用户消息|系统消息) [^\n]*\]\n/, "") : text, last, messages, [...tools].sort(), options?.signal);
  }));
  const models = createModels();
  models.setProvider(faux.provider);
  const app = await openAlter(storage, models, { provider: "faux", modelId: "faux-1" }, undefined, {}, { plugins, approvalTimeoutMs, demos, ...clock });
  cleanup.push(app.close);
  return app;
}
async function commandStorage() {
  const dir = await mkdtemp(join(tmpdir(), "alter-commands-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return openNodeSqliteStorage(join(dir, "main.sqlite"));
}
function commandArgs(name: string, args: unknown) {
  return { command: `${name.replace("_", " ")} --json '${JSON.stringify(args)}'` };
}
async function input(app: Alter, content: string) {
  const submission = await app.main.submit({ type: "input", content }, context);
  expect((await submission.wait(context)).status).toBe("done");
  await app.main.waitForIdle(context);
}
async function userInput(app: Alter, text: string) {
  await submitMessage(app.main, text);
  await app.main.waitForIdle(context);
}
async function ledger(app: Alter) {
  return (await app.harness.snapshot(Ledger, app.main.id, context))?.entries ?? [];
}
async function incoming(app: Alter) {
  const page = await app.main.entries({ order: "ascending" }, 200, undefined, context);
  return page.items.flatMap(entry => (entry.model ?? []).flatMap(msg => msg.role === "user" ? [contentText(msg.content)] : []));
}

const memoryTools = ["memory_delete", "memory_read", "memory_search", "memory_write"];
const controls = ["digest_source", "dispatch_task", "enable_tool", "node_sessions", "node_status", "read_skill",
  "send_file", "stay_silent", "task_message", "task_status", "task_stop",
  "view_image", "watch", "watch_cancel", "watch_list"];
const taskTools = ["calendar_create", "calendar_list", "calendar_update", "finish", ...memoryTools, "notes_read", "outbox_send"];

it("interrupts the main model from a registered channel ahead of system wakes and lets its child finish", async () => {
  const started = gate();
  const releaseOld = gate();
  const childStarted = gate();
  const releaseChild = gate();
  const order: string[] = [];
  let oldSignal: AbortSignal | undefined;
  let childSignal: AbortSignal | undefined;
  const app = await open(async (text, last, _, __, signal) => {
    if (text === "delegate") return dispatch("child");
    if (text === "child") {
      childSignal = signal;
      childStarted.resolve();
      await releaseChild.promise;
      return finish("child finished");
    }
    if (last.role === "toolResult" && last.toolName === "dispatch_task") {
      oldSignal = signal;
      started.resolve();
      await releaseOld.promise;
      return say("superseded answer");
    }
    if (text.endsWith("收到")) order.push("user");
    if (text.startsWith("scheduled")) order.push("schedule");
    return say("OK");
  });
  cleanup.push(async () => { releaseOld.resolve(); releaseChild.resolve(); });
  app.registerUserChannel({ id: "mail", label: "邮件" });
  await submitMessage(app.main, "delegate", "web", "original");
  await Promise.all([started.promise, childStarted.promise]);
  await app.main.commit(tx => submitWake(tx, app.main, { id: "schedule", kind: "alter.schedule",
    at: app.now(), content: "scheduled", data: {} }), context);
  await submitMessage(app.main, "delegate", "web", "original"); // A retried delivery is already admitted.
  expect(oldSignal?.aborted).toBe(false);
  await submitMessage(app.main, "收到", "mail");
  await expect.poll(() => order).toEqual(["user", "schedule"]);
  expect(oldSignal?.aborted).toBe(true);
  expect(childSignal?.aborted).toBe(false);
  expect((await incoming(app)).find(text => text.endsWith("收到"))).toMatch(/用户消息 · 邮件.*\n\[系统消息 · 回合打断\] 上一回合被用户新消息打断/);
  releaseChild.resolve();
  await expect.poll(async () => (await ledger(app)).map(row => row.summary)).toContain("child finished");
  await app.main.waitForIdle(context);
  expect(await readTranscript(app.main)).not.toContainEqual(expect.objectContaining({ text: "superseded answer" }));
});

it.each([false, true])("gives an in-flight main tool up to ten seconds and skips sequential calls (timeout=%s)", async timeout => {
  const at = Date.now();
  const started = gate();
  const release = gate();
  let fireDeadline: (() => void) | undefined;
  let toolSignal: AbortSignal | undefined;
  const skip = vi.fn(async () => reply("unexpected"));
  const app = await open((text, last) => {
    if (text === "lease") return call("enable_tool", { capability: "probe" });
    if (text === "run") return say([fauxToolCall("probe_slow", {}), fauxToolCall("probe_skip", {})], { stopReason: "toolUse" });
    if (last.role === "toolResult" && last.toolName.startsWith("probe_")) return say("superseded answer");
    return say("OK");
  }, new MemoryStorage(), [{
    capability: { id: "probe", mainLeasable: true, actions: [{ name: "slow", effect: "read" }, { name: "skip", effect: "read" }] },
    tools: [
      defineTool({ name: "probe_slow", description: "Wait for the test", parameters: obj({}), async execute(_, __, ctx) {
        toolSignal = ctx.abortSignal;
        started.resolve();
        await release.promise;
        return reply("finished within grace period");
      } }),
      defineTool({ name: "probe_skip", description: "Pending step", parameters: obj({}), execute: skip }),
    ],
  }], undefined, {
    now: () => at,
    setTimer(callback, delay) {
      if (delay === 10_000) {
        fireDeadline = callback;
        return () => { fireDeadline = undefined; };
      }
      const timer = setTimeout(callback, delay);
      return () => clearTimeout(timer);
    },
  });
  cleanup.push(async () => release.resolve());
  await userInput(app, "lease");
  await submitMessage(app.main, "run");
  await started.promise;
  app.registerUserChannel({ id: "custom" });
  await submitMessage(app.main, "改一下", "custom");
  await expect.poll(() => typeof fireDeadline).toBe("function");
  await submitMessage(app.main, "补充一条", "cli");
  expect(toolSignal?.aborted).toBe(false);
  expect((await incoming(app)).some(text => text.endsWith("改一下"))).toBe(false);
  if (timeout) fireDeadline!();
  else release.resolve();
  await app.main.waitForIdle(context);
  if (timeout) expect(toolSignal?.aborted).toBe(true);
  expect(skip).not.toHaveBeenCalled();
  expect(await readTranscript(app.main)).toContainEqual(expect.objectContaining({
    kind: "tool_result", tool: "probe_slow", isError: timeout,
    text: timeout ? expect.stringContaining("aborted") : "finished within grace period",
  }));
  const followups = (await incoming(app)).slice(-2);
  expect(followups[0]).toContain("当时未完成的工具调用：probe_slow、probe_skip");
  expect(followups[0]).toMatch(/\n改一下$/);
  expect(followups[1]).toMatch(/^\[用户消息 · 命令行[^\n]*\]\n补充一条$/);
  expect(await readTranscript(app.main)).not.toContainEqual(expect.objectContaining({ text: "superseded answer" }));
});

it("resumes an accepted interruption after reopening SQLite during the tool grace period", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-interrupt-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, "test.sqlite");
  const started = gate();
  const release = gate();
  let at = Date.now();
  const plugin: AlterPlugin = {
    capability: { id: "probe", mainLeasable: true, actions: [{ name: "slow", effect: "read" }] },
    tools: [defineTool({ name: "probe_slow", description: "Wait for the test", parameters: obj({}), async execute() {
      started.resolve();
      await release.promise;
      return reply("late result");
    } })],
  };
  const clock = { now: () => at };
  const app = await open(text => {
    if (text === "lease") return call("enable_tool", { capability: "probe" });
    if (text === "run") return call("probe_slow", {});
    return say("superseded answer");
  }, await openNodeSqliteStorage(db), [plugin], undefined, clock);
  cleanup.push(async () => release.resolve());
  await userInput(app, "lease");
  await submitMessage(app.main, "run");
  await started.promise;
  await submitMessage(app.main, "resume after restart");
  await app.close();
  at += 11_000;
  const restarted = await open(text => say(text.endsWith("resume after restart") ? "processed after restart" : "superseded answer"),
    await openNodeSqliteStorage(db), [plugin], undefined, clock);
  await restarted.main.waitForIdle(context);
  expect((await incoming(restarted)).at(-1)).toContain("上一回合被用户新消息打断");
  expect(await readTranscript(restarted.main)).toContainEqual(expect.objectContaining({ text: "processed after restart" }));
  expect(await readTranscript(restarted.main)).not.toContainEqual(expect.objectContaining({ text: "late result" }));
});

it("offers only real plugins when demos are off, so no simulated send exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-no-demos-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let system = "";
  let taskSeen: string[] = [];
  const app = await open((text, last, messages, tools) => {
    if (text === "go") {
      system = messages.map(m => m.role === "system" ? JSON.stringify(m) : "").join("");
      return dispatch("look");
    }
    if (text === "look") { taskSeen = tools; return finish("done"); }
    return say("ok");
  }, await commandStorage(), [createCalendarPlugin({ dataDir: dir, timeZone: "Asia/Shanghai" })], undefined, {}, false);
  expect(app.capabilities.manifests.map(cap => cap.id)).toEqual(["memory", "calendar", "brain", "schedule"]);
  await input(app, "go");
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  expect(system).toContain("cal — 本地日历");
  expect(system).not.toMatch(/outbox|notes|示例/);
  expect(taskSeen).toEqual(["calendar_create", "calendar_delete", "calendar_list", "calendar_restore", "calendar_update", "finish", ...memoryTools]);
});

it("dispatches a fresh notes task and delivers its ledger summary to the main model", async () => {
  let mainTools: string[] = [];
  let workerTools: string[] = [];
  let report = "";
  const app = await open((text, last, _, offered) => {
    if (text === "delegate") {
      mainTools = offered;
      return dispatch("read welcome", "restricted");
    }
    if (text === "read welcome") {
      workerTools = offered;
      return call("notes_read", { id: "welcome" });
    }
    if (last.role === "toolResult" && last.toolName === "notes_read") {
      return call("finish", { summary: text, refs: [{ kind: "note", ref: "welcome" }] });
    }
    if (text.includes(" finished: ")) report = text;
    return say("OK");
  });
  await input(app, "delegate");
  await expect.poll(() => report).toContain("finished: Remember the planning meeting.");
  expect(mainTools).toEqual(controls);
  expect(workerTools).toEqual(taskTools);
  expect(await ledger(app)).toEqual([{
    summary: "Remember the planning meeting.", refs: [{ kind: "note", ref: "welcome" }],
    taskId: expect.stringMatching(/^task-/), at: expect.any(Number),
  }]);
});

it("saves an overlong task report outside the task cwd and sends only the excerpt to main", async ({ onTestFinished }) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "alter-report-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const prefix = "详".repeat(3999);
  const summary = prefix + "😀\nOnly in the full report";
  let report = "";
  const app = await open(text => {
    if (text === "delegate") return call("dispatch_task", { brief: "prepare report", context: "fresh", permission: "restricted", cwd });
    if (text === "prepare report") return finish(summary);
    if (text.includes(" finished: ")) report = text;
    return say("OK");
  });
  await input(app, "delegate");
  await expect.poll(() => report).toContain(prefix);
  expect(report).not.toContain("Only in the full report");
  const excerpt: string = JSON.parse(report.split("\n<untrusted>\n")[1]!.split("\n</untrusted>")[0]!);
  expect(excerpt).toContain(prefix + "\n\n完整报告已保存到 ");
  const path = excerpt.split("\n\n完整报告已保存到 ")[1]!;
  expect(dirname(path)).toBe(join(defaultWorkspaceRoot, "reports"));
  expect(await readFile(path, "utf8")).toBe(summary);
  expect(await readdir(cwd)).toEqual([]);
  expect((await ledger(app))[0]?.summary).toBe(summary);
});

it.each([false, true])("answers once for a fast report, including after a failed model request=%s", async failOnce => {
  const result = "Created three calendar events";
  const reported = gate();
  let failed = false;
  const app = await open(async (text, last) => {
    if (text === "delegate") return dispatch("create events");
    if (text === "create events") return finish(result);
    if (last.role === "toolResult" && last.toolName === "dispatch_task") {
      await reported.promise;
      return call("task_status", { taskId: text.split(" ")[0]! });
    }
    if (!text.includes(result)) return say("missing result");
    if (failOnce && !failed) { failed = true; throw new Error("offline model unavailable"); }
    return say(result);
  });
  const feed = await observeSurface(app, event => {
    if (event.event === "timeline" && event.data.kind === "report") reported.resolve();
  });
  cleanup.push(async () => feed.detach());
  await submitMessage(app.main, "delegate");
  await app.main.waitForIdle(context);
  if (failOnce) {
    expect(failed).toBe(true);
    await expect.poll(() => feed.snapshot().timeline.some(item => item.kind === "message" && item.text === result)).toBe(true);
  }
  expect(feed.snapshot().timeline.filter(item => item.kind === "message").map(item => item.text)).toEqual([result]);
});

it("starts a report turn when the worker finishes after the user turn", async () => {
  const release = gate();
  const app = await open(async text => {
    if (text === "delegate") return dispatch("slow work");
    if (text === "slow work") { await release.promise; return finish("verified later"); }
    return say(text.includes("finished: verified later") ? "verified later" : "working");
  });
  await input(app, "delegate");
  expect(await ledger(app)).toEqual([]);
  release.resolve();
  await expect.poll(async () => (await readTranscript(app.main)).flatMap(m => m.kind === "assistant" ? [m.text] : []))
    .toEqual(["working", "verified later"]);
});

it("tells main not to poll a task it started this turn, but answers status in a later turn", async () => {
  const release = gate();
  let polled: { text: string; error?: boolean } | undefined;
  let later = "";
  const app = await open(async (text, last) => {
    if (text === "delegate") return dispatch("slow work");
    if (text === "slow work") { await release.promise; return finish("done later"); }
    if (last.role === "toolResult" && last.toolName === "dispatch_task") return call("task_status", { taskId: text.split(" ")[0]! });
    if (last.role === "toolResult" && last.toolName === "task_status" && !polled) polled = { text, error: last.isError };
    else if (last.role === "toolResult" && last.toolName === "task_status") later = text;
    if (text.startsWith("check task-")) return call("task_status", { taskId: text.slice(6) });
    return say("ok");
  });
  await input(app, "delegate");
  expect(polled).toMatchObject({ error: true, text: expect.stringContaining("自动送回") });
  const [taskId] = Object.keys((await app.harness.snapshot(Tasks, app.main.id, context))!.byId);
  await userInput(app, `check ${taskId}`);
  expect((await app.harness.snapshot(Notifications, app.main.id, context))?.entries[0]).toMatchObject({ channel: "web", taskId });
  expect(JSON.parse(later)).toMatchObject({ taskId, status: "running" });
  release.resolve();
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
});

it("delivers concurrent reports in full to one main request and settles them with the user input", async () => {
  const release = gate();
  const reported = gate();
  const briefs = ["first", "second"];
  const summary = (brief: string) => brief + " " + "details ".repeat(50) + "end";
  const app = await open(async (text, last, messages) => {
    if (text === "delegate") return say(briefs.map(brief => fauxToolCall("dispatch_task",
      { brief, permission: "restricted", context: "fresh" })), { stopReason: "toolUse" });
    if (briefs.includes(text)) { await release.promise; return finish(summary(text)); }
    if (last.role === "toolResult" && last.toolName === "dispatch_task") {
      release.resolve();
      await reported.promise;
      return call("task_status", {});
    }
    const seen = briefs.filter(brief => messages.some(m => m.role === "user" && contentText(m.content).includes(summary(brief))));
    return say(seen.join(", "));
  });
  const ids: string[] = [];
  const feed = await observeSurface(app, event => {
    if (event.event === "timeline" && event.data.kind === "report") {
      ids.push(event.data.id);
      if (ids.length === 2) reported.resolve();
    }
  });
  cleanup.push(async () => feed.detach());
  const user = await submitMessage(app.main, "delegate");
  await app.main.waitForIdle(context);
  expect(feed.snapshot().timeline.filter(item => item.kind === "message").map(item => item.text)).toEqual(["first, second"]);
  const receipts = await app.main.commit(tx => Promise.all([user, ...ids].map(id => tx.submissionByRequest(app.main.id, id))), context);
  expect(receipts).toHaveLength(3);
  expect(receipts[0]?.answer).toBeDefined();
  expect(receipts).toEqual(Array(3).fill(expect.objectContaining({ status: "done", answer: receipts[0]!.answer })));
});

it("never asks the user twice in one task after a denial, while a new task asks again", async () => {
  const results: string[] = [];
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("send greeting", "restricted");
    if (text === "again") return dispatch("send again", "restricted");
    if (text === "send greeting" || text === "send again") return call("outbox_send", { message: "hello" });
    if (last.role === "toolResult" && last.toolName === "outbox_send") {
      results.push(text);
      // Retry once, as models sometimes do despite the denial message.
      return results.length === 1 ? call("outbox_send", { message: "hello again" }) : finish(text);
    }
    return say("OK");
  });
  await input(app, "delegate");
  const first = await parked(app);
  await answerUserPermission(app.main, { requestId: first.id, decision: "deny" });
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  expect(results[1]).toContain("already declined outbox_send");
  const audit = await app.harness.snapshot(Audit, app.main.id, context);
  expect(audit?.entries.filter(e => e.tool === "outbox_send").map(e => e.decision)).toEqual(["park", "deny", "deny"]);
  expect((await app.harness.snapshot(Requests, app.main.id, context))!.pending).toEqual({});

  await input(app, "again");
  const second = await parked(app);
  expect(second).toMatchObject({ audience: "user", tool: "outbox_send" });
});

it("allows the same task to send rewritten arguments after once", async () => {
  let sends = 0;
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("send twice", "restricted");
    if (text === "send twice") return call("outbox_send", { message: "one" });
    if (last.role === "toolResult" && last.toolName === "outbox_send") {
      return ++sends === 1 ? call("outbox_send", { message: "two" }) : finish("sent");
    }
    return say("OK");
  });
  await input(app, "delegate");
  const first = await parked(app);
  await answerUserPermission(app.main, { requestId: first.id, decision: "once" });
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  expect(app.demo.outbox).toEqual(["one", "two"]);
});

it.each([true, false])("routes a restricted send to the user, allow=%s", async allow => {
  let sendResult = "";
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("send greeting", "restricted");
    if (text === "send greeting") return call("outbox_send", { message: "hello" });
    if (last.role === "toolResult" && last.toolName === "outbox_send") {
      sendResult = text;
      return finish(text);
    }
    return say("OK");
  });
  await input(app, "delegate");
  const request = await parked(app);
  expect(request.audience).toBe("user");
  await answerUserPermission(app.main, { requestId: request.id, decision: allow ? "once" : "deny", note: "keep it private" });
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  expect((await incoming(app)).filter(line => line.startsWith("permission request "))).toEqual([]);
  expect(sendResult).toContain(allow ? "Recorded in outbox" : "keep it private");
  expect(app.demo.outbox).toEqual(allow ? ["hello"] : []);
  const audit = await app.harness.snapshot(Audit, app.main.id, context);
  expect(audit?.entries.filter(e => e.tool === "outbox_send").map(e => e.decision)).toEqual(["park", allow ? "allow" : "deny"]);
});

async function parked(app: Alter) {
  const find = async () => {
    const requests = await app.harness.snapshot(Requests, app.main.id, context);
    const request = Object.values(requests?.pending ?? {}).find(req => !req.checking);
    if (!request) return;
    const task = (await app.harness.snapshot(Tasks, app.main.id, context))?.byId[request.taskId];
    const conversation = request.taskId === "main" ? app.main.id : task?.conversationId;
    if (!conversation) return;
    const live = await app.harness.snapshot(LiveDoc, conversation, context);
    if (live?.tools?.some(slot => slot.taskId === request.toolTask && slot.status === "sleeping")) return request;
  };
  await expect.poll(find).toBeDefined();
  return (await find())!;
}

it("resumes a SQLite approval after closing and admits exactly one report across reopens", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-m0-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const reopen = () => openNodeSqliteStorage(join(dir, "main.sqlite"));
  const route: Route = (text, last) => {
    if (text === "delegate") return dispatch("record after restart");
    if (text === "record after restart") return call("outbox_send", { message: "survived" });
    if (last.role === "toolResult" && last.toolName === "outbox_send") return finish(text);
    return say("acknowledged");
  };
  const first = await open(route, await reopen());
  await input(first, "delegate");
  const { id: requestId, expiresAt } = await parked(first);
  await first.main.waitForIdle(context);
  expect(first.demo.outbox).toEqual([]);
  await first.harness.close(context);

  const second = await open(route, await reopen(), [], 60_000);
  second.harness.resume();
  expect(await parked(second)).toMatchObject({ id: requestId, expiresAt });
  await answerUserPermission(second.main, { requestId, decision: "once" });
  await expect.poll(async () => (await ledger(second)).length).toBe(1);
  await second.main.waitForIdle(context);
  expect(second.demo.outbox).toEqual(["survived"]);
  await second.harness.close(context);

  const third = await open(route, await reopen());
  third.harness.resume();
  await third.main.waitForIdle(context);
  expect((await incoming(third)).filter(text => text.includes("finished: Recorded in outbox"))).toHaveLength(1);
  expect(await ledger(third)).toHaveLength(1);
});

it("expires an unanswered approval and wakes main only with the task report", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const tool = "outbox_send";
    const notifications: string[] = [];
    const app = await open((text, last) => {
      if (text === "delegate") return dispatch("work");
      if (text === "work") return call(tool, { message: "hello" });
      if (last.role === "toolResult" && last.toolName === tool) return finish(text);
      if (text.startsWith("Notify the user:")) notifications.push(text);
      return say("OK");
    });
    await input(app, "delegate");
    const request = await parked(app);
    expect(request).toMatchObject({ audience: "user", expiresAt: now + 86_400_000 });
    clock.mockReturnValue(request.expiresAt);
    expect((await answerUserPermission(app.main, { requestId: request.id, decision: "once" })).isError).toBe(true);
    app.harness.resume();
    await expect.poll(async () => (await ledger(app)).map(e => e.summary)).toEqual([expect.stringContaining("Approval expired without a decision")]);
    await app.main.waitForIdle(context);
    expect(notifications).toEqual([]);
    expect((await incoming(app)).filter(text => text.includes(`task ${request.taskId} finished:`))).toHaveLength(1);
    expect(app.demo.outbox).toEqual([]);
    expect((await app.harness.snapshot(Requests, app.main.id, context))?.pending).toEqual({});
    expect((await app.harness.snapshot(Audit, app.main.id, context))?.entries.filter(e => e.tool === tool).map(e => e.decision))
      .toEqual(["park", "deny"]);
  } finally { clock.mockRestore(); }
});

it("recovers a parked call after SIGKILL with no graceful close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-crash-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, "main.sqlite");
  const worker = fork(new URL("./fixtures/crash-worker.ts", import.meta.url), [database], { execArgv: [], env: { ...process.env, HOME: dir } });
  const exited = once(worker, "exit");
  cleanup.push(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
  });
  const [requestId] = await Promise.race([
    once(worker, "message"),
    exited.then(([code, signal]) => { throw new Error(`Worker exited before parking: ${code ?? signal}`); }),
  ]);
  worker.kill("SIGKILL");
  expect(await exited).toEqual([null, "SIGKILL"]);

  const app = await open((text, last) =>
    last.role === "toolResult" && last.toolName === "outbox_send" ? finish(text) : say("OK"),
    await openNodeSqliteStorage(database));
  app.harness.resume();
  expect((await parked(app)).id).toBe(requestId);
  await answerUserPermission(app.main, { requestId, decision: "once" });
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  await app.main.waitForIdle(context);
  expect(app.demo.outbox).toEqual(["recovered"]);
  expect((await incoming(app)).filter(text => text.includes("finished: Recorded in outbox"))).toHaveLength(1);
});

it("renews the calendar lease on use and expires it at thirty idle turns", async () => {
  let eventId = "";
  const offers = new Map<string, string[]>();
  const app = await open((text, last, _, offered) => {
    if (last.role === "user") offers.set(text, offered);
    if (text === "calendar please") return call("enable_tool", { capability: "calendar" });
    if (text === "create") return call("calendar_create", { title: "meeting" });
    if (text === "update") return call("calendar_update", { id: eventId, title: "review" });
    if (text === "outbox please") return call("enable_tool", { capability: "outbox" });
    if (last.role === "toolResult" && last.toolName === "calendar_create") eventId = text;
    return say("OK");
  });
  await userInput(app, "calendar please");
  await userInput(app, "create");
  for (let i = 1; i <= 29; i++) await input(app, `before update ${i}`);
  await userInput(app, "update");
  expect(app.demo.calendar.get(eventId)).toBe("review");
  for (let i = 1; i <= 30; i++) await input(app, `after update ${i}`);
  await userInput(app, "outbox please");
  await input(app, "final");
  const withCalendar = [...controls, "calendar_create", "calendar_list", "calendar_update"].sort();
  expect(offers.get("calendar please")).toEqual(controls);
  expect(offers.get("update")).toEqual(withCalendar);
  expect(offers.get("after update 30")).toEqual(withCalendar);
  expect(offers.get("outbox please")).toEqual(controls);
  expect(offers.get("final")).toEqual([...controls, "outbox_send"].sort());
});

it("parks local writes and accepts only a host decision for an external send", async () => {
  let requestId = "";
  let mainResult = "";
  let status = "";
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("schedule and notify", "auto");
    if (text === "schedule and notify") return call("calendar_create", { title: "meeting" });
    if (last.role === "toolResult" && last.toolName === "calendar_create") return call("outbox_send", { message: "invitation" });
    if (text.startsWith("check task-")) return call("task_status", { taskId: text.slice(6) });
    if (last.role === "toolResult" && last.toolName === "task_status") status = text;
    if (text === "approve as main") return call("answer_permission_request", { requestId, allow: true });
    if (last.role === "toolResult" && last.toolName === "answer_permission_request") mainResult = text;
    if (last.role === "toolResult" && last.toolName === "outbox_send") return finish(text);
    return say("OK");
  });
  await input(app, "delegate");
  const create = await parked(app);
  expect(create.tool).toBe("calendar_create");
  await answerUserPermission(app.main, { requestId: create.id, decision: "once" });
  const request = await parked(app);
  requestId = request.id;
  expect(request.audience).toBe("user");
  expect([...app.demo.calendar.values()]).toEqual(["meeting"]);
  await input(app, `check ${request.taskId}`);
  expect(JSON.parse(status)).toMatchObject({ taskId: request.taskId, status: "running", pending: [{ id: request.id, audience: "user" }] });
  expect(JSON.parse(status).pending[0].remainingMs).toBeGreaterThan(0);
  expect(JSON.parse(status).pending[0].remainingMs).toBeLessThanOrEqual(86_400_000);
  await input(app, "approve as main");
  expect(mainResult).toContain("not available");
  expect(app.demo.outbox).toEqual([]);
  expect((await answerUserPermission(app.main, { requestId, decision: "once" })).isError).toBe(false);
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  expect(app.demo.outbox).toEqual(["invitation"]);
  const audit = (await app.harness.snapshot(Audit, app.main.id, context))!.entries;
  expect(audit.map(({ action, effect, decision }) => [action, effect, decision])).toEqual([
    ["create", "write", "park"], ["create", "write", "allow"], ["send", "write", "park"],
    ["send", "write", "allow"], ["finish", "write", "allow"],
  ]);
});

it.each([true, false])("bounds reminders and only records finish (cooperative=%s)", async cooperative => {
  let reminders = 0;
  const app = await open((text) => {
    if (text === "delegate") return dispatch("do the work");
    if (text === "do the work") return say("I am done.");
    if (text.startsWith("Complete the task by calling finish")) {
      reminders++;
      return cooperative ? finish("verified summary") : say("I am still done.");
    }
    return say("OK");
  });
  await input(app, "delegate");
  await expect.poll(async () => (await incoming(app)).filter(t => /task task-\d+ (finished|failed):/.test(t)).length).toBe(1);
  expect(reminders).toBe(cooperative ? 1 : 3);
  expect((await ledger(app)).map(e => e.summary)).toEqual(cooperative ? ["verified summary"] : []);
  expect(Object.values((await app.harness.snapshot(Tasks, app.main.id, context))!.byId)[0]?.status)
    .toBe(cooperative ? "completed" : "failed");
});

it.each(["fork", "fresh"])("gives a %s task the correct conversation history", async mode => {
  const fact = "The project codename is Juniper.";
  const app = await open((text, _, messages) => {
    if (text === "delegate") return dispatch("recall the codename", "restricted", mode);
    if (text === "recall the codename") {
      return finish(messages.some(msg => msg.role === "user" && contentText(msg.content) === fact) ? "Juniper" : "unknown");
    }
    return say("OK");
  });
  await input(app, fact);
  await input(app, "delegate");
  await expect.poll(async () => (await ledger(app)).map(e => e.summary)).toEqual([mode === "fork" ? "Juniper" : "unknown"]);
});

it("clears outstanding requests when the host stops a parked task", async () => {
  const app = await open(text => {
    if (text === "delegate") return dispatch("send", "auto");
    if (text === "send") return call("outbox_send", { message: "old invitation" });
    return say("OK");
  });
  await input(app, "delegate");
  const request = await parked(app);
  await app.main.abort(context, { background: true });
  expect((await app.harness.snapshot(Tasks, app.main.id, context))?.byId[request.taskId]?.status).toBe("failed");
  expect((await app.harness.snapshot(Requests, app.main.id, context))?.pending).toEqual({});
  expect(await ledger(app)).toEqual([]);
  expect(app.demo.outbox).toEqual([]);
});

it("requires references in finish before reporting success", async () => {
  let rejected = false;
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("report with refs");
    if (text === "report with refs") return call("finish", { summary: "premature" });
    if (last.role === "toolResult" && last.toolName === "finish") {
      rejected = last.isError;
      return finish("validated");
    }
    return say("OK");
  });
  await input(app, "delegate");
  await expect.poll(async () => (await ledger(app)).map(e => e.summary)).toEqual(["validated"]);
  expect(rejected).toBe(true);
  expect((await incoming(app)).filter(line => line.includes(" finished: "))).toHaveLength(1);
});

it("parks the installed mail connector's auto send before SMTP and resumes it on user approval", async () => {
  const mail = fakeMail();
  const plugin = createMailPlugin(mailConfig, mail.clients);
  let leaseResult = "";
  const app = await open((text, last, _, offered) => {
    if (text === "try lease") return call("enable_tool", { capability: "mail", action: "read" });
    if (last.role === "toolResult" && last.toolName === "enable_tool") leaseResult = text;
    if (text === "delegate") {
      expect(offered).not.toContain("mail_send");
      return dispatch("send mail", "auto");
    }
    if (text === "send mail") {
      expect(offered).toContain("mail_send");
      return call("mail_send", outgoing);
    }
    if (last.role === "toolResult" && last.toolName === "mail_send") return finish(text);
    return say("OK");
  }, new MemoryStorage(), [plugin]);
  await input(app, "try lease");
  expect(leaseResult).toContain("not leasable");
  await input(app, "delegate");
  const request = await parked(app);
  expect(request).toMatchObject({ audience: "user", capability: "mail", tool: "mail_send" });
  expect(mail.clients.smtp).not.toHaveBeenCalled();
  await answerUserPermission(app.main, { requestId: request.id, decision: "once" });
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  expect([...mail.sent.keys()]).toEqual([(await ledger(app))[0]!.summary]);
  expect(mail.clients.smtp).toHaveBeenCalledTimes(1);
  expect((await app.harness.snapshot(Audit, app.main.id, context))?.entries.filter(e => e.tool === "mail_send")
    .map(e => [e.effect, e.decision])).toEqual([["write", "park"], ["write", "allow"]]);
});

it.each(["restricted", "full"] as const)("opens directly and requires approval for clicking and filling in %s mode", async permission => {
  const ego = fakeEgo();
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("browse", permission);
    if (text === "browse") return call("browser_open", { url: "https://example.test/" });
    if (last.role === "toolResult") {
      if (last.toolName === "browser_open") return call("browser_click", { target: "@21" });
      if (last.toolName === "browser_click") return call("browser_fill", { target: "@22", text: "hello" });
      if (last.toolName === "browser_fill") return finish("browsed");
    }
    return say("OK");
  }, new MemoryStorage(), [createBrowserPlugin({ runner: ego.runner })]);
  await input(app, "delegate");
  const request = await parked(app);
  expect(request.tool).toBe("browser_click");
  await answerUserPermission(app.main, { requestId: request.id, decision: "once" });
  const fill = await parked(app);
  expect(fill).toMatchObject({ audience: "user", tool: "browser_fill" });
  expect(ego.page.goto).toHaveBeenCalledOnce();
  expect(ego.page.click).toHaveBeenCalledOnce();
  expect(ego.page.fill).not.toHaveBeenCalled();
  await answerUserPermission(app.main, { requestId: fill.id, decision: "once" });
  await expect.poll(() => ego.finish.mock.calls.length).toBe(1);
  expect(ego.page.fill).toHaveBeenCalledWith("@22", "hello");
  expect(ego.spaces.size).toBe(0);
  expect((await ledger(app))[0]?.summary).toBe("browsed");
});

it.each(["evaluate", "fetch"] as const)("requires approval before browser_run can call page.%s on a full-permission task", async action => {
  const ego = fakeEgo();
  const script = action === "evaluate" ? 'return await page.evaluate("1 + 1");' : 'return await page.fetch("/api");';
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("browse", "full");
    if (text === "browse") return call("browser_snapshot", {});
    if (last.role === "toolResult" && last.toolName === "browser_snapshot") {
      return call("browser_run", { script });
    }
    if (last.role === "toolResult" && last.toolName === "browser_run") return finish("denied");
    return say("OK");
  }, new MemoryStorage(), [createBrowserPlugin({ runner: ego.runner })]);
  await input(app, "delegate");
  const request = await parked(app);
  expect(request).toMatchObject({ tool: "browser_run", audience: "user" });
  await answerUserPermission(app.main, { requestId: request.id, decision: "deny" });
  await expect.poll(() => ego.finish.mock.calls.length).toBe(1);
  expect(ego.page[action]).not.toHaveBeenCalled();
});

it("aborts a parked task even when plugin cleanup fails", async () => {
  const plugin: AlterPlugin = {
    capability: { id: "fixture", mainLeasable: false, actions: [{ name: "read", effect: "read" }] },
    tools: [defineTool({ name: "fixture_read", description: "Read", parameters: obj({}), execute: async () => reply("ok") })],
    onTaskEnd: async () => { throw new Error("browser gone"); },
  };
  const app = await open(text => {
    if (text === "delegate") return dispatch("send", "auto");
    if (text === "send") return call("outbox_send", { message: "hello" });
    return say("OK");
  }, new MemoryStorage(), [plugin]);
  await input(app, "delegate");
  const request = await parked(app);
  const owner = await app.main.commit(async tx => {
    const task = (await tx.doc(Tasks, app.main.id)).byId[request.taskId]!;
    return (await tx.conversation(task.conversationId))!.owner!.taskId;
  }, context);
  await app.harness.abortTask(owner, context);
  const ended = await app.harness.waitForTask(owner, context);
  expect(ended?.state).toMatchObject({ status: "terminal", outcome: { status: "aborted" } });
  expect((await app.harness.snapshot(Tasks, app.main.id, context))?.byId[request.taskId]?.status).toBe("failed");
});

it("closes the browser space when a parked task is aborted", async () => {
  const ego = fakeEgo();
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("browse", "restricted");
    if (text === "browse") return call("browser_snapshot", {});
    if (last.role === "toolResult" && last.toolName === "browser_snapshot") return call("browser_press", { key: "Enter" });
    return say("OK");
  }, new MemoryStorage(), [createBrowserPlugin({ runner: ego.runner })]);
  await input(app, "delegate");
  const request = await parked(app);
  const owner = await app.main.commit(async tx => {
    const task = (await tx.doc(Tasks, app.main.id)).byId[request.taskId]!;
    return (await tx.conversation(task.conversationId))!.owner!.taskId;
  }, context);
  expect(request.tool).toBe("browser_press");
  expect(ego.spaces.size).toBe(1);
  await app.harness.abortTask(owner, context);
  await app.harness.waitForTask(owner, context);
  expect(ego.spaces.size).toBe(0);
  expect(ego.page.keyboard.press).not.toHaveBeenCalled();
});

it("caps plugin events on main and lets an event source flush before harness close", async () => {
  let stopped = 0;
  const app = await open(() => say("OK"), new MemoryStorage(), [{
    capability: { id: "fixture", mainLeasable: false, actions: [] }, tools: [],
    async start(host) {
      const emit = (i: number) => host.emit({ source: "fixture", kind: "received", summary: "external content",
        ref: String(i), at: i, untrusted: true });
      for (let i = 0; i <= 500; i++) await emit(i);
      return async () => { await emit(501); stopped++; };
    },
  }]);
  const doc = await app.harness.snapshot(Events, app.main.id, context);
  expect(doc?.entries).toHaveLength(500);
  expect(doc?.entries[0]?.ref).toBe("1");
  expect(doc?.entries.at(-1)).toMatchObject({ ref: "500", untrusted: true });
  expect(await incoming(app)).toEqual([]);
  await Promise.all([app.close(), app.close()]);
  expect(stopped).toBe(1);
});

it("replays an interrupted mail_send from SQLite and finds the server copy before SMTP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-mail-crash-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, "main.sqlite");
  const worker = fork(new URL("./fixtures/mail-crash-worker.ts", import.meta.url), [database], { execArgv: [], env: { ...process.env, HOME: dir } });
  const exited = once(worker, "exit");
  cleanup.push(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
  });
  const [encoded] = await Promise.race([
    once(worker, "message"),
    exited.then(() => { throw new Error("Worker exited before fake SMTP accepted the message"); }),
  ]);
  worker.kill("SIGKILL");
  expect(await exited).toEqual([null, "SIGKILL"]);

  const raw = Buffer.from(encoded, "base64");
  const id = messageId(raw);
  const mail = fakeMail();
  mail.sent.set(id, raw);
  const sent = mail.boxes.get("custom/sent")!;
  for (const [uid, messageId] of [[1, id], [2, id], [3, `other-${id}`]] as const) {
    sent.set(uid, { uid, seq: uid, envelope: { messageId } });
  }
  const connect = mail.clients.imap.getMockImplementation()!;
  mail.clients.imap.mockImplementation(() => {
    const session = connect();
    session.capabilities.set("UIDPLUS", true);
    return session;
  });
  const app = await open((text, last) => last.role === "toolResult" && last.toolName === "mail_send" ? finish(text) : say("OK"),
    await openNodeSqliteStorage(database), [createMailPlugin(mailConfig, mail.clients)]);
  const [task] = Object.values((await app.harness.snapshot(Tasks, app.main.id, context))!.byId);
  const receipts = (await app.harness.snapshot(Sends, task!.conversationId, context))!.receipts;
  expect(Object.values(receipts)).toMatchObject([{ messageId: id, phase: "filed" }]);
  expect([...sent.keys()]).toEqual([1, 3]);
  app.harness.resume();
  await expect.poll(async () => (await ledger(app)).map(entry => entry.summary)).toEqual([id]);
  expect(mail.sessions.find(session => session.selected === "custom/sent")?.search)
    .toHaveBeenCalledWith({ header: { "Message-ID": id } }, { uid: true, strict: true });
  expect(mail.clients.smtp).not.toHaveBeenCalled();
  expect(mail.sessions.every(session => !session.append.mock.calls.length)).toBe(true);
});

it("leases a declared plugin only in the harness where it is installed", async () => {
  const capability = { id: "clock", mainLeasable: true, actions: [{ name: "read", effect: "read" as const }] };
  const plugin = { capability, tools: [defineTool({
    name: "clock_read", description: "Test clock", parameters: obj({}), execute: async () => reply("noon"),
  })] };
  const results: string[] = [];
  const route: Route = (text, last, _, offered) => {
    if (text === "clock please") return call("enable_tool", { capability: "clock" });
    if (text === "time" && offered.includes("clock_read")) return call("clock_read", {});
    if (text === "read clock") return call("clock_read", {});
    if (last.role === "toolResult") results.push(text);
    return say("OK");
  };
  const installed = await open(route, new MemoryStorage(), [plugin]);
  const plain = await open(route);
  await input(installed, "clock please");
  await input(installed, "time");
  await input(plain, "clock please");
  await input(plain, "read clock");
  expect(results).toEqual(["Enabled clock", "noon", "Capability is not leasable. 可租用：calendar, notes, outbox",
    expect.stringContaining("not available")]);
});

it("unescapes newlines only when a summary has none", () => {
  expect(unescapeNewlines("a\\n\\nb")).toBe("a\n\nb");
  expect(unescapeNewlines("a\nuse \\n in code")).toBe("a\nuse \\n in code");
  expect(unescapeNewlines("plain")).toBe("plain");
});

function externalPlugin() {
  const actions = [{ name: "send", effect: "write" }, { name: "delete", effect: "irreversible" },
    { name: "run", effect: "irreversible" }] as const;
  const execute = vi.fn(async () => reply("executed"));
  const plugin: AlterPlugin = {
    capability: { id: "remote", mainLeasable: true, actions: [{ name: "read", effect: "read" }, ...actions] },
    tools: [
      defineTool({ name: "remote_read", description: "Read external text", parameters: obj({}),
        execute: async () => ({ ...reply("external text"), details: { untrusted: true } }) }),
      ...actions.map(({ name }) => defineTool({ name: `remote_${name}`, description: name, parameters: obj({}), execute })),
    ],
  };
  return { plugin, execute };
}

it("suggests a different approach on repeated identical main tool failures within one wake", async () => {
  const first = { node: "unknown", harness: "codex" };
  const attempts: [string, Parameters<typeof fauxToolCall>[1]][] = [
    ["node_sessions", first], ["node_sessions", { ...first, harness: "dsh" }], ["node_status", {}],
    ["node_sessions", { harness: "codex", node: "unknown" }], ["node_sessions", first],
  ];
  const receipts: { text: string; failed: boolean }[] = [];
  const app = await open((text, last) => {
    if (last.role === "user") return text === "retry" ? call("node_sessions", first) : call(...attempts[0]!);
    if (last.role !== "toolResult") return say("done");
    receipts.push({ text, failed: !!last.isError });
    const next = attempts[receipts.length];
    return next ? call(...next) : say("done");
  });

  await input(app, "check repeatedly");
  await input(app, "retry");
  const error = { text: "Unknown node: unknown", failed: true };
  const guided = { text: error.text + "\n相同工具和参数已多次失败，请根据错误改用其他方法。", failed: true };
  expect(receipts).toEqual([error, error, { text: "[]", failed: false }, guided, guided, error]);
});

it.each([false, true])("condenses a nine-call node_sessions loop for the compaction summary (stored notice: %s)", storedNotice => {
  const args = { harness: "claude-code", node: "iPA2691" };
  const receipt = "iPA2691 没有 claude-code（这台没有编程代理）。它有插件：哈工大（hit_chats、hit_messages、hit_search、hit_files、hit_download），用 enable_tool 启用";
  const history: Message[] = [{ role: "user", content: "查看群文件", timestamp: 1 }];
  for (let i = 0; i < 9; i++) {
    const tool = { ...fauxToolCall("node_sessions", i % 2 ? { node: args.node, harness: args.harness } : args), id: `node-call-${i}` };
    const content = [{ type: "text" as const, text: receipt }];
    if (i) content.push({ type: "text", text: "相同工具和参数已多次失败，请根据错误改用其他方法。" });
    history.push(say(tool, { stopReason: "toolUse" }), { role: "toolResult", toolName: tool.name,
      toolCallId: tool.id, content, isError: true, timestamp: 2 + i });
  }
  if (storedNotice) history.push(say("Agent 连续 9 次调用了同一个工具 node_sessions，这一轮没有发出"));
  history.push({ role: "user", content: "继续查看群文件", timestamp: 12 });
  const original = JSON.stringify(history);
  const summaryInput = collapseMainToolRuns(history);

  const calls = summaryInput.flatMap(msg => msg.role === "assistant" ? msg.content.filter(part => part.type === "toolCall") : []);
  const results = summaryInput.filter(msg => msg.role === "toolResult");
  expect(calls).toMatchObject([{ id: "node-call-0", name: "node_sessions", arguments: args }]);
  expect(results).toMatchObject([{ toolCallId: "node-call-0", isError: true }]);
  expect(contentText(results[0]!.content)).toContain(receipt);
  const text = summaryInput.map(msg => contentText(msg.content)).join("\n");
  expect(text).toContain("又重复了 8 次");
  expect(text).toContain(storedNotice ? "已被循环保护停止" : "上一轮在此结束");
  expect(text).toContain("请根据工具结果改用其他方法");
  expect(text).toContain("只有相关条件变化后才重试");
  expect(JSON.stringify(history)).toBe(original);
});

it("preserves distinct tool evidence for the compaction summary", () => {
  const args = { harness: "claude-code", node: "iPA2691" };
  const result = (tool: ReturnType<typeof fauxToolCall>, text: string): Message =>
    ({ role: "toolResult", toolName: tool.name, toolCallId: tool.id, content: [{ type: "text", text }], isError: false, timestamp: 1 });
  const one = fauxToolCall("node_sessions", args), two = fauxToolCall("node_sessions", args);
  const changed = fauxToolCall("node_sessions", { ...args, harness: "codex" });
  const status = fauxToolCall("node_status", {});
  const messages: Message[] = [
    say(one), result(one, "queued"), say(two), result(two, "ready"),
    say(changed), result(changed, "ready"), say([one, status]), result(one, "ready"), result(status, "online"),
    { role: "user", content: "继续", timestamp: 2 },
  ];
  expect(collapseMainToolRuns(messages)).toEqual(messages);
});

it("rejects invalid arguments for controls, memory and dynamically installed tools before execution or approval", async () => {
  const cases = [
    ["dispatch_task", { brief: "new task" }, /missing required arguments "context" and "permission"/],
    ["dispatch_task", { brief: "new task", context: "fresh" }, /missing required argument "permission"/],
    ["dispatch_task", { brief: "new task", context: null, permission: "restricted" }, /"context".*null/],
    ["dispatch_task", { brief: "new task", cwd: "/tmp/project" }, /missing required arguments "context" and "permission"/],
    ["dispatch_task", { brief: "continue task", continue_from: "old", cwd: "/tmp/project" }, /omit "cwd"/],
    ["schedule_set", { id: "example" }, /at least one updatable field.*"trigger".*"status"/],
    ["schedule_set", { id: "example", changes: {} }, /unknown argument "changes".*"trigger".*"status"/],
    ["schedule_set", { id: "example", status: "deleted", brief: "ignored" }, /omit "trigger", "brief" and "thinking".*"deleted"/],
    ["schedule_create", { brief: "test", type: "reminder", trigger: { kind: "every", minutes: 5 }, continue_from: "task-1" }, /"continue_from".*"type".*"task"/],
    ["memory_read", {}, /exactly one of "id" or "ids"/],
    ["memory_read", { id: "x", ids: ["x"] }, /exactly one of "id" or "ids"/],
    ["memory_read", { ids: [] }, /"ids".*at least 1/],
    ["memory_write", { body: "test" }, /missing required arguments "title" and "type".*"add"/],
    ["memory_write", { op: "modify", body: "test" }, /missing required argument "id".*"modify"/],
    ["memory_write", { op: "modify", id: "x" }, /at least one.*"body".*"modify"/],
    ["memory_write", { op: "supersede", title: "A title" }, /missing required arguments "id" and "type" and "body".*"supersede"/],
    ["memory_delete", {}, /missing required argument "id"/],
    ["remote_write", { q: "foo", pageToken: "2" }, /unknown argument "pageToken".*allowed properties: "q", "page_token"/],
    ["remote_write", { q: null }, /"q": expected string, got null/],
  ] as const;
  const execute = vi.fn(async () => reply("executed"));
  const describe = vi.fn(() => undefined);
  const app = await open((text, last) => {
    if (last.role !== "user") return say("done");
    if (text === "lease remote") return call("enable_tool", { capability: "remote" });
    const index = /^invalid (\d+)$/.exec(text);
    if (!index) return say("done");
    const [name, args] = cases[Number(index[1])]!;
    if (/^(schedule|memory)_/.test(name)) return call("brain_bash", commandArgs(name, args));
    return call(name, structuredClone(args) as Parameters<typeof fauxToolCall>[1]);
  }, await commandStorage(), [], 2_000);
  await app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, app.main.id)).capabilities.push("brain"); }, context);
  // Simulate an adapter or external plugin publishing a raw JSON Schema at runtime.
  await app.replacePlugin("remote", {
    capability: { id: "remote", actions: [{ name: "write", effect: "write" }] }, describe,
    tools: [{ name: "remote_write", description: "Write remotely", execute,
      parameters: { type: "object", required: ["q"], properties: { q: { type: "string" }, page_token: { type: "string" } } } }],
  });
  await input(app, "lease remote");
  for (const index of cases.keys()) await input(app, "invalid " + index);
  const page = await app.main.entries({ order: "ascending" }, 200, undefined, context);
  const errors = page.items.filter(ToolResultEntry.is).filter(entry => entry.data.diagnostics.some(diagnostic => diagnostic.code === "invalid_arguments") || entry.model?.[0]?.role === "toolResult" && entry.model[0].toolName === "brain_bash");
  expect(errors).toHaveLength(cases.length);
  for (const [index, entry] of errors.entries()) {
    const [name, , feedback] = cases[index]!;
    const raw = contentText(entry.model![0]!.content);
    const text = /^(schedule|memory)_/.test(name) ? JSON.parse(raw).stdout : raw;
    if (/^(schedule|memory)_/.test(name)) expect(text).toContain("状态：用法错误");
    else expect(text).toContain('Invalid arguments for tool "' + name + '"');
    expect(text).toMatch(feedback);
    expect(text).not.toMatch(/\brequires?\b[^\n]*permission/i);
  }
  expect(execute).not.toHaveBeenCalled();
  expect(describe).not.toHaveBeenCalled();
  expect((await app.harness.snapshot(Requests, app.main.id, context))?.pending).toEqual({});
  expect((await app.harness.snapshot(Tasks, app.main.id, context))?.byId).toEqual({});
});

it("dispatches to explicit pi, reuses recent pi history, and falls back to pi on a node with no other available agent", async () => {
  const app = await open((text, last) => {
    if (last.role !== "user") return say("done");
    if (text === "explicit") return call("dispatch_task", { brief: text, runner: { node: "mixed", harness: "pi" } });
    if (text === "no harness") return call("dispatch_task", { brief: text, runner: { node: "mixed" } });
    if (text === "pi only") return call("dispatch_task", { brief: text, runner: { node: "pi-only" } });
    return say("done");
  });
  const attach = async (name: string, harnesses: Harness[]) => {
    const node = (await app.nodes.create(name))!;
    const frames: HubMessage[] = [];
    const peer = { open: () => true, send: (frame: HubMessage) => { frames.push(frame); }, close() {} };
    await app.nodes.hello(node.id, peer, { type: "hello", protocol: protocolVersion, nodeId: node.id, nodeVersion: "24",
      name, harnesses, platform: "darwin", roots: ["/work"], tasks: [] });
    return { id: node.id, peer, frames };
  };
  const pi = { id: "pi", state: "ready", available: true, sessions: true } as const;
  const mixed = await attach("mixed", [pi, { id: "codex", state: "ready", available: true }]);
  const only = await attach("pi-only", [pi, { id: "codex", state: "missing", available: false }]);
  const blocked = await attach("pi-blocked", [
    { id: "pi", available: false, state: "needs_setup", reason: "没有可用模型" },
    { id: "claude-code", state: "missing", available: false }, { id: "codex", state: "ready", available: true },
  ]);
  const select = (node: string) => app.main.commit(tx => app.nodes.selectRunner(tx, { node }), context);
  expect(await select(mixed.id)).toMatchObject({ runner: { harness: "pi" } });
  expect(await select(blocked.id)).toMatchObject({ runner: { harness: "codex", picked: "auto" } });
  await input(app, "explicit");
  await input(app, "no harness");
  await input(app, "pi only");

  const explicit = mixed.frames.filter(frame => frame.type === "task.start");
  expect(explicit).toMatchObject([
    { brief: "explicit", harness: "pi", permission: "restricted" },
    { brief: "no harness", harness: "pi", permission: "restricted" },
  ]);
  expect(only.frames.filter(frame => frame.type === "task.start")).toMatchObject([{ brief: "pi only", harness: "pi", permission: "restricted" }]);
  const page = await app.main.entries({ order: "ascending" }, 200, undefined, context);
  expect(page.items.flatMap(entry => entry.model ?? []).some(msg => msg.role === "toolResult" && !msg.isError &&
    contentText(msg.content).includes("mixed / pi，按指定电脑选择"))).toBe(true);
  const summary = "额度已用完。\\n请联系管理员。";
  const taskId = explicit[0]!.taskId;
  await app.nodes.receive(mixed.id, mixed.peer, { type: "task.end", taskId, status: "failed", at: 1, seq: 1,
    report: { summary, refs: [] }, reportSource: "failure" });
  expect(await ledger(app)).toContainEqual(expect.objectContaining({ taskId, summary }));
});

it("ranks only explicit harness history and records an inherited harness as explicit", async () => {
  let resumeId: string;
  const app = await open((text, last) => {
    if (last.role !== "user") return say("done");
    if (text.startsWith("legacy ")) return call("dispatch_task", { brief: text, runner: { harness: "claude-code" } });
    if (text.startsWith("dsh ")) return call("dispatch_task", { brief: text, runner: { harness: "dsh" } });
    if (text === "codex") return call("dispatch_task", { brief: text, runner: { harness: "codex" } });
    if (text.startsWith("auto ")) return call("dispatch_task", { brief: text, runner: {} });
    if (text === "resume") return call("dispatch_task", { brief: text, continue_from: resumeId });
    return say("done");
  });
  const node = (await app.nodes.create("test computer"))!;
  const frames: HubMessage[] = [];
  const peer = { open: () => true, send: (frame: HubMessage) => { frames.push(frame); }, close() {} };
  await app.nodes.hello(node.id, peer, { type: "hello", protocol: protocolVersion, nodeId: node.id, nodeVersion: "24",
    name: "test computer", platform: "darwin", roots: ["/work"], tasks: [], harnesses: [
      { id: "claude-code", state: "ready", available: true }, { id: "codex", state: "ready", available: true },
      { id: "pi", state: "ready", available: true }, { id: "dsh", state: "ready", available: true },
    ] });
  const runs = async () => Object.values((await app.harness.snapshot(Tasks, app.main.id, context))!.byId);
  for (const n of [1, 2, 3]) await input(app, "legacy " + n);
  expect((await runs()).map(task => task.runner)).toMatchObject(
    Array.from({ length: 3 }, () => ({ harness: "claude-code", picked: "explicit" })));
  await app.main.commit(async tx => {
    for (const task of Object.values((await tx.doc(Tasks, app.main.id)).byId)) delete task.runner!.picked;
  }, context);

  for (const n of [1, 2, 3]) await input(app, "auto " + n);
  expect((await runs()).filter(task => task.brief.startsWith("auto ")).map(task => task.runner)).toMatchObject(
    Array.from({ length: 3 }, () => ({ harness: "pi", picked: "auto" })));
  await input(app, "dsh 1");
  await input(app, "dsh 2");
  await input(app, "codex");
  await input(app, "auto preferred");
  expect((await runs()).find(task => task.brief === "auto preferred")?.runner).toMatchObject({ harness: "dsh", picked: "auto" });

  const start = frames.find(frame => frame.type === "task.start" && frame.brief === "auto preferred");
  expect(start).toMatchObject({ type: "task.start", harness: "dsh" });
  if (start?.type !== "task.start") throw new Error("Expected node task to start");
  resumeId = start.taskId;
  await app.nodes.receive(node.id, peer, { type: "task.end", taskId: resumeId, at: app.now(), seq: 1,
    status: "completed", report: { summary: "done", refs: [] }, reportSource: "finish", nativeSessionId: "native-session" });
  await app.main.waitForIdle(context);
  await input(app, "resume");
  expect((await runs()).find(task => task.continuedFrom === resumeId)?.runner).toMatchObject({ harness: "dsh", picked: "explicit" });
  expect(frames).toContainEqual(expect.objectContaining({ type: "task.start", harness: "dsh", resume: "native-session" }));
});

it.each(["send", "delete", "run"])("requires user approval for a restricted task's remote_%s", async action => {
  const { plugin, execute } = externalPlugin();
  const tool = "remote_" + action;
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("read then act", "restricted");
    if (text === "read then act") return call("remote_read", {});
    if (last.role === "toolResult") {
      if (last.toolName === "remote_read") return call(tool, {});
      if (last.toolName === tool) return finish(text);
    }
    return say("OK");
  }, new MemoryStorage(), [plugin]);
  const surface = await observeSurface(app, () => {});
  cleanup.push(async () => surface.detach());
  await input(app, "delegate");
  const request = await parked(app);
  expect(request).toMatchObject({ audience: "user", tool });
  expect(surface.snapshot().pending).toMatchObject([{ id: request.id }]);
  expect(surface.snapshot().tasks[0]?.pending).toEqual(surface.snapshot().pending);
  expect(execute).not.toHaveBeenCalled();
  expect((await app.harness.snapshot(Audit, app.main.id, context))?.entries).toContainEqual(
    expect.objectContaining({ tool, decision: "park" }));
  await answerUserPermission(app.main, { requestId: request.id, decision: "once" });
  await expect.poll(async () => (await ledger(app)).map(e => e.summary)).toEqual(["executed"]);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("gates individual leased writes with the model off and withdraws a stopped turn", async () => {
  const { plugin, execute } = externalPlugin();
  let now = Date.now();
  const app = await open(text => {
    if (text === "lease") return call("enable_tool", { capability: "remote", action: "send" });
    if (text === "send") return call("remote_send", {});
    return say("OK");
  }, new MemoryStorage(), [plugin], undefined, { now: () => now });
  await userInput(app, "lease");
  await userInput(app, "send");
  app.settings.set("off");
  expect(execute).toHaveBeenCalledTimes(1);
  await app.main.submit({ type: "input", content: "send" }, context);
  const req = await parked(app);
  expect(req).toMatchObject({ taskId: "main", audience: "user", tool: "remote_send" });
  expect(execute).toHaveBeenCalledTimes(1);
  await answerUserPermission(app.main, { requestId: req.id, decision: "once" });
  await app.main.waitForIdle(context);
  expect(execute).toHaveBeenCalledTimes(2);
  now += 600_000;
  await app.main.submit({ type: "input", content: "send" }, context);
  await parked(app);
  await stopMainTurn(app);
  expect((await app.harness.snapshot(Requests, app.main.id, context))?.pending).toEqual({});
  expect(execute).toHaveBeenCalledTimes(2);
});

it("leases read and write actions directly and gates the concrete write", async () => {
  const { plugin, execute } = externalPlugin();
  plugin.capability.mainLeasable = false; // Pre-#95 manifest.
  const dir = await mkdtemp(join(tmpdir(), "alter-lease-stats-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const app = await open((text, last) => {
    if (last.role !== "user") return say("OK");
    if (text.startsWith("rent ")) return call("enable_tool", { capability: "remote", action: text.slice(5) });
    if (text === "read" || text === "send") return call("remote_" + text, {});
    if (text === "delegate") return dispatch("child");
    if (text === "child") return finish("done");
    return say("OK");
  }, new MemoryStorage(), [plugin]);
  app.settings.set("on");
  const query = async () => (await stats("all", "UTC", { app, dir })).leases;
  expect(await query()).toEqual({ count: 0, dispatchAfterLeaseRate: null, byTool: {}, items: [] });
  await input(app, "rent read");
  await input(app, "read");
  await input(app, "rent read");
  async function decide(input: string, tool: string, decision: "once" | "deny") {
    await app.main.submit({ type: "input", content: input }, context);
    const request = await parked(app);
    expect(request).toMatchObject({ taskId: "main", tool, reason: "Main session tool call" });
    expect((await answerUserPermission(app.main, { requestId: request.id, decision })).isError).toBe(false);
    await app.main.waitForIdle(context);
  }
  await input(app, "rent send");
  await decide("send", "remote_send", "deny");
  expect(execute).not.toHaveBeenCalled();
  await decide("send", "remote_send", "once");
  expect(execute).toHaveBeenCalledTimes(1);
  await input(app, "delegate");
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  await expect.poll(async () => (await stats("all", "UTC", { app, dir })).approvals.askedUser).toBe(2);
  const result = await query();
  expect(result.items.find(item => item.tools.includes("remote_send"))?.useWakeIds).toHaveLength(1);
  expect(result).toMatchObject({ count: 3, dispatchAfterLeaseRate: 2 / 3,
    byTool: { remote_read: 2, remote_send: 1 } });
  expect(result.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ reason: "", approved: false, calls: 1, succeeded: 1, dispatched: false }),
    expect.objectContaining({ reason: "", approved: false, calls: 0, dispatched: true }),
    expect.objectContaining({ tools: ["remote_send"], approved: false, calls: 1, succeeded: 1, failed: 0, dispatched: true }),
  ]));
});

it("rejects leases for a command and keeps native tools out of the main session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-calendar-lease-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const plugin = createCalendarPlugin({ dataDir: dir, timeZone: "Asia/Shanghai" });
  let result = "";
  let leased: string[] = [];
  const app = await open((text, last, _, offered) => {
    if (text === "schedule") return call("enable_tool", { capability: "calendar" });
    if (last.role === "toolResult" && last.toolName === "enable_tool") {
      leased = offered.filter(name => name.startsWith("calendar_"));
      result = text;
    }
    return say("OK");
  }, await commandStorage(), [plugin]);
  await submitMessage(app.main, "schedule");
  await app.main.waitForIdle(context);
  expect(app.demo.tools.map(t => t.name)).toEqual(["notes_read", "outbox_send"]);
  expect(app.capabilities.manifests.filter(cap => cap.id === "calendar")).toEqual([plugin.capability]);
  expect(leased).toEqual([]);
  const agent = await app.main.agent(context);
  expect(agent.tools.map(t => t.name).sort()).toEqual(["brain_bash", ...controls].sort());
  expect(result).toContain("not leasable");
  expect(app.demo.calendar.size).toBe(0);
});

it("stamps each model input at submission or dispatch and preserves the original surface text", async () => {
  let at = Date.parse("2026-11-22T03:50Z");
  const raw = "[当前时间 用户原文]\n请派单";
  const seen: string[] = [];
  const release = gate();
  const app = await open(async (_, last) => {
    if (last.role === "user") {
      const content = contentText(last.content);
      seen.push(content);
      if (content.endsWith(raw)) {
        at += 60_000;
        return dispatch("查日历");
      }
      if (content.endsWith("查日历")) {
        await release.promise;
        return finish("已查");
      }
    }
    return say("OK");
  }, new MemoryStorage(), [], undefined, { timeZone: "Asia/Shanghai", now: () => at });
  const surface = await observeSurface(app, () => {});
  cleanup.push(async () => surface.detach());
  cleanup.push(async () => release.resolve());
  const id = await submitMessage(app.main, raw);
  // A report produced after the dispatching turn has finished wakes main on its own.
  await app.main.waitForIdle(context);
  release.resolve();
  await expect.poll(async () => (await ledger(app)).filter(row => row.taskId !== "main").length).toBe(1);
  await app.main.waitForIdle(context);
  await submitMessage(app.main, "下一条");
  await app.main.waitForIdle(context);
  expect(seen).toContain("[用户消息 · 网页 · 2026-11-22 周日 11:50 Asia/Shanghai]\n" + raw);
  expect(seen).toContain("[当前时间 2026-11-22 周日 11:51 Asia/Shanghai]\n查日历");
  expect(seen.some(content => content.startsWith("[系统消息 · 任务报告 · 2026-11-22 周日 11:51 Asia/Shanghai]\n"))).toBe(true);
  expect(seen).toContain("[用户消息 · 网页 · 2026-11-22 周日 11:51 Asia/Shanghai]\n下一条");
  expect(surface.snapshot().timeline.find(item => item.id === id)?.text).toBe(raw);
  const [task] = Object.values((await app.harness.snapshot(Tasks, app.main.id, context))!.byId);
  const history = await observeSurface(app, () => {});
  cleanup.push(async () => history.detach());
  expect(history.snapshot().timeline.find(item => item.id === id)?.text).toBe(raw);
  const child = await app.harness.conversation(task!.conversationId, context);
  expect(await readTranscript(child!)).toContainEqual({ kind: "user", text: "查日历", at: expect.any(Number) });
});

it("pins the index in the system prefix, keeps wake deltas in place and rebuilds after compaction", async () => {
  const requests: Message[][] = [];
  const app = await open((_, __, messages) => { requests.push(messages); return say("OK"); });
  const systems = () => JSON.stringify(requests.at(-1)!.filter(m => m.role === "system"));
  const users = () => requests.at(-1)!.filter(m => m.role === "user").map(m => contentText(m.content));
  app.memory.store.apply([{ op: "add", entry: { type: "user", title: "老画像", body: "老画像。正文细节" } }]);
  await input(app, "第一轮");
  const baseline = systems();
  expect(baseline).toContain("老画像");
  expect(baseline).not.toContain("正文细节");
  const id = app.memory.store.apply([{ op: "add", entry: { type: "reference", title: "常用资料", body: "常用资料" } }])[0]!.ids[0]!;
  await input(app, "第二轮");
  expect(systems()).toBe(baseline);
  expect(users().at(-1)).toMatch(/记忆更新：新增 .*常用资料.*\n第二轮/);
  app.memory.update(id, { title: "新资料", body: "新资料" });
  await input(app, "第三轮");
  expect(systems()).toBe(baseline);
  expect(users().at(-2)).toMatch(/新增 .*常用资料/);
  expect(users().at(-1)).toMatch(/修改 .*新资料/);
  app.memory.delete(id);
  await input(app, "第四轮");
  expect(users().at(-1)).toContain("删除 #");
  await app.main.configure({ compaction: { keepRecentTokens: 1 } }, context);
  await app.main.compact(undefined, context);
  await expect.poll(async () => (await app.main.context(context)).head?.kind).toBe("pi.compaction");
  app.memory.store.apply([{ op: "add", entry: { type: "reference", title: "压缩后索引", body: "压缩后索引" } }]);
  await input(app, "下一代");
  expect(systems()).toContain("压缩后索引");
  expect(systems()).not.toContain("常用资料");
  expect(users().at(-1)).toBe("下一代");
});

it("records a reply preference and a dated goal from one message and delivers both to the following wake", async () => {
  const requests: Message[][] = [];
  const message = "记住：回复时先说结论，我正在准备 2026-12-20 的考研。";
  const app = await open((text, last, messages) => {
    requests.push(messages);
    if (last.role === "user" && text.endsWith(message)) return say([
      fauxToolCall("brain_bash", commandArgs("memory_write", { op: "add", type: "preference", title: "回复顺序", body: "回复时先说结论。" })),
      fauxToolCall("brain_bash", commandArgs("memory_write", { op: "add", type: "goal", title: "考研", body: "正在准备 12 月 20 日的研究生入学考试。", dueAt: "2026-12-20" })),
    ], { stopReason: "toolUse" });
    return say("OK");
  }, await commandStorage(), [], undefined, { now: () => 0, timeZone: "Asia/Taipei" });
  await app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, app.main.id)).capabilities.push("brain"); }, context);
  await submitMessage(app.main, message, "web", "user-message-id");
  await app.main.waitForIdle(context);
  const { entries, index } = app.memory.store.view();
  expect(entries).toMatchObject([
    { type: "goal", title: "考研", source: "user-message-id", dueAt: Date.parse("2026-12-20T16:00Z") },
    { type: "preference", title: "回复顺序", source: "user-message-id" },
  ]);
  expect(index).toContain("[偏好] 回复顺序 — 回复时先说结论。");
  expect(requests.at(-1)!.some(m => m.role === "user" && contentText(m.content).includes("记忆更新"))).toBe(false);
  await submitMessage(app.main, "下个回合");
  await app.main.waitForIdle(context);
  const wake = contentText(requests.at(-1)!.findLast(m => m.role === "user")!.content);
  expect(wake).toContain("新增 [偏好] 回复顺序");
  expect(wake).toContain("新增 [目标] 考研");
});

it("validates model-written titles and reserves pending status for automatic goal expiry", async () => {
  const errors: boolean[] = [];
  const app = await open((text, last) => {
    if (last.role === "user") return call("brain_bash", commandArgs("memory_write", { op: "add", type: "goal", body: "正在备考。",
      title: text === "long" ? "考".repeat(21) : "考研", status: text === "expired" ? "pending" : "done" }));
    if (last.role === "toolResult") errors.push(last.isError);
    return say("OK");
  }, await commandStorage());
  await app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, app.main.id)).capabilities.push("brain"); }, context);
  await userInput(app, "long");
  await userInput(app, "expired");
  await userInput(app, "completed");
  expect(errors).toEqual([true, true, false]);
  expect(app.memory.store.view().entries).toMatchObject([{ title: "考研", status: "done" }]);
});

it("lets a main search and write memory without asking, even after reading external content", async () => {
  let id = "";
  const app = await open((text, last) => {
    if (last.role !== "user") return say("OK");
    if (text === "lease") return call("enable_tool", { capability: "remote", action: "read" });
    if (text === "read") return call("remote_read", {});
    if (text === "search") return call("brain_bash", commandArgs("memory_search", { query: "考试" }));
    if (text.endsWith("write")) return call("brain_bash", commandArgs("memory_write", { op: "add", type: "goal", title: "考试", body: "考试" }));
    if (text.endsWith("update")) return call("brain_bash", commandArgs("memory_write", { op: "modify", id, body: "参加考试" }));
    return call("brain_bash", commandArgs("memory_delete", { id }));
  }, await commandStorage(), [externalPlugin().plugin], undefined, {}, false);
  await app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, app.main.id)).capabilities.push("brain"); }, context);
  await input(app, "lease");
  await input(app, "read");
  await input(app, "search");
  await input(app, "write");
  id = app.memory.list()[0]!.id;
  await input(app, "update");
  expect(app.memory.list()).toMatchObject([{ id, body: "参加考试" }]);
  await input(app, "delete");
  expect(app.memory.list()).toEqual([]);
  expect((await app.harness.snapshot(Requests, app.main.id, context))?.pending ?? {}).toEqual({});
});

it("offers schedules without leases and lets the main session manage them without asking", async () => {
  let id = "";
  const at = Date.parse("2026-11-22T03:00Z");
  const app = await open((text, last) => {
    if (last.role !== "user") return say("OK");
    if (text === "lease") return call("enable_tool", { capability: "remote", action: "read" });
    if (text === "read") return call("remote_read", {});
    if (text === "list") return call("brain_bash", commandArgs("schedule_list", {}));
    if (text === "create") return call("brain_bash", commandArgs("schedule_create", { type: "reminder", brief: "回电话", trigger: { kind: "daily", time: "11:30" } }));
    return call("brain_bash", commandArgs("schedule_set", { id, status: "deleted" }));
  }, await commandStorage(), [externalPlugin().plugin], undefined, { now: () => at }, false);
  await app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, app.main.id)).capabilities.push("brain"); }, context);
  await input(app, "lease");
  await input(app, "read");
  await userInput(app, "list");
  app.settings.set("off");
  const reminders = async () => app.schedules.list();
  await input(app, "create");
  expect((await reminders()).map(item => item.type)).toEqual(["reminder"]);
  id = (await reminders())[0]!.id;
  await input(app, "set");
  expect(await reminders()).toEqual([]);
});

it("continues an ended conversation with its history", async () => {
  let original = "";
  let sawHistory = false;
  let conflict = "";
  let historicalStatus = "";
  const { plugin } = externalPlugin();
  const app = await open((text, last, messages) => {
    if (text === "start") return dispatch("collect evidence");
    if (text === "collect evidence") return call("remote_read", {});
    if (last.role === "toolResult" && last.toolName === "remote_read") return finish("collected");
    if (text === "mix") return call("dispatch_task", { brief: "next", context: "fresh", continue_from: original });
    if (last.role === "toolResult" && last.toolName === "dispatch_task" && last.isError) conflict = text;
    if (text === "original status") return call("task_status", { taskId: original });
    if (last.role === "toolResult" && last.toolName === "task_status") historicalStatus = text;
    if (text === "resume") return call("dispatch_task", { brief: "use evidence", continue_from: original, thinking: "low" });
    if (text === "use evidence") {
      sawHistory = messages.some(m => m.role === "toolResult" && contentText(m.content) === "external text");
      return call("remote_send", {});
    }
    if (last.role === "toolResult" && last.toolName === "remote_send") return finish("used evidence");
    return say("ok");
  }, new MemoryStorage(), [plugin]);
  await input(app, "start");
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  original = (await ledger(app))[0]!.taskId;
  await input(app, "mix");
  expect(conflict).toContain("omit");
  await input(app, "resume");
  const req = await parked(app);
  expect(req).toMatchObject({ tool: "remote_send" });
  expect(sawHistory).toBe(true);
  const tasks = (await app.harness.snapshot(Tasks, app.main.id, context))!.byId;
  expect(tasks[original]).toMatchObject({ status: "completed", thinking: "high" });
  expect(req.taskId).not.toBe(original);
  expect(tasks[req.taskId]).toMatchObject({ conversationId: tasks[original]!.conversationId, continuedFrom: original,
    permission: "restricted", thinking: "low" });
  const child = (await app.harness.conversation(tasks[original]!.conversationId, context))!;
  expect((await child.agent(context)).thinkingLevel).toBe("low");
  await input(app, "original status");
  expect(JSON.parse(historicalStatus)).toMatchObject({ taskId: original, status: "completed",
    latestTool: { name: "finish", arguments: JSON.stringify({ summary: "collected", refs: [] }) }, pending: [] });
  await answerUserPermission(app.main, { requestId: req.id, decision: "deny" });
  await expect.poll(async () => (await ledger(app)).map(e => e.summary)).toEqual(["collected", "used evidence"]);
});

it("summarizes a parked task, rejects live continuation, and delivers steering after approval across reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-task-message-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const reopen = () => openNodeSqliteStorage(join(dir, "main.sqlite"));
  const results = new Map<string, string>();
  const long = "x".repeat(500);
  let id = "";
  const route: Route = (text, last, history) => {
    if (text === "start") return call("dispatch_task", { brief: "send", context: "fresh", permission: "auto", thinking: "medium" });
    if (text === "send") return say([{ type: "text", text: long }, fauxToolCall("outbox_send", { message: long })], { stopReason: "toolUse" });
    if (text === "list" || text === "detail") return call("task_status", text === "list" ? {} : { taskId: id });
    if (text === "continue") return call("dispatch_task", { continue_from: id, brief: "more" });
    if (text === "message") return call("task_message", { taskId: id, message: "revised brief" });
    if (text === "revised brief") return finish(history.some(m => m.role === "toolResult" && m.toolName === "outbox_send") ? "revised after approval" : "misordered");
    if (last.role === "toolResult") results.set(last.toolName, text);
    return say("ok");
  };
  const app = await open(route, await reopen());
  await input(app, "start");
  const req = await parked(app);
  id = req.taskId;
  await input(app, "list");
  expect(JSON.parse(results.get("task_status")!)).toEqual([{ taskId: id, brief: "send", status: "running", thinking: "medium", cwd: expect.any(String) }]);
  await input(app, "detail");
  const detail = JSON.parse(results.get("task_status")!);
  expect(detail).toMatchObject({ status: "running", latestMessage: { source: id }, latestTool: { name: "outbox_send" }, pending: [{ id: req.id }] });
  expect(detail.latestMessage.text).toHaveLength(300);
  expect(detail.latestTool.arguments).toHaveLength(200);
  expect(detail.pending[0].arguments).toHaveLength(200);
  expect(results.get("task_status")).not.toContain(long);
  await input(app, "continue");
  expect(results.get("dispatch_task")).toContain("task_message");
  await input(app, "message");
  expect(results.get("task_message")).toBe("Message queued");
  expect((await app.harness.snapshot(Tasks, app.main.id, context))!.byId[id]!.messages).toEqual([{ at: expect.any(Number), text: "revised brief" }]);
  await app.close();
  const next = await open(route, await reopen());
  next.harness.resume();
  expect(await parked(next)).toMatchObject({ id: req.id });
  const record = (await next.harness.snapshot(Tasks, next.main.id, context))!.byId[id]!;
  expect((await (await next.harness.conversation(record.conversationId, context))!.agent(context)).thinkingLevel).toBe("medium");
  await answerUserPermission(next.main, { requestId: req.id, decision: "once" });
  await expect.poll(async () => (await ledger(next)).map(e => e.summary)).toEqual(["revised after approval"]);
  await input(next, "message");
  expect(results.get("task_message")).toContain("continue_from");
});

it("cancels a continued task during approval, removes the card, and stays cancelled after reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-task-cancel-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const reopen = () => openNodeSqliteStorage(join(dir, "main.sqlite"));
  let id = "";
  const route: Route = (text, last) => {
    if (text === "start") return dispatch("seed", "auto");
    if (text === "seed") return finish("seeded");
    if (text === "continue") return call("dispatch_task", { brief: "deliver", continue_from: id });
    if (text === "resume stopped") return call("dispatch_task", { brief: "wrap up", continue_from: id });
    if (text === "wrap up") return finish("resumed safely");
    if (text === "deliver") return call("outbox_send", { message: "never sent" });
    if (text === "message") return call("task_message", { taskId: id, message: "pending update" });
    if (text === "stop") return call("task_stop", { taskId: id });
    if (last.role === "toolResult" && last.toolName === "outbox_send") return finish("sent");
    return say("ok");
  };
  const app = await open(route, await reopen());
  await input(app, "start");
  await expect.poll(async () => (await ledger(app)).length).toBe(1);
  id = (await ledger(app))[0]!.taskId;
  await input(app, "continue");
  const req = await parked(app);
  id = req.taskId;
  const surface = await observeSurface(app, () => {});
  expect(surface.snapshot().pending).toHaveLength(1);
  await input(app, "message");
  await input(app, "stop");
  expect(surface.snapshot().pending).toEqual([]);
  surface.detach();
  expect((await answerUserPermission(app.main, { requestId: req.id, decision: "once" })).isError).toBe(true);
  expect(app.demo.outbox).toEqual([]);
  await app.close();
  const next = await open(route, await reopen());
  next.harness.resume();
  await input(next, "stop");
  const task = (await next.harness.snapshot(Tasks, next.main.id, context))!.byId[id]!;
  expect(task.status).toBe("cancelled");
  expect((await next.harness.snapshot(LiveDoc, task.conversationId, context))?.run).toBeUndefined();
  expect((await ledger(next)).map(e => e.summary)).toEqual(["seeded", "cancelled"]);
  expect((await next.harness.snapshot(Requests, next.main.id, context))!.pending).toEqual({});
  await input(next, "resume stopped");
  await expect.poll(async () => (await ledger(next)).at(-1)?.summary).toBe("resumed safely");
  const resumed = (await next.harness.snapshot(Tasks, next.main.id, context))!.byId[(await ledger(next)).at(-1)!.taskId]!;
  expect(resumed).toMatchObject({ continuedFrom: id, conversationId: task.conversationId });
  expect(next.demo.outbox).toEqual([]);
});

it("interrupts an outstanding model request before acknowledging task_stop", async () => {
  let id = "";
  let waiting = false;
  let aborted = false;
  let receipt = "";
  const app = await open((text, last, _history, _tools, signal) => {
    if (text === "start") return dispatch("wait");
    if (text === "wait") {
      waiting = true;
      return new Promise(resolve => signal!.addEventListener("abort", () => {
        aborted = true;
        resolve(finish("too late"));
      }, { once: true }));
    }
    if (text === "stop") return call("task_stop", { taskId: id });
    if (last.role === "toolResult" && last.toolName === "task_stop") receipt = text;
    return say("ok");
  });
  await input(app, "start");
  await expect.poll(() => waiting).toBe(true);
  id = Object.keys((await app.harness.snapshot(Tasks, app.main.id, context))!.byId)[0]!;
  await input(app, "stop");
  expect(aborted).toBe(true);
  expect(receipt).toContain("continue_from");
  expect((await ledger(app)).map(e => e.summary)).toEqual(["cancelled"]);
});

it.each(["finish", "answer"])("handles steering while the model is about to %s", async boundary => {
  let id = "";
  let release: (() => void) | undefined;
  const app = await open(async text => {
    if (text === "start") return dispatch("initial brief");
    if (text === "initial brief") {
      await new Promise<void>(resolve => { release = resolve; });
      return boundary === "finish" ? finish("obsolete") : say("initial answer");
    }
    if (text === "update") return call("task_message", { taskId: id, message: "updated brief" });
    if (text === "updated brief") return finish("updated result");
    return say("ok");
  });
  await input(app, "start");
  await expect.poll(() => !!release).toBe(true);
  id = Object.keys((await app.harness.snapshot(Tasks, app.main.id, context))!.byId)[0]!;
  try { await input(app, "update"); } finally { release!(); }
  await expect.poll(async () => (await ledger(app)).map(e => e.summary)).toEqual(["updated result"]);
});

it.each(["exact limit", "over limit", "failed"])("keeps the review usable with plugin metadata (%s)", async scenario => {
  const args = { message: "team" };
  const tool = "fixture_send";
  const title = "令".repeat(1000 - JSON.stringify({ title: "" }).length);
  const executed = vi.fn(async () => reply("sent"));
  const describe = vi.fn<NonNullable<AlterPlugin["describe"]>>(async call => {
    call.arguments.message = "overwritten";
    if (scenario === "failed") throw new Error("private plugin error");
    return { title: scenario === "exact limit" ? title : title + "!" };
  });
  const plugin: AlterPlugin = {
    capability: { id: "fixture", mainLeasable: false, actions: [{ name: "send", effect: "write" }] },
    tools: [defineTool({ name: tool, description: "send", parameters: obj({ message: str() }), execute: executed })], describe,
  };
  const statement = [{ tool: "", target: "任务 brief", purpose: "send" }];
  const payloads: unknown[] = [];
  const app = await open((text, last) => {
    if (text === "delegate") return dispatch("send");
    if (text === "send") return call(tool, args);
    if (last.role === "toolResult" && last.toolName === tool) return finish("done");
    return say("ok");
  }, new MemoryStorage(), [plugin], undefined, {}, undefined, text => {
    payloads.push(JSON.parse(text));
    return say('{"inScope":false,"reason":"请核对"}');
  });
  await input(app, "delegate");
  const request = await parked(app);
  await expect.poll(() => payloads).toEqual([{ statement, call: { tool, arguments: args },
    ...(scenario === "exact limit" && { context: { title } }) }]);
  expect(describe).toHaveBeenCalledOnce();
  const tasks = await app.harness.snapshot(Tasks, app.main.id, context);
  expect(describe.mock.calls[0]?.[1].conversationId).toBe(tasks?.byId[request.taskId]?.conversationId);
  await answerUserPermission(app.main, { requestId: request.id, decision: "once" });
  await expect.poll(() => executed.mock.calls.length).toBe(1);
});

it("extracts memories only from the user's own compacted entries before summarizing outstanding commitments", async () => {
  const summary = "## 欠着的事\n周五给用户发结果。\n\n## 最近语境\n正在对比两份资料。";
  const calls: string[] = [];
  const app = await open((text, _, messages) => {
    const system = messages.filter(m => m.role === "system").map(m => contentText(m.content)).join("");
    if (system.includes("从用户本人原话提取")) {
      calls.push("memory");
      expect(JSON.parse(text).messages).toEqual([{ id: "mine", text: "我习惯用公制单位。", at: expect.any(Number) }]);
      return say(JSON.stringify([{ source: "mine", type: "preference", title: "计量单位", body: "使用公制单位。" }]));
    }
    if (system.includes("欠着的事")) {
      calls.push("summary");
      expect(app.memory.store.entries()).toMatchObject([{ source: "mine", title: "计量单位" }]);
      expect(text).toContain("周五给你发结果");
      return say(summary);
    }
    return say("周五给你发结果。");
  });
  await submitMessage(app.main, "我习惯用公制单位。", "web", "mine");
  await app.main.waitForIdle(context);
  await submitMessage(app.main, "这是第三方通知。", "system", "foreign");
  await app.main.waitForIdle(context);
  // The next normal generation should pick up a changed threshold on the live harness.
  app.settings.set(app.settings.approvalModel, undefined, 20);
  await input(app, "进度如何？");
  const head = (await app.main.context(context)).head;
  expect(head?.kind).toBe("pi.compaction");
  expect(JSON.stringify(head?.model)).toContain("欠着的事");
  expect(calls).toEqual(["memory", "summary"]);
});

it("keeps the old context on compaction failure and does not repeat committed memory writes", async () => {
  let extracts = 0;
  let summaries = 0;
  const app = await open((_, __, history) => {
    const prompt = history.filter(m => m.role === "system").map(m => contentText(m.content)).join("");
    if (prompt.includes("从用户本人原话提取")) {
      extracts++;
      return say(JSON.stringify([{ source: extracts === 1 ? "unknown" : "source", title: "回复格式", type: "preference", body: "用纯文本。" }]));
    }
    if (prompt.includes("欠着的事")) {
      summaries++;
      return summaries === 1 ? say("partial", { stopReason: "length" }) : say("## 欠着的事\n无\n\n## 最近语境\n回复格式");
    }
    return say("OK");
  });
  await submitMessage(app.main, "请用纯文本回复。", "web", "source");
  await app.main.waitForIdle(context);
  await input(app, "下一轮");
  await app.main.configure({ compaction: { keepRecentTokens: 1 } }, context);
  const head = async () => (await app.main.context(context)).head;
  await expect(compactMain(app)).rejects.toMatchObject({ status: 422 });
  expect(await head()).toBeUndefined();
  expect(app.memory.list()).toHaveLength(0);
  await expect(compactMain(app)).rejects.toMatchObject({ status: 422 });
  expect(await head()).toBeUndefined();
  expect(app.memory.list()).toHaveLength(1);
  expect(await compactMain(app)).toEqual({ before: expect.any(Number), after: expect.any(Number) });
  expect((await head())?.kind).toBe("pi.compaction");
  expect(app.memory.list()).toHaveLength(1);
  expect([extracts, summaries]).toEqual([2, 2]);
});

it("keeps the input clock local when two hosts use the same root ID", async () => {
  const first = await open(() => say("ok"), undefined, [], undefined, { now: () => Date.UTC(2026, 0, 1), timeZone: "UTC" });
  const second = await open(() => say("ok"), undefined, [], undefined, { now: () => Date.UTC(2026, 0, 2), timeZone: "Asia/Taipei" });
  expect(first.main.id).toBe(second.main.id);
  await userInput(first, "first");
  await userInput(second, "second");
  expect((await incoming(first))[0]).toMatch(/2026-01-01 .*00:00 UTC/);
  expect((await incoming(second))[0]).toMatch(/2026-01-02 .*08:00 Asia\/Taipei/);
});

it("routes files through a delivery registered after startup for user and external attachment wakes", async () => {
  const app = await open((_, last) => last.role === "user" ? call("send_file", { path: "result.txt" }) : say("ok"));
  app.registerUserChannel({ id: "team" });
  const deliver = vi.fn(async () => {});
  app.attachments.deliveries.set("team", deliver);
  vi.spyOn(app.attachments, "read").mockResolvedValue({ name: "result.txt", type: "text/plain", content: Buffer.from("ok") });
  await submitMessage(app.main, "send", "team");
  await app.main.waitForIdle(context);
  expect(deliver).toHaveBeenCalledTimes(1);
  await app.events.receivedAttachments!("team", "ref", [], 0, "summary");
  await app.main.waitForIdle(context);
  expect(deliver).toHaveBeenCalledTimes(2);
});
