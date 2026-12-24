import type { ServerResponse } from "node:http";
import { context } from "@alter/core";
import { expect, it } from "vitest";
import { say } from "../../../packages/core/test/fixtures/gateway.ts";
import { setup, stream } from "./web-fixture.ts";

const summary = "## 欠着的事\n无\n\n## 最近语境\n工具已更新。";

it("compacts the idle main session below the automatic threshold and publishes the existing timeline notice", async () => {
  let turn: ServerResponse | undefined;
  let summarizing: ServerResponse | undefined;
  const calls: string[] = [];
  const web = await setup(({ messages }, res) => {
    const system = messages.find(message => message.role === "system")?.content;
    if (system?.startsWith("从用户本人原话提取")) { calls.push("memory"); return say(res, "[]"); }
    if (system?.startsWith("总结 Alter 的主会话")) { calls.push("summary"); summarizing = res; return; }
    if (messages.at(-1)?.content.startsWith("[用户消息") && messages.at(-1)?.content.includes("Recent context")) { turn = res; return; }
    say(res, "OK");
  });
  expect((await web.post("/api/compact", {})).status).toBe(401);
  await web.login();
  expect((await web.post("/api/compact", {}, "text/plain")).status).toBe(415);
  expect((await web.post("/api/compact", {})).status).toBe(422);
  const feed = await stream(web.read);
  expect((await web.post("/api/messages", { text: "Outdated tool behavior ".repeat(4_000) })).status).toBe(202);
  await web.app.main.waitForIdle(context);
  expect((await web.post("/api/messages", { text: "Recent context ".repeat(6_000) })).status).toBe(202);
  await expect.poll(() => !!turn).toBe(true);
  const busy = await web.post("/api/compact", {});
  expect(busy.status).toBe(409);
  expect(await busy.json()).toEqual({ error: expect.stringMatching(/active turn/) });
  say(turn!, "OK");
  await web.app.main.waitForIdle(context);
  expect(calls).toEqual([]);

  const request = web.post("/api/compact", {});
  await expect.poll(() => !!summarizing).toBe(true);
  const duplicate = await web.post("/api/compact", {});
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ error: expect.stringMatching(/already compacting/) });
  say(summarizing!, summary);
  const response = await request;
  expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(receipt).toEqual({ before: expect.any(Number), after: expect.any(Number) });
  expect(receipt.before).toBeLessThan(web.app.settings.compactAtTokens);
  expect(receipt.after).toBeLessThan(receipt.before);
  expect(calls).toEqual(["memory", "summary"]);

  const view = await web.app.main.context(context);
  expect(view.head).toMatchObject({ kind: "pi.compaction", data: { reason: "manual" } });
  expect(JSON.stringify(view.messages)).not.toContain("Outdated tool behavior");
  expect(JSON.stringify(view.messages)).toContain("Recent context");
  await feed.seen(e => e.event === "timeline" && e.data.kind === "notice" && e.data.source === "compaction" && e.data.text === summary);
  const { timeline } = await web.state();
  expect(timeline.some(item => item.kind === "user" && item.text.startsWith("Outdated tool behavior"))).toBe(true);
  expect(timeline).toContainEqual(expect.objectContaining({ kind: "notice", source: "compaction", text: summary }));
});

it("rejects a summary still queued behind a turn that started during compaction", async () => {
  const summarizing = Promise.withResolvers<ServerResponse>();
  const turn = Promise.withResolvers<ServerResponse>();
  const web = await setup(({ messages }, res) => {
    const system = messages.find(message => message.role === "system")?.content;
    if (system?.startsWith("从用户本人原话提取")) return say(res, "[]");
    if (system?.startsWith("总结 Alter 的主会话")) return summarizing.resolve(res);
    if (messages.at(-1)?.content.endsWith("\nnew turn")) return turn.resolve(res);
    say(res, "OK");
  });
  await web.login();
  expect((await web.post("/api/messages", { text: "old history" })).status).toBe(202);
  await web.app.main.waitForIdle(context);
  await web.app.main.configure({ compaction: { keepRecentTokens: 1 } }, context);

  const request = web.post("/api/compact", {});
  const summaryResponse = await summarizing.promise;
  expect((await web.post("/api/messages", { text: "new turn" })).status).toBe(202);
  const turnResponse = await turn.promise;
  say(summaryResponse, summary);
  const response = await request;
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: expect.stringMatching(/active turn/) });
  say(turnResponse, "OK");
  await web.app.main.waitForIdle(context);
  expect((await web.app.main.context(context)).head).toBeUndefined();
});
