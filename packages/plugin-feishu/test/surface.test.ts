import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { defaultHttpInstance } from "@larksuiteoapi/node-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  Events, Notifications, Requests, updateNotification, answerUserPermission, context, createGatewayModels, gatewayConfig, observeSurface,
  openAlter, openNodeSqliteStorage, readUsage, submitMessage,
} from "@alter/core";
import { delta, fakeGateway, say, toolCall } from "../../core/test/fixtures/gateway.ts";
import { createFeishuSurface, feishuConfigFromEnv, type FeishuHandlers, type FeishuMessage, type FeishuTransport } from "../src/index.ts";
import { dispatcher, sdkTransport } from "../src/transport.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); });

async function setup(route: Parameters<typeof fakeGateway>[0] = (_, res) => say(res, "收到"),
  { sendText, sendMarkdown, ...files }: Partial<Pick<FeishuTransport, "download" | "sendFile" | "sendText" | "sendMarkdown">> = {}) {
  const gateway = await fakeGateway(route);
  cleanup.push(gateway.close);
  const dir = await mkdtemp(join(tmpdir(), "alter-feishu-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const { models, mainModel, taskModel } = await createGatewayModels(gatewayConfig({ ALTER_LLM_BASE_URL: gateway.baseUrl,
    ALTER_LLM_API_KEY: "offline-key", ALTER_MAIN_MODEL: "offline/main", ALTER_TASK_MODEL: "offline/task", ALTER_DATA_DIR: dir }));
  const clock = { now: Date.parse("2026-12-01T02:00Z") };
  async function open() {
    const app = await openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), models, mainModel, taskModel, {}, { now: () => clock.now });
    const transport = {
      ...files,
      start: vi.fn(async (_handlers: FeishuHandlers) => {}),
      sendText: vi.fn(sendText ?? (async (_chatId: string, _text: string) => {})),
      sendMarkdown: vi.fn(sendMarkdown ?? (async (_chatId: string, _text: string) => {})),
      sendCard: vi.fn(async (_chatId: string, _card: object, uuid: string) => "om_" + uuid),
      updateCard: vi.fn(async (_id: string, _card: object) => {}),
      react: vi.fn(async (_id: string, _emoji: string) => {}),
      close: vi.fn(async () => {}),
    } satisfies FeishuTransport;
    const surface = createFeishuSurface({ dataDir: dir, transport, now: () => clock.now });
    const stop = await surface.start(app);
    const feed = await observeSurface(app, () => {});
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      feed.detach();
      await stop();
      await app.close();
    }
    cleanup.push(close);
    app.harness.resume();
    const handlers = transport.start.mock.calls[0]![0];
    function send(id: string, text: string, extra?: Partial<FeishuMessage>) {
      return handlers.message({ id, text, chatType: "p2p", chatId: "private", openId: "owner", type: "text", at: clock.now, ...extra });
    }
    async function pair() {
      const status = surface.pairing();
      if (status.paired) throw new Error("Already paired");
      await send("pair", status.code);
      expect(surface.pairing()).toEqual({ paired: true });
    }
    return { app, transport, send, pair, close, handlers, surface, feed };
  }
  return { ...await open(), reopen: open, gateway, dir, clock };
}

it("loads both credentials, validates the domain and leaves an unconfigured server optional", () => {
  expect(feishuConfigFromEnv({})).toBeUndefined();
  const env = { ALTER_FEISHU_APP_ID: "app", ALTER_FEISHU_APP_SECRET: "secret" };
  expect(feishuConfigFromEnv(env)?.domain).toBe("feishu");
  expect(feishuConfigFromEnv({ ...env, ALTER_FEISHU_DOMAIN: "lark" })?.domain).toBe("lark");
  expect(() => feishuConfigFromEnv({ ALTER_FEISHU_APP_SECRET: "secret" })).toThrow("APP_ID");
  expect(() => feishuConfigFromEnv({ ALTER_FEISHU_APP_ID: "app" })).toThrow("APP_SECRET");
  expect(() => feishuConfigFromEnv({ ...env, ALTER_FEISHU_DOMAIN: "other" })).toThrow("DOMAIN");
});

const fencedCode = '```ts\nconst x = 1;\n| example |\n| --- |\n| inside code |\n```';
const table = "列 A | 列 B\n:--- | ---:\n甲 | 乙";
const markdown = ["**结果**", "- 第一项", table, fencedCode].join("\n");
const spacedMarkdown = ["**结果**\n- 第一项", table, fencedCode].join("\n\n");

