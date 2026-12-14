import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openSecrets } from "@alter/adapters";
import { judge } from "../src/approval-model.ts";
import { calendarTime } from "../src/calendar-time.ts";
import { gatewayConfig } from "../src/config.ts";
import { openAlter } from "../src/main.ts";
import { capabilitySnapshot, resolveCapabilities, upstreamCapabilities } from "../src/model-capabilities.ts";
import { createGatewayModels, tagRequest, withUsage } from "../src/models.ts";
import { context, MemoryStorage } from "../src/runtime.ts";
import { createProactiveBudget, readUsage } from "../src/usage.ts";
import { fakeGateway, httpError, say, toolCall } from "./fixtures/gateway.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const noCatalog = async () => new Response(null, { status: 503 });

async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "alter-model-pool-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it("tracks identical model IDs per provider and clears cooldown after an endpoint change", async () => {
  const model = "shared/glm-5.3";
  const primary = await fakeGateway((_, res) => httpError(res, 401));
  const fallback = await fakeGateway((_, res) => say(res, "ok"));
  cleanup.push(primary.close, fallback.close);
  const config = gatewayConfig({ ALTER_DATA_DIR: await directory() });
  const app = await createGatewayModels(config, { fetch: noCatalog });
  const one = await app.pool.create({ name: "A", baseUrl: primary.baseUrl, apiKey: "offline-key" });
  const two = await app.pool.create({ name: "B", baseUrl: fallback.baseUrl, apiKey: "offline-key" });
  await app.pool.addModel(one.id, { id: model });
  await app.pool.addModel(two.id, { id: model });
  app.pool.setChains({ main: [one, two].map(({ id }) => ({ provider: id, model })), task: [] });
  const invoke = () => app.models.completeSimple(app.models.getModel(app.mainModel.provider, app.mainModel.modelId)!,
    { messages: [{ role: "user", content: "hello", timestamp: 1 }] });
  expect((await invoke()).stopReason).toBe("stop");
  expect((await invoke()).stopReason).toBe("stop");
  expect(primary.requests).toHaveLength(1);
  expect(fallback.requests).toHaveLength(2);
  expect(app.pool.view().providers.map(provider => provider.models[0]?.cooldown?.reason)).toEqual(["auth", undefined]);
  app.pool.patch(one.id, { baseUrl: fallback.baseUrl });
  expect(app.pool.view().providers[0]?.models[0]?.cooldown).toBeUndefined();
  expect((await invoke()).stopReason).toBe("stop");
  expect((await readUsage(config.dataDir)).at(-1)).toMatchObject({ attempt: 1, outcome: "ok" });
});

it.each([
  [{ context_length: 32, max_tokens: 4, architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["include_reasoning"] }, 32, 4, true, true],
  [{ context_window: 48, max_completion_tokens: 8, modalities: { input: ["text"] }, supported_parameters: ["temperature"] }, 48, 8, false, false],
  [{ max_context_length: 56, max_output_tokens: 16, capabilities: { vision: false, reasoning: { supported: true } } }, 56, 16, false, true],
  [{ max_model_len: 64, top_provider: { max_completion_tokens: 32 }, capabilities: { supports_vision: true, supports_reasoning: false } }, 64, 32, true, false],
  [{ top_provider: { context_length: 128, max_completion_tokens: 64 }, capabilities: { input_modalities: ["text", "image"] } }, 128, 64, true, undefined],
] as const)("recognizes capability fields in %j", (row, contextWindow, maxTokens, images, reasoning) => {
  const caps = upstreamCapabilities(capabilitySnapshot(row));
  expect(caps).toEqual({ contextWindow, maxTokens, reasoning, input: images ? ["text", "image"] : ["text"] });
});

