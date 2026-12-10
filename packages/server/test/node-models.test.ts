import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nodeModelPath } from "@alter/node-protocol";
import { expect, it } from "vitest";
import { delta, httpError, say, toolCall } from "../../core/test/fixtures/gateway.ts";
import { setup } from "./web-fixture.ts";

it("authenticates paired nodes, serves enabled models and meters task-chain attempts", async () => {
  const requests: { model: string; reasoning_effort?: string; tools?: unknown }[] = [];
  const web = await setup((request, res) => {
    requests.push(request);
    if (request.model === "offline/task") return httpError(res, 429);
    if (request.tools?.length) {
      delta(res, { reasoning_content: "checking" });
      return toolCall(res, "lookup", { name: "test" });
    }
    say(res, "ok");
  });
  const pool = web.app.modelPool!;
  pool.legacy.replace("offline/main", { reasoning: true, contextWindow: 50_000, maxTokens: 1024 });
  pool.setChains({ main: [{ provider: "env", model: "offline/main" }], task: [
    { provider: "env", model: "offline/task" }, { provider: "env", model: "offline/main", thinking: "low" },
  ] });
  const other = await pool.create({ name: "other", baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture-only-key" });
  await pool.addModel(other.id, { id: "other/enabled" });
  await pool.addModel(other.id, { id: "other/disabled" });
  pool.patchModel(other.id, "other/disabled", { enabled: false });

  const pair = (await web.app.nodes.create("fixture"))!;
  const read = (token?: string) => fetch(web.base + nodeModelPath + "/models", { headers: token ? { Authorization: "Bearer " + token } : {} });
  const request = (model: string, options: object = {}, token = pair.token) => fetch(web.base + nodeModelPath + "/chat/completions", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }], ...options }),
  });
  expect((await read()).status).toBe(401);
  expect((await read(pair.token + "wrong")).status).toBe(401);
  expect((await request("alter/task-chain", {}, "invalid.token")).status).toBe(401);
  const list = await read(pair.token);
  expect(list.headers.get("cache-control")).toBe("no-store");
  const modelList = await list.json();
  expect(modelList).toMatchObject({ object: "list", data: [
    { id: "alter/task-chain", object: "model", contextWindow: 50_000, maxTokens: 1024 }, { id: "offline/task" },
    { id: "offline/main", reasoning: true }, { id: "other/enabled" },
  ] });
  expect(JSON.stringify(modelList)).not.toMatch(/fixture-only-key|baseUrl|apiKey/);
  expect((await request("other/disabled")).status).toBe(404);
  expect((await request("offline/main", { messages: [] })).status).toBe(400);

  const chain = await request("alter/task-chain", { reasoning_effort: "high", max_completion_tokens: 90 });
  expect(chain.status).toBe(200);
  expect(await chain.json()).toMatchObject({ object: "chat.completion", model: "alter/task-chain",
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 3 } });
  expect(requests).toMatchObject([{ model: "offline/task", max_tokens: 90 },
    { model: "offline/main", reasoning_effort: "low", max_tokens: 90 }]);

  const stream = await request("offline/main", { stream: true, stream_options: { include_usage: true },
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }] });
  expect(stream.headers.get("content-type")).toContain("text/event-stream");
  const chunks = (await stream.text()).split("\n\n").filter(Boolean).map(row => row.slice(6));
  expect(chunks.pop()).toBe("[DONE]");
  expect(chunks.map(chunk => JSON.parse(chunk))).toMatchObject([
    { choices: [{ delta: { role: "assistant" } }] }, { choices: [{ delta: { reasoning_content: "checking" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "lookup", arguments: '{"name":"test"}' } }] } }] },
    { choices: [{ finish_reason: "tool_calls" }] }, { choices: [], usage: { prompt_tokens: 8, completion_tokens: 3 } },
  ]);
  expect(requests.at(-1)).toMatchObject({ model: "offline/main", tools: [{ function: { name: "lookup" } }] });
  expect(requests).toHaveLength(3);
  const rows = (await readFile(join(web.dir, "usage.jsonl"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
  expect(rows).toMatchObject([
    { source: "node", conversation: "task", model: "offline/task", outcome: "error", errorKind: "rate_limit", attempt: 1 },
    { source: "node", conversation: "task", model: "offline/main", outcome: "ok", fallbackFrom: "offline/task", thinking: "low", attempt: 2,
      inputTokens: 8, outputTokens: 3 },
    { source: "node", conversation: "task", model: "offline/main", outcome: "ok", attempt: 1, tools: ["lookup"] },
  ]);
  await web.app.nodes.revoke(pair.id);
  expect((await read(pair.token)).status).toBe(401);
});