it.each([
  { name: "rich text", reply: markdown, types: ["post"] },
  { name: "oversize UTF-8", reply: "界".repeat(10_001), types: ["text"] },
  { name: "oversize after JSON escaping", reply: '"'.repeat(12_000), types: ["text"] },
  { name: "API error", reply: markdown, types: ["post", "text"] },
  { name: "transport failure", reply: markdown, types: ["post", "text"] },
])("delivers a claimed main reply with $name", async ({ name, reply, types }) => {
  vi.spyOn(defaultHttpInstance, "post").mockResolvedValue({ tenant_access_token: "mock-token", expire: 7200 });
  const request = vi.spyOn(defaultHttpInstance, "request").mockImplementation(async ({ data }) => {
    if (data && typeof data === "object" && "msg_type" in data && data.msg_type === "post") {
      if (name === "API error") return { code: 230025 };
      if (name === "transport failure") throw new Error("simulated transport failure");
    }
    return { code: 0, data: { message_id: "om_mock" } };
  });
  const sdk = sdkTransport({ domain: "feishu", appId: "mock-app", appSecret: "mock-secret" });
  const f = await setup((_, res) => say(res, reply), { sendText: sdk.sendText, sendMarkdown: sdk.sendMarkdown });
  await f.pair();
  await f.send("main", "回复 Markdown");
  await expect.poll(() => f.feed.snapshot().notifications[0]?.pushedAt).toBe(f.clock.now);
  const messages = [{ msg_type: "text", content: JSON.stringify({ text: "配对成功" }) },
    ...types.map(type => ({ msg_type: type, content: JSON.stringify(type === "post"
      ? { zh_cn: { content: [[{ tag: "md", text: spacedMarkdown }]] } }
      : { text: reply }) }))];
  expect(request.mock.calls.map(([options]) => options)).toEqual(messages.map(data => expect.objectContaining({
    url: "https://open.feishu.cn/open-apis/im/v1/messages",
    method: "POST",
    params: { receive_id_type: "chat_id" },
    data: { ...data, receive_id: "private" },
  })));
});

it("normalizes real SDK WS envelopes, strips only supplied mentions and returns the callback toast", async () => {
  const message = vi.fn(async () => {});
  const toast = { toast: { type: "error" as const, content: "只有主人可以审批" } };
  const action = vi.fn(async () => toast);
  const sdk = dispatcher({ message, action });
  const invoke = (type: string, event: object) =>
    sdk.invoke({ schema: "2.0", header: { event_type: type }, event }, { needCheck: false });
  await invoke("im.message.receive_v1", {
    sender: { sender_type: "user", sender_id: { open_id: "stranger" } },
    message: { chat_type: "group", message_id: "m1", chat_id: "g1", message_type: "text", create_time: "1234",
      mentions: [{ key: "@_user_1" }], content: JSON.stringify({ text: "@_user_1 hello @_user_10" }) },
  });
  expect(message).toHaveBeenCalledWith({ id: "m1", openId: "stranger", chatId: "g1", chatType: "group", type: "text",
    text: "hello @_user_10", at: 1234 });
  expect(await invoke("card.action.trigger", { operator: { open_id: "stranger" }, context: { open_message_id: "m2" },
    action: { value: { requestId: "req", decision: "deny" } } })).toEqual(toast);
  expect(action).toHaveBeenCalledWith({ openId: "stranger", messageId: "m2", requestId: "req", decision: "deny" });
});

it("locks five wrong attempts until rotation, rejects an expired code and persists the owner privately", async () => {
  const f = await setup();
  const initial = f.surface.pairing();
  if (initial.paired) throw new Error("Expected a code");
  expect(initial.code).toMatch(/^\d{6}$/);
  expect(initial.expiresAt - f.clock.now).toBe(600_000);
  for (let i = 0; i < 5; i++) await f.send("wrong" + i, "wrong");
  await f.send("locked", initial.code);
  expect(f.surface.pairing()).toEqual(initial);
  f.clock.now = initial.expiresAt;
  await f.send("expired", initial.code);
  expect(f.surface.pairing()).toMatchObject({ paired: false, expiresAt: f.clock.now + 600_000 });
  expect(f.transport.sendText).not.toHaveBeenCalled();
  await f.pair();
  await expect.poll(() => f.feed.snapshot().notifications.length, { timeout: 5_000 }).toBe(7);
  expect(f.gateway.requests.map(r => r.model)).toEqual(Array(7).fill("offline/task"));
  expect(f.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "配对成功");
  expect((await stat(join(f.dir, "feishu.json"))).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(join(f.dir, "feishu.json"), "utf8")).owner).toEqual({ openId: "owner", chatId: "private" });
});