it("resolves each field by priority and caches the public catalog for 24 hours", async () => {
  const dir = await directory();
  const model = "vendor/fixture-model";
  const fetch = vi.fn(async () => Response.json({ vendor: { models: { "fixture-model": { limit: { context: 256, output: 64 },
    modalities: { input: ["text"] }, reasoning: false } } } }));
  let now = 100_000;
  const config = gatewayConfig({ ALTER_DATA_DIR: dir });
  const app = await createGatewayModels(config, { fetch, now: () => now, providerFetch: async () => Response.json({ data: [{ id: model, context_length: 1024 }] }) });
  const provider = await app.pool.create({ name: "test", baseUrl: "https://example.test/v1", apiKey: "" });
  expect(fetch).toHaveBeenCalledWith("https://models.dev/api.json", expect.anything());
  expect(provider.models[0]?.capabilities).toMatchObject({ contextWindow: 1024, maxTokens: 64, input: ["text"], reasoning: false,
    sources: { contextWindow: "provider", maxTokens: "modelsdev", reasoning: "modelsdev", thinkingLevelMap: "default" } });
  expect(app.pool.patchModel(provider.id, model, { overrides: { contextWindow: 512, reasoning: true } }).models[0]?.capabilities)
    .toMatchObject({ contextWindow: 512, reasoning: true, sources: { contextWindow: "manual", reasoning: "manual" } });
  const catalogId = "opencode-go/glm-5.3";
  expect(resolveCapabilities(catalogId, {}, false, { maxTokens: 12 }, { contextWindow: 6, maxTokens: 3, input: ["image"] }))
    .toMatchObject({ contextWindow: 1_000_000, maxTokens: 12, input: ["text"],
      sources: { contextWindow: "catalog", maxTokens: "provider", input: "catalog" } });
  now += 23 * 60 * 60_000;
  const restored = await createGatewayModels(config, { fetch, now: () => now });
  await restored.pool.loadCatalog();
  expect(restored.pool.view().providers[0]?.models[0]?.capabilities.maxTokens).toBe(64);
  expect(fetch).toHaveBeenCalledTimes(1);
  now += 2 * 60 * 60_000;
  const expired = await createGatewayModels(config, { fetch, now: () => now });
  await expired.pool.loadCatalog();
  expect(fetch).toHaveBeenCalledTimes(2);
  now += 25 * 60 * 60_000;
  fetch.mockRejectedValueOnce(new Error("offline"));
  await expired.pool.loadCatalog();
  expect(expired.pool.view().providers[0]?.models[0]?.capabilities.sources.maxTokens).toBe("default");
});

it("stores the raw capabilities and overrides privately, preserves selections on refresh and cleans up keys", async () => {
  const dir = await directory();
  const key = "provider-secret-1234";
  let rows: unknown[] = [{ id: "chosen", context_length: 12, irrelevant: key }, { id: "obsolete" }];
  const options = { fetch: noCatalog, providerFetch: async () => Response.json({ data: rows }) };
  const config = gatewayConfig({ ALTER_DATA_DIR: dir });
  const { pool } = await createGatewayModels(config, options);
  const provider = await pool.create({ name: "local", baseUrl: "http://127.0.0.1:5123/v1", apiKey: key });
  const ref = { provider: provider.id, model: "chosen" };
  expect(provider.key).toEqual({ set: true, last4: "1234" });
  expect(() => pool.setChains({ main: [ref], task: [] })).toThrow(/已启用/);
  pool.patchModel(provider.id, "chosen", { enabled: true, overrides: { maxTokens: 5 } });
  await pool.addModel(provider.id, { id: "manual" });
  pool.setChains({ main: [ref], task: [] });
  const path = join(dir, "models.json");
  const before = await stat(path);
  rows = [{ id: "chosen", context_length: 24 }, { id: "new" }];
  await pool.refresh(provider.id);
  const text = await readFile(path, "utf8");
  const after = await stat(path);
  expect(after.mode & 0o777).toBe(0o600);
  expect(after.ino).not.toEqual(before.ino);
  expect(text).not.toContain(key);
  expect(JSON.parse(text)).toMatchObject({ providers: [{ models: [
    { id: "chosen", enabled: true, raw: { context_length: 24 }, overrides: { maxTokens: 5 } },
    { id: "new", enabled: false }, { id: "manual", enabled: true },
  ] }], chains: { main: [ref], task: [] } });
  expect(await readFile(join(dir, "model-secrets.json"), "utf8")).not.toContain(key);
  expect(openSecrets(dir, "model-secrets.json").get(provider.id)).toBe(key);
  const restored = await createGatewayModels(config, options);
  expect(restored.pool.view()).toEqual(pool.view());
  restored.pool.remove(provider.id);
  expect(restored.pool.view()).toEqual({ providers: [], chains: { main: [], task: [] } });
  expect(openSecrets(dir, "model-secrets.json").get(provider.id)).toBeUndefined();
});