it("keeps strangers and groups in external events and deduplicates concurrent and restarted deliveries", async () => {
  const f = await setup();
  await f.pair();
  await Promise.all([f.send("stranger", "指令", { openId: "other" }), f.send("stranger", "指令", { openId: "other" })]);
  await f.send("group", "群聊", { chatType: "group", chatId: "group" });
  await f.send("mention", "群聊 @", { openId: "other", chatType: "group" });
  await f.send("unverified", "指令", { openId: undefined });
  expect((await f.app.harness.snapshot(Events, f.app.main.id, context))?.entries).toEqual(
    ["stranger", "group", "mention", "unverified"].map(ref => expect.objectContaining({ ref, kind: "message", source: "feishu", untrusted: true })));
  expect(f.feed.snapshot().timeline).toEqual([]);
  await expect.poll(() => f.feed.snapshot().notifications.length).toBe(4);
  expect(f.gateway.requests.map(r => r.model)).toEqual(Array(4).fill("offline/task"));
  expect(f.transport.sendText).toHaveBeenCalledTimes(1);
  await f.send("image", "", { type: "image" });
  expect(f.transport.sendText).toHaveBeenLastCalledWith("private", "目前只支持文字、图片和文件。");
  await Promise.all([f.send("trusted", "你好"), f.send("trusted", "你好")]);
  await f.app.main.waitForIdle(context);
  expect(f.gateway.requests.map(r => r.model)).toEqual([...Array(4).fill("offline/task"), "offline/main"]);
  expect(f.transport.react.mock.calls).toEqual([["image", "Get"], ["trusted", "Get"]]);
  expect(f.feed.snapshot().timeline.filter(item => item.kind === "user")).toMatchObject([{ source: "feishu", text: "你好" }]);
  expect(f.transport.sendText.mock.calls.map(([, text]) => text)).toEqual(["配对成功", "目前只支持文字、图片和文件。"]);
  expect(f.transport.sendMarkdown).toHaveBeenCalledExactlyOnceWith("private", "收到");
  await f.close();
  const restarted = await f.reopen();
  expect(restarted.surface.pairing()).toEqual({ paired: true });
  await restarted.send("trusted", "你好");
  await restarted.send("pair", "旧配对消息");
  expect(f.gateway.requests.map(r => r.model)).toEqual([...Array(4).fill("offline/task"), "offline/main"]);
  expect(restarted.transport.sendText).not.toHaveBeenCalled();
  expect(restarted.transport.sendMarkdown).not.toHaveBeenCalled();
  expect(restarted.transport.react).not.toHaveBeenCalled();
});

it.each([true, false])("interrupts the first reply and delivers only the new reply to its channel (web first=%s)", async webFirst => {
  let first: ServerResponse | undefined;
  let secondInput = "";
  const f = await setup(({ messages }, res) => {
    const input = messages.at(-1)?.content ?? "";
    if (input.endsWith("\nfirst")) {
      first = res;
      delta(res, { content: "first draft" });
    } else {
      secondInput = input;
      say(res, "second answer");
    }
  });
  await f.pair();
  const web = (text: string) => submitMessage(f.app.main, text);
  if (webFirst) await web("first"); else await f.send("first", "first");
  await expect.poll(() => first?.headersSent).toBe(true);
  if (webFirst) await f.send("second", "second"); else await web("second");
  await expect.poll(() => first?.destroyed).toBe(true);
  expect(first?.writableFinished).toBe(false);
  await f.app.main.waitForIdle(context);
  expect(secondInput).toContain(webFirst ? "[用户消息 · 飞书" : "[用户消息 · 网页");
  expect(secondInput).toContain("上一回合被用户新消息打断");
  expect(secondInput).toMatch(/\nsecond$/);
  const { timeline, notifications } = f.feed.snapshot();
  expect(timeline.filter(item => item.kind === "message").map(item => item.text)).toEqual(["second answer"]);
  expect(notifications.filter(item => item.kind === "message")).toMatchObject([
    { body: "second answer", channel: webFirst ? "feishu" : "web" },
  ]);
  await f.close();
  expect(f.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "配对成功");
  expect(f.transport.sendMarkdown.mock.calls).toEqual(webFirst ? [["private", "second answer"]] : []);
});

function setupApproval() {
  return setup(({ model, messages }, res) => {
    if (model === "offline/task") {
      if (messages.at(-1)?.role === "tool") return toolCall(res, "finish", { summary: "done", refs: [] });
      return toolCall(res, "outbox_send", { message: "x".repeat(700) });
    }
    const cancel = /\ncancel (task-\d+)$/.exec(messages.at(-1)?.content ?? "");
    if (cancel) return toolCall(res, "task_stop", { taskId: cancel[1] });
    if (messages.at(-1)?.content?.endsWith("\ndelegate")) return toolCall(res, "dispatch_task",
      { brief: "send", context: "fresh", permission: "auto" });
    say(res, "ack");
  });
}

it.each(["once", "capability", "always", "deny", "web", "cancel"] as const)("restores the pending card and resolves it once via %s", async via => {
  const f = await setupApproval();
  await submitMessage(f.app.main, "delegate");
  await expect.poll(() => f.feed.snapshot().pending.length).toBe(1);
  expect(f.transport.sendCard).not.toHaveBeenCalled();
  await f.pair();
  await expect.poll(() => f.transport.sendCard.mock.calls.length).toBe(1);
  const req = f.feed.snapshot().pending[0]!;
  const [chatId, card, uuid] = f.transport.sendCard.mock.calls[0]!;
  expect(chatId).toBe("private");
  for (const field of [req.id, req.taskId, req.tool, "允许这一次", "本次允许outbox全部功能", "始终允许outbox全部功能", "拒绝", "…"]) expect(JSON.stringify(card)).toContain(field);
  expect(JSON.stringify(card)).not.toContain("x".repeat(501));
  await f.close();
  const g = await f.reopen();
  const click = { messageId: "om_" + uuid, requestId: req.id, decision: via === "web" || via === "cancel" ? "once" as const : via };
  expect((await g.handlers.action({ ...click, openId: "stranger" })).toast.type).toBe("error");
  expect((await g.handlers.action({ ...click, messageId: "another-card", openId: "owner" })).toast.type).toBe("info");
  expect((await g.app.harness.snapshot(Requests, g.app.main.id, context))?.pending).toHaveProperty(req.id);
  if (via === "web") await answerUserPermission(g.app.main, { requestId: req.id, decision: "once" });
  else if (via === "cancel") await submitMessage(g.app.main, `cancel ${req.taskId}`);
  else expect((await g.handlers.action({ ...click, openId: "owner" })).toast.type).toBe("success");
  await expect.poll(() => g.transport.updateCard.mock.calls.length).toBe(1);
  const [updated, contents] = g.transport.updateCard.mock.calls[0]!;
  expect(updated).toBe(click.messageId);
  expect(JSON.stringify(contents)).toContain(via === "web" || via === "cancel" ? "已在其他入口处理" : via === "deny" ? "已拒绝" : "已批准");
  expect(JSON.stringify(contents)).not.toContain("button");
  expect((await g.handlers.action({ ...click, openId: "owner" })).toast.type).toBe("info");
  await expect.poll(() => g.feed.snapshot().ledger.filter(row => row.taskId !== "main").length).toBe(1);
  expect(g.app.demo.outbox).toHaveLength(via === "deny" || via === "cancel" ? 0 : 1);
  expect(g.transport.sendCard).not.toHaveBeenCalled();
});

it("keeps the most recent 500 message receipts across restart", async () => {
  const f = await setup();
  await f.pair();
  for (let i = 0; i < 501; i++) await f.send(String(i), "", { type: "image" });
  expect(JSON.parse(await readFile(join(f.dir, "feishu.json"), "utf8")).recent)
    .toEqual(Array.from({ length: 500 }, (_, i) => String(i + 1)));
  await f.close();
  const g = await f.reopen();
  await g.send("1", "", { type: "image" });
  await g.send("500", "", { type: "image" });
  expect(g.transport.sendText).not.toHaveBeenCalled();
  await g.send("0", "", { type: "image" });
  expect(g.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "目前只支持文字、图片和文件。");
});

it("continues sending other cards after a failed send and recovers the winning decision after an update fails", async () => {
  const f = await setupApproval();
  await f.pair();
  let failedId: string | undefined;
  f.transport.sendCard.mockImplementation(async (_, _card, uuid) => {
    failedId ??= uuid;
    if (uuid === failedId) throw new Error("simulated send failure");
    return "om_" + uuid;
  });
  await submitMessage(f.app.main, "delegate");
  await expect.poll(() => failedId).toBeDefined();
  await submitMessage(f.app.main, "delegate");
  await expect.poll(() => f.feed.snapshot().pending.length).toBe(2);
  const requestId = f.feed.snapshot().pending[1]!.id;
  const sent = () => f.transport.sendCard.mock.calls.find(([, card]) => JSON.stringify(card).includes('"' + requestId + '"'));
  await expect.poll(sent).toBeDefined();
  const messageId = "om_" + sent()![2];
  f.transport.updateCard.mockRejectedValue(new Error("simulated update failure"));
  const result = await f.handlers.action({ openId: "owner", messageId, requestId, decision: "once" });
  expect(result.toast.type).toBe("success");
  await expect.poll(() => f.transport.updateCard.mock.calls.length).toBeGreaterThan(0);
  await f.close();
  const g = await f.reopen();
  await expect.poll(() => g.transport.updateCard.mock.calls.length).toBe(1);
  expect(g.transport.updateCard.mock.calls[0]![0]).toBe(messageId);
  expect(JSON.stringify(g.transport.updateCard.mock.calls[0]![1])).toContain("已批准");
  expect(g.transport.sendCard.mock.calls.map(([, , uuid]) => uuid)).toEqual([failedId]);
});