it("starts empty, reflects env changes and keeps legacy overrides without saving env credentials", async () => {
  const dir = await directory();
  const env: NodeJS.ProcessEnv = { ALTER_DATA_DIR: dir };
  await writeFile(join(dir, "model-capabilities.json"), JSON.stringify({ "fixture/main": { maxTokens: 8, learnedTextOnly: true } }));
  const { models, mainModel, taskModel, pool } = await createGatewayModels(gatewayConfig(env), { fetch: noCatalog });
  const app = await openAlter(new MemoryStorage(), models, mainModel, taskModel, {}, { demos: false });
  cleanup.push(app.close);
  const complete = () => models.completeSimple(models.getModel(mainModel.provider, mainModel.modelId)!, { messages: [] });
  expect(await complete()).toMatchObject({ stopReason: "error", errorMessage: "还没有配置模型：打开 设置 → 模型 添加供应商" });
  Object.assign(env, { ALTER_LLM_BASE_URL: "http://127.0.0.1:5123", ALTER_LLM_API_KEY: "fixture-key-4321", ALTER_MAIN_MODEL: "fixture/main" }); // gitleaks:allow
  const ref = { provider: "env", model: "fixture/main" };
  expect(pool.view()).toMatchObject({ providers: [{ id: "env", name: "默认", readonly: true, baseUrl: "http://127.0.0.1:5123/v1",
    key: { set: true, last4: "4321" }, models: [{ capabilities: { input: ["text"], maxTokens: 8, sources: { input: "learned", maxTokens: "manual" } } }] }],
    chains: { main: [ref], task: [] } });
  expect(() => pool.patch("env", { name: "different" })).toThrow(/环境变量/);
  expect(() => pool.remove("env")).toThrow(/环境变量/);
  await expect(stat(join(dir, "models.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(dir, "model-secrets.json"))).rejects.toMatchObject({ code: "ENOENT" });
  pool.setChains({ main: [], task: [] });
  env.ALTER_LLM_API_KEY = "fixture-key-9876"; // gitleaks:allow
  expect(pool.view()).toMatchObject({ providers: [{ key: { set: true, last4: "9876" } }], chains: { main: [], task: [] } });
  expect(await readFile(join(dir, "models.json"), "utf8")).toBe('{"providers":[],"chains":{"main":[],"task":[]}}');
  await pool.loadCatalog();
});

async function upstream(reply: (res: ServerResponse) => void) {
  const requests: { authorization?: string; url?: string }[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/v1/models") { res.end(JSON.stringify({ data: [{ id: "same-model" }] })); return; }
    requests.push({ authorization: req.headers.authorization, url: req.url });
    reply(res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
}

it.each([[400, undefined, false], [400, "insufficient_quota", true], [402, undefined, true], [408, undefined, true],
  [429, undefined, true], [503, undefined, true], [404, "model_not_found", true]] as const)
("uses each provider's own URL and key after HTTP %s (%s) when retryable", async (status, code, retry) => {
  const primary = await upstream(res => httpError(res, status, "failure", code));
  const backup = await upstream(res => say(res, "backup"));
  const dir = await directory();
  const { models, mainModel, pool } = await createGatewayModels(gatewayConfig({ ALTER_DATA_DIR: dir }), { fetch: noCatalog });
  const refs = [];
  for (const [baseUrl, apiKey] of [[primary.baseUrl, "primary-token"], [backup.baseUrl, "backup-token"]] as const) {
    const provider = await pool.create({ name: "fixture", baseUrl, apiKey });
    pool.patchModel(provider.id, "same-model", { enabled: true });
    refs.push({ provider: provider.id, model: "same-model" });
  }
  pool.setChains({ main: refs, task: [] });
  const result = await models.completeSimple(models.getModel(mainModel.provider, mainModel.modelId)!, { messages: [] });
  expect(result.stopReason).toBe(retry ? "stop" : "error");
  expect(primary.requests).toEqual([{ authorization: "Bearer primary-token", url: "/v1/chat/completions" }]);
  expect(backup.requests).toEqual(retry ? [{ authorization: "Bearer backup-token", url: "/v1/chat/completions" }] : []);
  if (retry) expect(await readUsage(dir)).toMatchObject([{ fallback: false }, { fallback: true, retry: 0 }]);
});

it("retains the original chain and key for an in-flight request during hot updates", async () => {
  let held: ServerResponse | undefined;
  const primary = await upstream(res => { held = res; });
  const backup = await upstream(res => say(res, "ok"));
  const { models, mainModel, pool } = await createGatewayModels(gatewayConfig({ ALTER_DATA_DIR: await directory() }), { fetch: noCatalog });
  const first = await pool.create({ name: "first", baseUrl: primary.baseUrl, apiKey: "first-key" });
  const last = await pool.create({ name: "last", baseUrl: backup.baseUrl, apiKey: "old-key" });
  for (const { id } of [first, last]) pool.patchModel(id, "same-model", { enabled: true });
  const ref = (provider: string) => ({ provider, model: "same-model" });
  pool.setChains({ main: [ref(first.id), ref(last.id)], task: [] });
  const complete = () => models.completeSimple(models.getModel(mainModel.provider, mainModel.modelId)!, { messages: [] });
  const pending = complete();
  await expect.poll(() => held !== undefined).toBe(true);
  pool.patch(last.id, { apiKey: "new-key" });
  pool.setChains({ main: [ref(last.id)], task: [] });
  httpError(held!, 429);
  expect((await pending).stopReason).toBe("stop");
  expect((await complete()).stopReason).toBe("stop");
  expect(backup.requests.map(request => request.authorization)).toEqual(["Bearer old-key", "Bearer new-key"]);
});

it("connects to a keyless local provider without an authorization header", async () => {
  const local = await upstream(res => say(res, "local"));
  const { models, mainModel, pool } = await createGatewayModels(gatewayConfig({ ALTER_DATA_DIR: await directory() }), { fetch: noCatalog });
  const provider = await pool.create({ name: "local", baseUrl: local.baseUrl, apiKey: "" });
  pool.patchModel(provider.id, "same-model", { enabled: true });
  pool.setChains({ main: [{ provider: provider.id, model: "same-model" }], task: [] });
  const result = await models.completeSimple(models.getModel(mainModel.provider, mainModel.modelId)!, { messages: [] });
  expect(result.stopReason).toBe("stop");
  expect(local.requests).toEqual([{ authorization: undefined, url: "/v1/chat/completions" }]);
});

async function thinkingFixture(route: Parameters<typeof fakeGateway>[0]) {
  const upstream = await fakeGateway(route);
  cleanup.push(upstream.close);
  const dir = await directory();
  const config = gatewayConfig({ ALTER_DATA_DIR: dir, ALTER_LLM_BASE_URL: upstream.baseUrl, ALTER_LLM_API_KEY: "offline-key",
    ALTER_MAIN_MODEL: "fixture/main,fixture/backup,fixture/text,fixture/off", ALTER_TASK_MODEL: "fixture/task,fixture/task-backup" });
  return { ...await createGatewayModels(config, { fetch: noCatalog }), config, requests: upstream.requests, dir };
}

const envRef = (model: string) => ({ provider: "env", model: "fixture/" + model });

it("applies each main candidate's thinking and clamps it to the model's own capabilities", async () => {
  const { models, mainModel, taskModel, thinking, pool, requests, config, dir } = await thinkingFixture(({ model }, res) => {
    if (model === "fixture/off") say(res, "done");
    else httpError(res, 429);
  });
  const chains = { main: [{ ...envRef("main"), thinking: "max" }, envRef("backup"), { ...envRef("text"), thinking: "high" },
    { ...envRef("off"), thinking: "off" }], task: [] };
  pool.setChains(chains);
  pool.legacy.replace("fixture/main", { thinkingLevelMap: { high: "provider-high" } });
  pool.legacy.replace("fixture/text", { reasoning: false });
  const restored = await createGatewayModels(config, { fetch: noCatalog });
  expect(restored.pool.view().chains).toEqual(chains);
  const app = await openAlter(new MemoryStorage(), models, mainModel, taskModel, thinking, { demos: false, isolateWorkspace: true });
  cleanup.push(app.close);
  app.harness.resume();
  await (await app.main.submit({ type: "input", content: "hello" }, context)).wait(context);
  expect(requests.map(r => [r.model, r.reasoning_effort])).toEqual([
    ["fixture/main", "provider-high"], ["fixture/backup", "medium"], ["fixture/text", undefined], ["fixture/off", undefined],
  ]);
  expect((await readUsage(dir)).map(line => line.thinking)).toEqual(["high", "medium", "off", "off"]);
});

it.each([[undefined, "minimal", "high"], ["medium", "medium", "medium"]] as const)
("uses each task candidate's thinking unless dispatch explicitly requests %s", async (requested, first, second) => {
  const { models, mainModel, taskModel, thinking, pool, requests } = await thinkingFixture(({ model, messages }, res) => {
    if (model === "fixture/task") return httpError(res, 429);
    if (model === "fixture/task-backup") return toolCall(res, "finish", { summary: "done", refs: [] });
    const last = messages.at(-1);
    if (last?.role === "user" && last.content === "delegate") {
      return toolCall(res, "dispatch_task", { brief: "work", context: "fresh", permission: "restricted", thinking: requested });
    }
    say(res, "ok");
  });
  pool.setChains({ main: [envRef("main")], task: [{ ...envRef("task"), thinking: "minimal" }, envRef("task-backup")] });
  const app = await openAlter(new MemoryStorage(), models, mainModel, taskModel, thinking, { demos: false, isolateWorkspace: true });
  cleanup.push(app.close);
  app.harness.resume();
  await (await app.main.submit({ type: "input", content: "delegate" }, context)).wait(context);
  const efforts = () => requests.filter(r => r.model.startsWith("fixture/task")).map(r => r.reasoning_effort);
  await expect.poll(efforts).toEqual([first, second]);
});

it("preserves a scheduled wake and judge's explicit reasoning and keeps triage off", async () => {
  const { models, mainModel, taskModel, config, pool, requests, dir } = await thinkingFixture((_, res) =>
    say(res, '{"inScope":true,"reason":"fixture"}'));
  pool.setChains({ main: [{ ...envRef("main"), thinking: "high" }], task: [{ ...envRef("task"), thinking: "high" }] });
  const input = [{ role: "user" as const, content: "scheduled", timestamp: 0 }];
  const scheduled = tagRequest(input, { conversation: "main", conversationId: "fixture", wakeSource: "schedule",
    thinking: "low", defaultThinking: "medium" });
  const metered = withUsage(models, createProactiveBudget(calendarTime(config.timeZone), 1_000_000, Date.now, dir), dir, Date.now);
  const main = models.getModel(mainModel.provider, mainModel.modelId)!;
  const task = models.getModel(taskModel.provider, taskModel.modelId)!;
  expect((await metered.completeSimple(main, scheduled, { reasoning: "medium" })).stopReason).toBe("stop");
  expect(await judge(models, taskModel, [], { tool: "fixture", arguments: {} })).toEqual({ inScope: true, reason: "fixture" });
  await models.completeSimple(task, { messages: input }, { metadata: { alterConversation: "triage" } });
  expect(requests.map(r => r.reasoning_effort)).toEqual(["low", "low", undefined]);
  expect((await readUsage(dir)).map(line => line.thinking)).toEqual(["low", "low"]);
});

it("lets repeated entries set different efforts while accounting for a same-model retry", async () => {
  let attempts = 0;
  const { models, mainModel, pool, requests, dir } = await thinkingFixture((_, res) => ++attempts === 1 ? httpError(res, 429) : say(res, "ok"));
  pool.setChains({ main: [{ ...envRef("main"), thinking: "low" }, { ...envRef("main"), thinking: "high" }], task: [] });
  const main = models.getModel(mainModel.provider, mainModel.modelId)!;
  expect((await models.completeSimple(main, { messages: [] })).stopReason).toBe("stop");
  expect(requests.map(r => r.reasoning_effort)).toEqual(["low", "high"]);
  expect((await readUsage(dir)).map(line => [line.fallback, line.retry])).toEqual([[false, 0], [false, 1]]);
});

it("migrates legacy environment refs and history once and falls back in both directions", async () => {
  const dir = await directory();
  let ownFails = true;
  const own = await fakeGateway((_, res) => ownFails ? httpError(res, 503) : say(res, "own"));
  const hub = await fakeGateway((_, res) => ownFails ? say(res, "hub") : httpError(res, 502));
  cleanup.push(own.close, hub.close);
  const env = { ALTER_DATA_DIR: dir, ALTER_LLM_BASE_URL: hub.baseUrl, ALTER_LLM_API_KEY: "offline-key",
    ALTER_MAIN_MODEL: "private/main,private/backup", ALTER_TASK_MODEL: "private/task" };
  const old = await createGatewayModels(gatewayConfig(env), { fetch: noCatalog });
  const provider = await old.pool.create({ name: "Mine", baseUrl: own.baseUrl, apiKey: "offline-key" });
  await old.pool.addModel(provider.id, { id: "mine/a" });
  const mine = { provider: provider.id, model: "mine/a" };
  const ref = (model: string) => ({ provider: "env", model });
  old.pool.setChains({ main: [mine, ref("private/backup"), ref("private/main")], task: [ref("private/task"), mine] });
  await writeFile(join(dir, "usage.jsonl"), JSON.stringify({ at: new Date().toISOString(), model: "private/main",
    fallbackFrom: "private/backup", outcome: "ok", inputTokens: 17 }));
  const { DatabaseSync } = await import("node:sqlite");
  using db = new DatabaseSync(join(dir, "main.sqlite"));
  db.exec("CREATE TABLE entries(record TEXT)");
  db.prepare("INSERT INTO entries VALUES(?)").run(JSON.stringify({ model: [
    { role: "user", content: "hello" }, { role: "assistant", model: "private/main", errorMessage: "private/error" },
  ] }));
  const config = gatewayConfig({ ...env, ALTER_MAIN_MODEL: "hub/main", ALTER_TASK_MODEL: "hub/task",
    ALTER_LLM_ALIASES: JSON.stringify({ "hub/main": { contextWindow: 32768 } }) });
  const app = await createGatewayModels(config, { fetch: noCatalog });
  expect(JSON.stringify(db.prepare("SELECT * FROM entries").all())).not.toContain("private/");
  expect(await readUsage(dir)).toMatchObject([{ model: "hub/other", inputTokens: 17 }]);
  const view = app.pool.view();
  expect(view.chains).toEqual({ main: [mine, ref("hub/main")], task: [ref("hub/task"), mine] });
  expect(view.providers[0]).toMatchObject({ readonly: true, baseUrl: "", models: [
    { id: "hub/main", capabilities: { contextWindow: 32768 } }, { id: "hub/task" },
  ] });
  expect(await readFile(join(dir, "models.json"), "utf8")).not.toContain("private/");
  expect(() => app.pool.setChains({ main: [ref("private/main")], task: [] })).toThrow();
  expect(() => app.pool.setChains({ main: [ref("hub/main"), ref("hub/main")], task: [] })).toThrow();
  const invoke = () => app.models.completeSimple(app.models.getModel("alter-main", "chain")!,
    { messages: [{ role: "user", content: "hello", timestamp: 1 }] });
  expect((await invoke()).model).toBe("hub/main");
  ownFails = false;
  app.pool.setChains({ main: [ref("hub/main"), mine], task: [] });
  expect((await invoke()).model).toBe("mine/a");
  const restored = await createGatewayModels(config, { fetch: noCatalog });
  expect(restored.pool.view().chains.main).toEqual([ref("hub/main"), mine]);
  expect((await readUsage(dir)).map(row => row.model)).toEqual(["hub/other", "mine/a", "hub/main", "hub/main", "mine/a"]);
});