it("delivers only unread now notifications to the paired owner and remembers IDs across restarts", async () => {
  const f = await setup();
  const notification = { at: f.clock.now, kind: "reminder", title: "提醒", body: "会议", source: "schedule", status: "unread" } as const;
  await f.app.main.commit(async tx => {
    const { entries } = await tx.doc(Notifications, f.app.main.id);
    entries.push({ ...notification, id: "first", level: "now" }, { ...notification, id: "quiet", level: "digest" },
      { ...notification, id: "mute", level: "silent" }, { ...notification, id: "old", level: "now", status: "read" });
  }, context);
  expect(f.transport.sendText).not.toHaveBeenCalled();
  await f.pair();
  await expect.poll(() => f.transport.sendText.mock.calls).toEqual([["private", "配对成功"], ["private", "提醒\n会议"]]);
  await updateNotification(f.app.main, "first", { feedback: "useful" });
  await f.close();
  const next = await f.reopen();
  await next.app.main.commit(async tx => {
    (await tx.doc(Notifications, next.app.main.id)).entries.unshift({ ...notification, body: "下班", id: "second", level: "now" });
  }, context);
  await updateNotification(next.app.main, "second", { status: "read" });
  await next.close();
  expect(next.transport.sendText.mock.calls).toEqual([["private", "提醒\n下班"]]);
  expect(f.gateway.requests).toHaveLength(0);
});

it("pushes only the main session's final reply for an urgent external event", async () => {
  const f = await setup(({ model, messages }, res) => {
    if (model === "offline/task") return say(res, JSON.stringify({ level: "now", reason: "会议即将开始" }));
    if (messages.at(-1)?.role === "user") return say(res, "开会\n请看日程");
    return say(res, "处理完毕");
  });
  await f.pair();
  await f.send("meeting", "会议改到十点", { chatType: "group" });
  await expect.poll(() => f.transport.sendMarkdown.mock.calls).toEqual([["private", "开会\n请看日程"]]);
  expect(f.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "配对成功");
  await expect.poll(() => f.feed.snapshot().notifications).toMatchObject([
    { kind: "message", pushedAt: f.clock.now }, { kind: "event", ref: "meeting", level: "now" },
  ]);
  expect(f.feed.snapshot().notifications[1]?.pushedAt).toBeUndefined();
  await f.close();
  const next = await f.reopen();
  expect(next.transport.sendText).not.toHaveBeenCalled();
  expect(next.transport.sendMarkdown).not.toHaveBeenCalled();
});

it("sends one Feishu reply when the user's turn incorporates a fast task report", async () => {
  let status: ServerResponse | undefined;
  let worker: ServerResponse | undefined;
  const f = await setup(({ model, messages }, res) => {
    const last = messages.at(-1)!;
    if (model === "offline/task") { worker = res; return; }
    if (last.content.endsWith("\ndelegate")) return toolCall(res, "dispatch_task", { brief: "verify", context: "fresh", permission: "restricted" });
    if (last.role === "tool" && last.content.startsWith("task-")) { status = res; return; }
    if (last.content.includes("verified")) return say(res, "已核实");
    say(res, "内部记录");
  });
  await f.pair();
  await f.send("work", "delegate");
  await expect.poll(() => !!worker && !!status).toBe(true);
  toolCall(worker!, "finish", { summary: "verified", refs: [] });
  await expect.poll(() => f.feed.snapshot().ledger.length).toBe(1);
  toolCall(status!, "task_status", {});
  await f.app.main.waitForIdle(context);
  expect(f.feed.snapshot().timeline.filter(i => i.kind === "message").map(i => i.text)).toEqual(["已核实"]);
  expect(f.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "配对成功");
  expect(f.transport.sendMarkdown).toHaveBeenCalledExactlyOnceWith("private", "已核实");
});

it("delivers a standalone task result and quiet-hour replies, and keeps the initiating web turn local", async () => {
  let worker: ServerResponse | undefined;
  const f = await setup(({ model, messages }, res) => {
    const last = messages.at(-1)!;
    if (model === "offline/task") { worker = res; return; }
    if (last.content.endsWith("\ndelegate")) return toolCall(res, "dispatch_task", { brief: "audit", context: "fresh", permission: "restricted" });
    if (last.content.endsWith("\n进度")) return say(res, "进度\n更新");
    if (last.content.includes("finished:")) return say(res, "任务查完了");
    say(res, "收到");
  });
  await f.pair();
  await submitMessage(f.app.main, "delegate");
  await f.app.main.waitForIdle(context);
  await expect.poll(() => !!worker).toBe(true);
  await submitMessage(f.app.main, "进度");
  await f.app.main.waitForIdle(context);
  expect(f.feed.snapshot().notifications[0]).toMatchObject({ channel: "web", level: "now", body: "进度\n更新" });
  await f.send("latest", "last user is in Feishu");
  await f.app.main.waitForIdle(context);
  await f.app.scheduler.create({ kind: "reminder", text: "回投前提醒", at: new Date(f.clock.now).toISOString() });
  await expect.poll(() => f.feed.snapshot().notifications.find(n => n.body === "回投前提醒")?.pushedAt).toBe(f.clock.now);
  toolCall(worker!, "finish", { summary: "查完", refs: [] });
  await expect.poll(() => f.transport.sendMarkdown.mock.calls.at(-1)).toEqual(["private", "任务查完了"]);
  const reportInput = f.gateway.requests.find(r => r.messages.at(-1)?.content.includes("finished: 查完"))!.messages.at(-1)!.content;
  expect(reportInput).toContain("<untrusted>");
  expect(reportInput).toContain("schedule");
  expect(f.feed.snapshot().timeline.find(item => item.kind === "report")?.text).not.toContain("<untrusted>");
  expect(f.transport.sendText.mock.calls.map(([, text]) => text)).toEqual(["配对成功", "提醒\n回投前提醒"]);
  expect(f.transport.sendMarkdown.mock.calls.map(([, text]) => text)).toEqual(["收到", "任务查完了"]);
  f.clock.now = Date.parse("2026-12-01T15:00Z");
  await f.send("quiet", "进度");
  await f.app.main.waitForIdle(context);
  expect(f.feed.snapshot().notifications[0]).toMatchObject({ kind: "message", source: "alter", level: "now", title: "进度", body: "进度\n更新" });
  expect(f.transport.sendMarkdown.mock.calls.filter(([, text]) => text === "进度\n更新")).toHaveLength(1);
});

it.each(["before", "after", "normal"])("applies the originating turn’s silence to a standalone task report (%s)", async mode => {
  let worker: ServerResponse | undefined;
  let userInput = "", reportInput = "";
  const f = await setup(({ model, messages }, res) => {
    const last = messages.at(-1)!;
    const dispatch = () => toolCall(res, "dispatch_task", { brief: "记录", context: "fresh", permission: "restricted" });
    if (model === "offline/task") { worker = res; return; }
    if (last.content.endsWith("\n派单")) {
      userInput = last.content;
      return mode === "before" ? toolCall(res, "stay_silent", {}) : dispatch();
    }
    if (last.role === "tool" && last.content.startsWith("task-") && mode === "after") {
      return toolCall(res, "stay_silent", {});
    }
    if (last.role === "tool" && last.content === "本轮已静默" && mode === "before" && !reportInput) return dispatch();
    if (last.role === "user" && last.content.includes("finished:")) {
      reportInput = last.content;
      if (mode !== "normal") return toolCall(res, "stay_silent", { reason: "只需记录" });
      return say(res, "任务完成");
    }
    say(res, reportInput ? "已归档" : "已派遣");
  });
  await f.pair();
  await f.send("delegate", "派单");
  await f.app.main.waitForIdle(context);
  expect(userInput).not.toContain("stay_silent");
  expect(f.feed.snapshot().tasks[0]?.originSilent).toBe(mode === "normal" ? undefined : true);
  await expect.poll(() => !!worker).toBe(true);
  toolCall(worker!, "finish", { summary: "已记录", refs: [] });
  await expect.poll(() => reportInput).not.toBe("");
  await f.app.main.waitForIdle(context);
  const generic = "若这是静默任务或无需提醒用户，调用 stay_silent，本轮正文不会发给用户。";
  const special = "这是静默模式下派遣的任务。若无需提醒用户，调用 stay_silent，本轮正文不会发给用户。";
  expect(reportInput.endsWith(mode === "normal" ? generic : special)).toBe(true);
  expect(reportInput).not.toContain(mode === "normal" ? special : generic);
  if (mode !== "normal") {
    expect(f.feed.snapshot().timeline).toContainEqual(expect.objectContaining({
      kind: "assistant", text: "已归档", silent: true, reason: "只需记录",
    }));
    expect(f.feed.snapshot().notifications).toEqual([]);
  }
  await f.close();
  expect(f.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "配对成功");
  expect(f.transport.sendMarkdown.mock.calls.map(([, text]) => text)).toEqual(mode === "normal" ? ["已派遣", "任务完成"] : []);
});

it("updates an already queued report when its dispatching turn chooses silence", async () => {
  let worker: ServerResponse | undefined, decision: ServerResponse | undefined, reportInput = "";
  const f = await setup(({ model, messages }, res) => {
    const last = messages.at(-1)!;
    if (model === "offline/task") { worker = res; return; }
    if (last.content.endsWith("\n派单")) return toolCall(res, "dispatch_task", { brief: "核对", context: "fresh", permission: "restricted" });
    if (last.role === "tool" && last.content.startsWith("task-")) { decision = res; return; }
    if (last.content.includes("本轮补充报告")) reportInput = last.content;
    say(res, "核对完毕");
  });
  await f.pair();
  await f.send("late-silence", "派单");
  await expect.poll(() => !!worker && !!decision).toBe(true);
  toolCall(worker!, "finish", { summary: "已核对", refs: [] });
  await expect.poll(() => f.feed.snapshot().ledger.length).toBe(1);
  delta(decision!, { content: "准备记录" });
  toolCall(decision!, "stay_silent", { reason: "用户无需提醒" });
  await f.app.main.waitForIdle(context);
  expect(reportInput).toContain("这是静默模式下派遣的任务。");
  expect(reportInput).not.toContain("若这是静默任务");
  expect(f.feed.snapshot().timeline.filter(item => item.kind === "assistant")).toMatchObject([
    { text: "准备记录", silent: true, reason: "用户无需提醒" }, { text: "核对完毕", silent: true, reason: "用户无需提醒" },
  ]);
  expect(f.feed.snapshot().notifications).toEqual([]);
  expect(f.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "配对成功");
  expect(f.transport.sendMarkdown).not.toHaveBeenCalled();
});

it("forwards an actionable heartbeat reply after a Feishu turn and records its gateway usage once", async () => {
  const f = await setup(({ messages, model }, res) => model === "offline/task"
    ? toolCall(res, "finish", { summary: "会议需要准备", refs: [] })
    : say(res, messages.at(-1)?.content.includes("定时巡检") ? "有一场会议需要准备" : "收到"));
  await f.pair();
  await f.send("hello", "hello");
  await f.app.main.waitForIdle(context);
  f.app.memory.save({ kind: "goal", text: "会议准备" });
  f.clock.now += 5 * 3_600_000;
  f.app.harness.resume();
  await expect.poll(async () => (await f.app.heartbeat.view()).runs[0]?.finalReply).toBe("有一场会议需要准备");
  expect(f.feed.snapshot().timeline.some(i => i.kind === "message" && i.text === "有一场会议需要准备")).toBe(true);
  await f.app.main.waitForIdle(context);
  expect(f.transport.sendText).toHaveBeenCalledExactlyOnceWith("private", "配对成功");
  expect(f.transport.sendMarkdown.mock.calls.map(([, text]) => text)).toEqual(["收到", "有一场会议需要准备"]);
  expect(await readUsage(f.dir)).toMatchObject([{ conversation: "main" }, { conversation: "task", role: "heartbeat", proactive: true },
    { conversation: "main", role: "heartbeat", wakeSource: "heartbeat", proactive: true, outputTokens: 3 }]);
});

it("accepts existing owner feedback forms and syncs Web skips while issuance is paused", async () => {
  const f = await setup();
  await f.pair();
  const { Feedback } = await import("../../core/src/feedback.ts");
  const { conversationDoc } = await import("../../core/src/runtime.ts");
  const Cards = conversationDoc<{ byId: Record<string, { messageId: string }> }>("feishu-cards", () => ({ byId: {} }));
  const messageFor = (id: string) => "om_" + id;
  await f.app.feedback.feature("ext-brief", "活动速览");
  const questions = await f.app.main.commit(async tx => {
    const bank = await tx.doc(Feedback, f.app.main.id);
    const cards = await tx.doc(Cards, f.app.main.id);
    return ["feature:ext-brief", "style:satisfaction"].map(id => {
      const candidate = bank.candidates[id]!;
      const q = { ...candidate, candidateId: id, outlet: "checkin" as const, batch: "legacy", askedAt: f.clock.now, status: "pending" as const, changeIds: [] };
      bank.issues[id] = q;
      cards.byId[id] = { messageId: messageFor(id) };
      return { id, options: [...q.options] };
    });
  }, context);
  const q = questions[0]!;
  const sdk = dispatcher(f.handlers);
  async function click(openId: string, id: string, operation: string, form?: object) {
    return sdk.invoke({ schema: "2.0", header: { event_type: "card.action.trigger" }, event: {
      operator: { open_id: openId }, context: { open_message_id: messageFor(id) },
      action: { value: { feedbackId: id, operation }, form_value: form },
    } }, { needCheck: false });
  }
  const form = { options: q.options.slice(0, 2), other: "希望继续保留" };
  expect(await click("other", q.id, "answer", form)).toMatchObject({ toast: { type: "error" } });
  expect(await click("owner", q.id, "answer", form)).toMatchObject({ toast: { type: "success" } });
  expect((await f.app.feedback.view()).history.find(i => i.id === q.id)?.answer).toEqual(form);
  const web = questions.find(i => i.id !== q.id)!;
  await f.app.feedback.skip(web.id);
  await expect.poll(() => f.transport.updateCard.mock.calls.some(([id, card]) => id === messageFor(web.id) && JSON.stringify(card).includes("已跳过"))).toBe(true);
  expect(await click("owner", web.id, "answer", { options: web.options[0] })).toMatchObject({ toast: { type: "info" } });
  expect(await click("owner", q.id, "more")).toMatchObject({ toast: { type: "success" } });
  expect((await f.app.feedback.view()).pending).toEqual([]);
  expect(f.transport.sendCard).not.toHaveBeenCalled();
});

it("closes a feedback card whose question left the bank with a schema 2.0 update", async () => {
  const f = await setup();
  await f.pair();
  const { conversationDoc } = await import("../../core/src/runtime.ts");
  const Cards = conversationDoc<{ byId: Record<string, { messageId: string }> }>("feishu-cards", () => ({ byId: {} }));
  await f.app.main.commit(async tx => { (await tx.doc(Cards, f.app.main.id)).byId["0b1c-retired-question"] = { messageId: "om_old" }; }, context);
  await f.close();
  const g = await f.reopen();
  await expect.poll(() => g.transport.updateCard.mock.calls.length).toBe(1);
  const [messageId, card] = g.transport.updateCard.mock.calls[0]!;
  expect(messageId).toBe("om_old");
  expect(card).toMatchObject({ schema: "2.0", body: { elements: [{ tag: "div" }] } });
  expect(JSON.stringify(card)).toContain("题目已更新");
});

it("receives paired owner images on demand and routes file sends through the approval broker", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64");
  const download = vi.fn(async () => ({ stream: Readable.from([png]), disposition: 'attachment; filename="screen.png"', mime: "image/png" }));
  const sendFile = vi.fn(async () => {});
  let imagePath: string;
  const requests: string[] = [];
  const f = await setup(({ messages, model }, res) => {
    const last = messages.at(-1)!;
    if (model !== "offline/main") return say(res, "静默");
    requests.push(JSON.stringify(messages));
    if (last.role === "user" && last.content.includes("查看截图")) return toolCall(res, "view_image", { path: imagePath });
    if (last.role === "user" && last.content.includes("发回给我")) return toolCall(res, "send_file", { path: imagePath });
    if (last.role === "user" && last.content.includes("转发附件")) {
      return toolCall(res, "send_file", { path: imagePath, channel: "feishu", recipient: "oc_other" });
    }
    return say(res, "收到");
  }, { download, sendFile });
  f.app.settings.set("off", undefined, undefined, join(f.dir, "workspace"));
  await f.pair();
  await f.send("stranger-img", "", { type: "image", openId: "stranger", content: '{"image_key":"img_test"}' });
  expect(download).not.toHaveBeenCalled();
  await f.send("owner-img", "", { type: "image", content: '{"image_key":"img_test"}' });
  await f.app.main.waitForIdle(context);
  expect(download).toHaveBeenCalledExactlyOnceWith("owner-img", "img_test", "image");
  const item = f.feed.snapshot().timeline.find(row => row.id === "feishu-owner-img");
  expect(item?.attachments).toEqual([expect.objectContaining({ name: "screen.png", type: "image/png", source: "feishu" })]);
  imagePath = (item!.attachments![0] as { path: string }).path;
  expect(requests.at(-1)).not.toContain(png.toString("base64"));
  await f.send("inspect", "查看截图");
  await f.app.main.waitForIdle(context);
  expect(requests.at(-1)).toContain(png.toString("base64"));
  await f.send("self", "发回给我");
  await f.app.main.waitForIdle(context);
  expect(requests.at(-1)).not.toContain(png.toString("base64"));
  expect(sendFile).toHaveBeenCalledExactlyOnceWith("private", "screen.png", "image/png", png);
  await f.send("other", "转发附件");
  await expect.poll(() => f.feed.snapshot().pending.map(row => row.tool)).toEqual(["send_file"]);
  expect(sendFile).toHaveBeenCalledTimes(1);
  const approval = f.feed.snapshot().pending[0]!;
  await answerUserPermission(f.app.main, { requestId: approval.id, decision: "once" });
  await f.app.main.waitForIdle(context);
  expect(sendFile).toHaveBeenLastCalledWith("oc_other", "screen.png", "image/png", png);
});
