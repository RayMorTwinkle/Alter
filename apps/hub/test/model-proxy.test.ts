import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type IncomingHttpHeaders, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { localSpeechToken } from "@alter/core/gateway-trust";
import { day, openAccounts } from "../src/accounts.ts";
import { manageInstances } from "../src/instances.ts";
import { instanceModelToken } from "../src/model-credentials.ts";
import type { ModelFetch } from "@alter/core/model-upstream";
import { gatewayServer } from "../src/server.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  const port = await listen(server);
  cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return port;
}

const secret = "gateway-shared-secret";
const planKey = "plan-only-example-key";
const chatPath = "/gateway/llm/v1/chat/completions";
const modelsPath = "/gateway/llm/v1/models";
const settingsPath = "/gateway/me/model";
const quotaPath = "/gateway/quota";
const registeredAt = Date.parse("2026-11-30T16:05:00Z");
const payload = { model: "hub/task", messages: [{ role: "user", content: "你好" }], max_tokens: 7 };

async function fixture(options: {
  main?: string; quota?: number; official?: boolean; trial?: boolean; timeZone?: string; createdAt?: string;
  ownFetch?: ModelFetch; upstream?: (res: ServerResponse, raw: string) => void;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "alter-model-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "accounts.sqlite");
  let now = options.createdAt ? Date.parse(options.createdAt) : registeredAt, checks = 0;
  const validNodes = new Set<string>();
  const adminPort = await serve((req, res) => {
    if (req.url === "/api/gateway/instance") return res.end('{"rss":123}');
    checks++;
    if (req.method !== "POST" || req.url !== "/api/internal/node-token" || req.headers["x-alter-gateway-secret"] !== secret) {
      return res.writeHead(500).end();
    }
    res.writeHead(validNodes.has(req.headers.authorization?.slice(7) ?? "") ? 204 : 401).end();
  });
  const calls: { method?: string; url?: string; headers: IncomingHttpHeaders; raw: string }[] = [];
  const upstreamPort = await serve(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    calls.push({ method: req.method, url: req.url, headers: req.headers, raw });
    if (req.url === "/provider/models") return res.writeHead(404).end("unsupported");
    if (options.upstream) return options.upstream(res, raw);
    res.writeHead(200, { "Content-Type": "application/json" })
      .end('{"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3}}');
  });
  const upstream = `http://127.0.0.1:${upstreamPort}`;
  const env = { ALTER_LLM_BASE_URL: upstream, ALTER_LLM_API_KEY: planKey, ALTER_TZ: options.timeZone || "Asia/Shanghai",
    ALTER_OFFICIAL_HUB: options.official ? "1" : undefined, ALTER_OFFICIAL_TRIAL: options.trial ? "1" : undefined,
    ALTER_TASK_MODEL: "plan/task,plan/shared,plan/task", ALTER_MAIN_MODEL: options.main ?? "plan/main,plan/shared" };
  const accounts = await openAccounts(path, 4700, "admin", "password", [], options.quota ?? null, !!options.official && !!options.trial);
  cleanups.push(accounts.close);
  const admin = await accounts.login("admin", "password");
  validNodes.add(admin.user.id + ".valid");
  accounts.setMode(admin.token, { mode: "multi", acceptDisclaimer: true });
  await accounts.register({ username: "roommate", password: "password", invite: accounts.invite(admin.user.id).code });
  {
    using db = new DatabaseSync(path);
    db.prepare("UPDATE users SET createdAt=? WHERE id=?").run(now - 1, admin.user.id);
    db.prepare("UPDATE users SET brain='cloud',port=4700,createdAt=? WHERE username=?").run(now, "roommate");
  }
  const member = await accounts.login("roommate", "password");
  const web = gatewayServer(accounts, manageInstances({ adminPort, gatewayPort: 4300, env, secret, usersDir: dir }),
    { env, secret, now: () => now, ownFetch: options.ownFetch });
  const port = await listen(web.server);
  cleanups.push(web.close);
  const base = `http://127.0.0.1:${port}`;
  const cookie = (token: string) => `alter_gw_${port}=${token}`;
  const instance = instanceModelToken(secret, member.user.id);
  function chat(token = instance, input: Record<string, unknown> | string = payload, signal?: AbortSignal) {
    return fetch(base + chatPath, { method: "POST", headers: { Authorization: "Bearer " + token,
      Cookie: cookie(member.token), Accept: "application/json", "Content-Type": "application/json", "X-Client-Test": "ignored" },
      body: typeof input === "string" ? input : JSON.stringify(input), signal });
  }
  function models(token: string) {
    return fetch(base + modelsPath, { headers: { Authorization: "Bearer " + token } });
  }
  function account(url = settingsPath, token = member.token, method = "GET", input?: unknown) {
    return fetch(base + url, { method, headers: { Cookie: cookie(token), ...(input !== undefined && { "Content-Type": "application/json" }) },
      body: input === undefined ? undefined : JSON.stringify(input) });
  }
  return { env, accounts, account, admin, member, instance, chat, models, path, base, calls, upstream, validNodes,
    checks: () => checks, advance: (ms: number) => { now += ms; }, travelTo: (date: string) => { now = Date.parse(date); } };
}

const aliases = { object: "list", data: ["hub/task", "hub/main"].map(id => ({
  id, object: "model", contextWindow: 1_000_000, maxTokens: 131_072, input: ["text", "image"], reasoning: true,
})) };
const planModels = { object: "list", data: ["plan/task", "plan/shared", "plan/main"].map(id => ({
  id, object: "model", contextWindow: 1_000_000, maxTokens: 131_072, input: ["text", "image"],
})) };

test("probes the authenticated model upstream without generating completions or charging quota", async () => {
  let online = false;
  const f = await fixture({ upstream(res) {
    if (!online) return res.destroy();
    res.writeHead(405).end();
  } });
  const health = (token: string) => fetch(f.base + "/gateway/llm/v1/health", { headers: { Authorization: "Bearer " + token } });
  expect((await health("invalid")).status).toBe(401);
  expect(f.calls).toHaveLength(0);
  expect((await f.models(f.instance)).status).toBe(200);
  expect((await health(f.instance)).status).toBe(503);
  online = true;
  expect((await health(f.instance)).status).toBe(204);
  expect(f.calls).toHaveLength(2);
  expect(f.calls.every(call => call.method === "GET" && call.url === "/v1/models" && call.headers.authorization === "Bearer " + planKey)).toBe(true);
  expect(await (await f.account()).json()).toMatchObject({ usage: { requests: 0, inputTokens: 0, outputTokens: 0 } });
});

test("authenticates the external node, caches accepts and rejections for 60s, and verifies instance tokens independently", async () => {
  const f = await fixture();
  expect((await f.models("unknown.secret")).status).toBe(401);
  expect((await f.models(f.member.token)).status).toBe(401);
  expect((await f.models(instanceModelToken("wrong-secret", f.member.user.id))).status).toBe(401);
  expect((await f.models(instanceModelToken(secret, f.admin.user.id))).status).toBe(401);
  expect(await (await f.models(f.instance)).json()).toEqual(aliases);
  expect(f.checks()).toBe(0);
  const concurrent = await Promise.all([f.models(f.admin.user.id + ".valid"), f.models(f.admin.user.id + ".valid")]);
  for (const response of concurrent) expect(await response.json()).toEqual(planModels);
  expect(f.checks()).toBe(1);
  expect((await f.models(f.admin.user.id + ".wrong")).status).toBe(401);
  f.validNodes.delete(f.admin.user.id + ".valid");
  f.validNodes.add(f.admin.user.id + ".wrong");
  f.advance(59_999);
  expect((await f.models(f.admin.user.id + ".wrong")).status).toBe(401);
  expect((await f.models(f.admin.user.id + ".valid")).status).toBe(200);
  expect(f.checks()).toBe(2);
  f.advance(1);
  expect((await f.models(f.admin.user.id + ".valid")).status).toBe(401);
  expect((await f.models(f.admin.user.id + ".wrong")).status).toBe(200);
  expect(f.checks()).toBe(4);
});

test("expands member aliases and forwards admin errors verbatim, attributes month and source, and enforces quota only for ordinary plan accounts", async () => {
  const f = await fixture({ quota: 5, upstream(res, raw) {
    if (JSON.parse(raw).model === "plan/error") return res.writeHead(418, { "Content-Type": "text/plain" }).end("upstream error\n");
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"usage":{"prompt_tokens":2,"completion_tokens":3}}');
  } });
  const first = await f.chat();
  expect(first.status).toBe(200);
  await first.text();
  expect(f.calls[0]).toMatchObject({ method: "POST", url: "/v1/chat/completions", raw: JSON.stringify({ messages: payload.messages, max_tokens: 7, model: "plan/task" }),
    headers: { authorization: "Bearer " + planKey, accept: "application/json", "content-type": "application/json" } });
  expect(f.calls[0]!.headers).not.toHaveProperty("cookie");
  expect(f.calls[0]!.headers).not.toHaveProperty("x-client-test");
  const denied = await f.chat();
  expect(denied.status).toBe(429);
  expect(await denied.json()).toEqual({ error: { message: "模型额度已用完（已用 5 / 额度 5 tokens）。额度将于 2027-01-01 00:00:00（Asia/Shanghai）重置。你也可以在「设置 → 模型」中配置自己的模型。",
    type: "quota_exceeded", code: "quota_exceeded" } });
  expect(f.calls).toHaveLength(1);
  const adminPatch = "/gateway/admin/users/" + f.admin.user.id;
  const blocked = f.accounts.createPlan({ name: "暂停", stages: [{ hours: null, window: "month", limit: 0 }] });
  expect((await f.account(adminPatch, f.admin.token, "PATCH", { planId: blocked.id })).status).toBe(200);
  const error = await f.chat(f.admin.user.id + ".valid", { ...payload, model: "plan/error" });
  expect(error.status).toBe(418);
  expect(error.headers.get("content-type")).toBe("text/plain");
  expect(await error.text()).toBe("upstream error\n");
  const row = { requests: 1, inputTokens: 2, outputTokens: 3 };
  const allowance = { plan: "monthly", limit: 5, used: 5, remaining: 0,
    resetsAt: Date.parse("2026-12-31T16:00:00Z"), timeZone: "Asia/Shanghai",
    planId: "monthly-5", planName: "每月 0.0005 万", stageLabel: "每月额度" };
  expect(await (await f.account()).json()).toEqual({ mode: "plan", own: null, quota: 5,
    usage: { month: "2026-12", ...row, byModel: [{ model: "hub/task", ...row }] }, allowance });
  const adminUsage = "/gateway/admin/usage";
  expect((await f.account(adminUsage)).status).toBe(403);
  expect((await f.account(adminUsage, "")).status).toBe(401);
  expect(await (await f.account(adminUsage, f.admin.token)).json()).toEqual({ month: "2026-12", users: [
    { id: f.admin.user.id, username: "admin", role: "admin", mode: "plan", quota: null, requests: 1, inputTokens: 0, outputTokens: 0,
      allowance: { plan: "unlimited", limit: null, used: 0, remaining: null, resetsAt: null, timeZone: "Asia/Shanghai",
        planId: null, planName: "不限量", stageLabel: "管理员" } },
    { id: f.member.user.id, username: "roommate", role: "user", mode: "plan", quota: 5, ...row, allowance },
  ] });
  const db = new DatabaseSync(f.path, { readOnly: true });
  try {
    expect(db.prepare("SELECT source, model FROM modelUsage ORDER BY source").all()).toEqual([
      { source: "instance", model: "hub/task" }, { source: "node", model: "plan/error" },
    ]);
  } finally { db.close(); }
  const memberPatch = "/gateway/admin/users/" + f.member.user.id;
  expect((await f.account(memberPatch, f.admin.token, "PATCH", { planId: "unlimited" })).status).toBe(200);
  expect(await (await f.account()).json()).toMatchObject({ quota: null });
  f.advance(31 * 24 * 60 * 60_000);
  expect(await (await f.account()).json()).toMatchObject({ usage: { month: "2027-01", requests: 0 } });
});

test("shares the official trial across models and resets at 24 hours and hub day boundaries", async () => {
  let tokens = 1_500_000;
  const f = await fixture({ official: true, trial: true, quota: 10_000_000, timeZone: "UTC", upstream(res) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ usage: { input_tokens: tokens, output_tokens: 0 } }));
  } });
  const get = async () => (await f.account(quotaPath)).json();
  const chat = async (model: string) => {
    const response = await f.chat(f.instance, { ...payload, model });
    expect(response.status).toBe(200);
    await response.text();
  };
  expect((await f.account(quotaPath, "")).status).toBe(401);
  expect(await (await f.account("/gateway/info", "")).json()).toMatchObject({ official: true });
  expect(await get()).toEqual({ plan: "trial-first-day", limit: 3_000_000, used: 0, remaining: 3_000_000,
    resetsAt: registeredAt + day, timeZone: "UTC", planId: "official-trial", planName: "官方试用", stageLabel: "试用首日" });
  await chat("hub/main");
  f.travelTo("2026-12-01T16:00:00Z");
  expect(await get()).toMatchObject({ plan: "trial-first-day", used: 1_500_000, remaining: 1_500_000 });
  await chat("hub/task");
  const denied = await f.chat();
  expect(denied.status).toBe(429);
  expect(await denied.json()).toMatchObject({ error: { code: "quota_exceeded",
    message: expect.stringMatching(/已用 3000000.*2026-12-01.*16:05.*设置 → 模型/) } });
  expect(f.calls).toHaveLength(2);
  f.travelTo("2026-12-01T16:04:59.999Z");
  expect(await get()).toMatchObject({ plan: "trial-first-day", used: 3_000_000, remaining: 0 });
  f.advance(1);
  expect(await get()).toMatchObject({ plan: "trial-daily", limit: 1_000_000, used: 0, remaining: 1_000_000,
    resetsAt: Date.parse("2026-12-02T00:00:00Z") });
  tokens = 1_000_000;
  await chat("hub/task");
  expect((await f.chat(f.instance, { ...payload, model: "hub/main" })).status).toBe(429);
  f.travelTo("2026-12-01T23:59:59.999Z");
  expect(await get()).toMatchObject({ plan: "trial-daily", used: 1_000_000, remaining: 0 });
  f.advance(1);
  expect(await get()).toMatchObject({ plan: "trial-daily", used: 0, remaining: 1_000_000 });

  f.travelTo("2026-12-16T16:04:59.999Z");
  const finalTrial = await get();
  expect(finalTrial).toMatchObject({ plan: "trial-daily", limit: 1_000_000, used: 0, remaining: 1_000_000,
    resetsAt: Date.parse("2026-12-16T16:05:00Z") });
  expect(await (await f.account()).json()).toMatchObject({ quota: 1_000_000, usage: { month: "2026-12", inputTokens: 2_500_000 },
    allowance: finalTrial });
  expect(await (await f.account("/gateway/admin/usage", f.admin.token)).json()).toMatchObject({ users: expect.arrayContaining([
    expect.objectContaining({ id: f.member.user.id, allowance: finalTrial }),
  ]) });
  tokens = 300_001;
  await chat("hub/main");
  f.advance(1);
  expect(await get()).toMatchObject({ plan: "daily", limit: 300_000, used: 300_001, remaining: 0,
    resetsAt: Date.parse("2026-12-17T00:00:00Z") });
  expect((await f.chat()).status).toBe(429);
  f.travelTo("2026-12-17T00:00:00Z");
  expect(await get()).toMatchObject({ plan: "daily", used: 0, remaining: 300_000 });
});

test("uses explicit plans ahead of the official trial and keeps admins unlimited", async () => {
  const f = await fixture({ official: true, trial: true, quota: 10 });
  const monthly = f.accounts.createPlan({ name: "每月 10", stages: [{ hours: null, window: "month", limit: 10 }] }).id;
  const blocked = f.accounts.createPlan({ name: "暂停", stages: [{ hours: null, window: "month", limit: 0 }] }).id;
  const update = (id: string, planId: string | null) =>
    f.account("/gateway/admin/users/" + id, f.admin.token, "PATCH", { planId });
  const get = async (token?: string) => (await f.account(quotaPath, token)).json();
  expect(await get()).toMatchObject({ plan: "trial-first-day", limit: 3_000_000 });
  expect((await update(f.member.user.id, monthly)).status).toBe(200);
  expect(await get()).toMatchObject({ plan: "monthly", limit: 10, remaining: 10 });
  expect((await update(f.member.user.id, blocked)).status).toBe(200);
  expect((await f.chat()).status).toBe(429);
  expect((await update(f.admin.user.id, blocked)).status).toBe(200);
  expect(await get(f.admin.token)).toMatchObject({ plan: "unlimited", limit: null, resetsAt: null });
  const admin = await f.chat(f.admin.user.id + ".valid");
  expect(admin.status).toBe(200);
  await admin.text();
  expect((await update(f.member.user.id, "unlimited")).status).toBe(200);
  expect(await get()).toMatchObject({ plan: "unlimited", limit: null });
  const member = await f.chat();
  expect(member.status).toBe(200);
  await member.text();
  expect((await update(f.member.user.id, null)).status).toBe(200);
  expect(await get()).toMatchObject({ plan: "trial-first-day", limit: 3_000_000, used: 5 });
});

test.each([{ official: true }, { trial: true }, {}])("keeps the monthly quota unless both official trial flags are enabled (%j)", async flags => {
  const f = await fixture({ ...flags, quota: 5 });
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ plan: "monthly", limit: 5, used: 0, remaining: 5 });
  const response = await f.chat();
  expect(response.status).toBe(200);
  await response.text();
  expect((await f.chat()).status).toBe(429);
});

test("charges an official stream to the period when it started, including when the client opts out of usage", async () => {
  let upstream!: ServerResponse;
  const f = await fixture({ official: true, trial: true, upstream(res) {
    upstream = res;
    res.writeHead(200, { "Content-Type": "text/event-stream" }).write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
  } });
  f.advance(day - 1);
  const response = await f.chat(f.instance, { ...payload, stream: true, stream_options: { include_usage: false, vendor: "keep" } });
  expect(response.status).toBe(200);
  expect(JSON.parse(f.calls[0]!.raw).stream_options).toEqual({ include_usage: true, vendor: "keep" });
  f.advance(1);
  upstream.end('data: {"usage":{"input_tokens":1,"output_tokens":2}}\n\n');
  await response.text();
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ plan: "trial-daily", used: 0 });
  f.advance(-1);
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ plan: "trial-first-day", used: 3 });
});

test("advances through consecutive stage windows and enforces a finite quota without a reset", async () => {
  const f = await fixture();
  const plan = f.accounts.createPlan({ name: "分阶段", stages: [
    { hours: 0.5, window: "stage", limit: 5 },
    { hours: 1.5, window: "stage", limit: 5 },
    { hours: null, window: "stage", limit: 0 },
  ] });
  f.accounts.patchSettings({ defaultPlanId: plan.id });
  const get = async () => (await f.account(quotaPath)).json();
  expect(await get()).toMatchObject({ plan: "stage", planId: plan.id, stageLabel: "第 1 阶段", resetsAt: registeredAt + 1_800_000 });
  const first = await f.chat();
  expect(first.status).toBe(200);
  await first.text();
  f.advance(1_800_000 - 1);
  expect((await f.chat()).status).toBe(429);
  f.advance(1);
  expect(await get()).toMatchObject({ plan: "stage", stageLabel: "第 2 阶段", used: 0, resetsAt: registeredAt + 7_200_000 });
  const second = await f.chat();
  expect(second.status).toBe(200);
  await second.text();
  expect(await get()).toMatchObject({ used: 5, remaining: 0 });
  f.advance(5_400_000);
  expect(await get()).toMatchObject({ stageLabel: "第 3 阶段", used: 0, limit: 0, resetsAt: null });
  const denied = await f.chat();
  expect(denied.status).toBe(429);
  expect(await denied.json()).toMatchObject({ error: { code: "quota_exceeded",
    message: expect.stringMatching(/没有自动重置时间.*设置 → 模型/) } });
  expect(f.calls).toHaveLength(2);
});

test.each([
  { zone: "America/New_York", start: "2027-03-14T05:00:00Z", reset: "2027-03-15T04:00:00Z" },
  { zone: "America/New_York", start: "2027-11-07T04:00:00Z", reset: "2027-11-08T05:00:00Z" },
  { zone: "America/Sao_Paulo", start: "2018-11-03T03:00:00Z", reset: "2018-11-04T03:00:00Z" },
])("finds the next local day through DST in $zone ($start)", async ({ zone, start, reset }) => {
  const f = await fixture({ timeZone: zone, createdAt: start });
  const plan = f.accounts.createPlan({ name: "每日", stages: [{ hours: null, window: "day", limit: 5 }] });
  f.accounts.patchSettings({ defaultPlanId: plan.id });
  const response = await f.chat();
  expect(response.status).toBe(200);
  await response.text();
  f.travelTo(new Date(Date.parse(reset) - 1).toISOString());
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ plan: "daily", remaining: 0, resetsAt: Date.parse(reset), timeZone: zone });
  f.advance(1);
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ used: 0, remaining: 5 });
});

test("streams each chunk before upstream closes, adds usage opt-in, and records the last usage event", async () => {
  const first = 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\r\n\r\n';
  const final = 'data: {"choices":[],\r\ndata: "usage":{"prompt_tokens":4,"completion_tokens":6}}\r\n\r\ndata: [DONE]\n\n';
  let upstream!: ServerResponse;
  const f = await fixture({ upstream(res) {
    upstream = res;
    res.writeHead(200, { "Content-Type": "text/event-stream" }).write(first);
  } });
  const input = '{ "model": "hub/task", "max_tokens": 7, "stream": true, "seed": 9223372036854775807 }\n';
  const response = await f.chat(f.instance, input);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('"model":"hub/task"');
  const split = final.indexOf("\r\n") + 1;
  upstream.write(final.slice(0, split));

  upstream.end(final.slice(split));
  let rest = "";
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    rest += new TextDecoder().decode(next.value);
  }
  expect(rest).toContain('"prompt_tokens":4');
  expect(rest).toContain("data: [DONE]");
  expect(f.calls[0]!.raw).toContain('"seed":9223372036854775807');
  expect(JSON.parse(f.calls[0]!.raw)).toMatchObject({ model: "plan/task", stream_options: { include_usage: true } });
  expect(await (await f.account()).json()).toMatchObject({ usage: { requests: 1, inputTokens: 4, outputTokens: 6 } });
});

test("aborts the upstream on disconnect and preserves client-provided stream_options", async () => {
  let abort!: Promise<unknown>;
  const f = await fixture({ upstream(res) {
    abort = once(res, "close");
    res.writeHead(200, { "Content-Type": "text/event-stream" }).write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
  } });
  const controller = new AbortController();
  const input = { ...payload, stream: true, stream_options: { include_usage: false, vendor: "keep" } };
  const response = await f.chat(f.instance, input, controller.signal);
  expect((await response.body!.getReader().read()).done).toBe(false);
  controller.abort();
  await abort;
  expect(JSON.parse(f.calls[0]!.raw)).toEqual({ ...input, model: "plan/task" });
  expect(await (await f.account()).json()).toMatchObject({ usage: { requests: 1, inputTokens: 0, outputTokens: 0 } });
});

test("validates and encrypts own keys, rewrites the model, and returns to plan on deletion", async () => {
  const key = "private-user-key-1234";
  const ownFetch = vi.fn<ModelFetch>((url, init) => {
    if (url.pathname === "/invalid/models") return Promise.resolve(new Response(null, { status: 401 }));
    if (url.pathname === "/catalog/models") return Promise.resolve(Response.json({ data: [{ id: "own/model" }] }));
    return fetch(url, init);
  });
  const f = await fixture({ official: true, trial: true, quota: 0, ownFetch });
  const memberPatch = "/gateway/admin/users/" + f.member.user.id;
  const blocked = f.accounts.createPlan({ name: "暂停", stages: [{ hours: null, window: "month", limit: 0 }] });
  expect((await f.account(memberPatch, f.admin.token, "PATCH", { planId: blocked.id })).status).toBe(200);
  expect((await f.account(settingsPath, "", "PUT", {})).status).toBe(401);
  expect((await f.account(settingsPath, "", "DELETE")).status).toBe(401);
  const save = (baseUrl: string, model = "own/model") => f.account(settingsPath, f.member.token, "PUT", { baseUrl, model, apiKey: key });
  expect((await save("file:///tmp")).status).toBe(400);
  expect((await save(f.upstream, " ")).status).toBe(400);
  const invalid = await save(f.upstream + "/invalid");
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: expect.stringContaining("拒绝了 API key") });
  expect((await save(f.upstream + "/catalog")).status).toBe(200);
  expect(f.calls).toHaveLength(0);
  const response = await save(f.upstream + "/provider/");
  expect(response.status).toBe(200);
  const saved = await response.json();
  expect(saved).toMatchObject({ mode: "own", own: { baseUrl: f.upstream + "/provider", model: "own/model", keyHint: "1234" }, quota: 0 });
  expect(JSON.stringify(saved)).not.toContain(key);
  expect(f.calls.map(call => call.url)).toEqual(["/provider/models", "/provider/chat/completions"]);
  expect(JSON.parse(f.calls[1]!.raw)).toMatchObject({ model: "own/model", max_tokens: 1 });
  const db = new DatabaseSync(f.path, { readOnly: true });
  try {
    expect(db.prepare("SELECT keyHint, encryptedKey FROM ownModels").get()).toMatchObject({ keyHint: "1234", encryptedKey: expect.any(String) });
    expect((await readFile(f.path)).includes(Buffer.from(key))).toBe(false);
  } finally { db.close(); }
  expect(await (await f.models(f.instance)).json()).toEqual({ object: "list", data: [{ ...planModels.data[0], id: "own/model" }, ...aliases.data] });
  const planHeaders = { Authorization: "Bearer " + f.instance, "X-Alter-Model-Source": "plan" };
  expect(await (await fetch(f.base + modelsPath, { headers: planHeaders })).json()).toEqual(aliases);
  expect((await fetch(f.base + chatPath, { method: "POST", headers: { ...planHeaders, "Content-Type": "application/json" },
    body: JSON.stringify(payload) })).status).toBe(429);
  expect((await f.chat()).status).toBe(429);
  const raw = JSON.stringify({ ...payload, model: "own/model" }).replace(/}$/, ',"seed":9223372036854775807}');
  const chat = await f.chat(f.instance, raw);
  expect(chat.status).toBe(200);
  await chat.text();
  expect(f.calls[2]).toMatchObject({ url: "/provider/chat/completions", headers: { authorization: "Bearer " + key } });
  expect(f.calls[2]!.raw).toBe(raw);
  expect(await (await f.account()).json()).toMatchObject({ usage: { requests: 1, byModel: [{ model: "hub/own", inputTokens: 2, outputTokens: 3 }] } });
  expect(await (await f.account(settingsPath, f.member.token, "DELETE")).json()).toMatchObject({ mode: "plan", own: null, quota: 0 });
  expect(await (await f.models(f.instance)).json()).toEqual(aliases);
  expect((await f.chat()).status).toBe(429);
  expect((await f.account(memberPatch, f.admin.token, "PATCH", { planId: null })).status).toBe(200);
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ plan: "trial-first-day", used: 0 });
});

test("user-configured upstreams cannot connect to loopback or private DNS answers", async () => {
  const f = await fixture();
  for (const baseUrl of [f.upstream, f.upstream.replace("127.0.0.1", "localhost"), "http://[::ffff:127.0.0.1]"]) {
    const response = await f.account(settingsPath, f.member.token, "PUT", { baseUrl, apiKey: "private-user-key", model: "own/model" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "模型供应商地址必须指向公网" });
  }
  expect(f.calls).toHaveLength(0);
});

test("fake-ip ranges parse IPv4 and IPv6 CIDRs and reject junk", async () => {
  const { fakeIpRanges } = await import("../src/model-upstream.ts");
  const list = fakeIpRanges("198.18.0.0/15, fdfe:dcba:9876::/64");
  expect(list.check("198.18.1.64", "ipv4")).toBe(true);
  expect(list.check("fdfe:dcba:9876::13f", "ipv6")).toBe(true);
  expect(list.check("10.0.0.1", "ipv4")).toBe(false);
  expect(fakeIpRanges(undefined).check("198.18.1.64", "ipv4")).toBe(false);
  expect(() => fakeIpRanges("198.18.0.0")).toThrow("ALTER_FAKE_IP_RANGES");
});

test("uses the plan quota and records usage for authenticated Brain credentials", async () => {
  const f = await fixture({ quota: 5 });
  const { randomBytes } = await import("node:crypto");
  const token = `brain.${f.member.user.id}.${randomBytes(32).toString("base64url")}`;
  f.accounts.setLocalBrain(f.member.user.id, token, "encrypted");
  expect((await f.models(token + "x")).status).toBe(401);
  expect((await f.models(f.instance)).status).toBe(401);
  expect(await (await f.models(token)).json()).toEqual(aliases);
  const chat = await f.chat(token);
  expect(chat.status).toBe(200);
  await chat.text();
  expect(f.calls.at(-1)?.headers.authorization).toBe("Bearer " + planKey);
  expect((await f.chat(token)).status).toBe(429);
  {
    using db = new DatabaseSync(f.path, { readOnly: true });
    expect(db.prepare("SELECT source, requests, inputTokens, outputTokens FROM modelUsage").get())
      .toEqual({ source: "brain", requests: 1, inputTokens: 2, outputTokens: 3 });
  }
  f.accounts.cancelBrainSetup(f.member.user.id);
  expect((await f.models(token)).status).toBe(401);
});

test("keeps routing private across fallback, direct requests, metadata, old usage and errors", async () => {
  const f = await fixture({ upstream(res, raw) {
    const { model } = JSON.parse(raw);
    if (model === "plan/main") return res.writeHead(503).end("plan/main");
    if (model === "plan/task") return res.writeHead(400).end("plan/task bad request");
    res.writeHead(200, { "Content-Type": "application/json; vendor=plan/shared" }).end(JSON.stringify({
      id: model, provider: model, model, system_fingerprint: model,
      choices: [{ message: { role: "assistant", content: "ok", provider: model }, model }],
      usage: { prompt_tokens: 2, completion_tokens: 1, provider: model },
    }));
  } });
  for (const model of ["plan/task", "plan/shared", "anything", "hub/unknown"]) {
    const response = await f.chat(f.instance, { model });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(model);
  }
  expect(f.calls).toHaveLength(0);
  const result = await f.chat(f.instance, { ...payload, model: "hub/main", models: ["plan/shared"], provider: "other" });
  expect(result.headers.get("content-type")).toBe("application/json");
  const data = await result.json();
  expect(data).toMatchObject({ model: "hub/main", choices: [{ message: { content: "ok" } }] });
  expect(JSON.stringify(data)).not.toContain("plan/");
  expect(f.calls.map(call => JSON.parse(call.raw).model)).toEqual(["plan/main", "plan/shared"]);
  expect(JSON.parse(f.calls[0]!.raw)).not.toHaveProperty("models");
  f.accounts.addModelUsage(f.member.user.id, "2026-12", "plan/retired", "instance", 1);
  const settings = await (await f.account()).json();
  expect(JSON.stringify(settings)).not.toContain("plan/");
  expect(settings.usage).toMatchObject({ requests: 2, inputTokens: 2, outputTokens: 1 });
  const bad = await f.chat();
  expect(bad.status).toBe(400);
  expect(await bad.text()).not.toContain("plan/");
  expect(f.calls).toHaveLength(3);
});

test("discards SSE metadata and retries pre-output errors without exposing the chain", async () => {
  const f = await fixture({ upstream(res, raw) {
    const { model } = JSON.parse(raw);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": plan/comment\r\nid: plan/id\r\n");
    res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    if (model === "plan/main") return res.end('data: {"error":{"message":"plan/main"}}\n\n');
    res.write('data: {"model":"plan/');
    res.end('shared","provider":"plan","choices":[{"delta":{"content":"你好","provider":"plan"}}]}\r\n\r\ndata: [DONE]\n\n');
  } });
  const reply = await f.chat(f.instance, { ...payload, model: "hub/main", stream: true });
  const text = await reply.text();
  expect(text).toContain("hub/main");
  expect(text).toContain("你好");
  expect(text).not.toContain("plan");
  expect(f.calls).toHaveLength(2);
});

test("a paired pool can mix the account key and a plan alias without charging own tokens", async () => {
  const f = await fixture({ quota: 5, ownFetch: (url, init) => fetch(url, init), upstream(res) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 2, completion_tokens: 3 },
    }));
  } });
  const { brainEnv } = await import("../src/instances.ts");
  const { createGatewayModels, gatewayConfig } = await import("@alter/core");
  const env = brainEnv({ ALTER_MAIN_MODEL: "plan/main,plan/shared", ALTER_TASK_MODEL: "plan/task" }, f.member.user, f.base);
  expect(JSON.stringify(env)).not.toContain("plan/");
  const dir = await mkdtemp(join(tmpdir(), "alter-paired-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = gatewayConfig({ ...env, ALTER_LLM_API_KEY: f.instance, ALTER_DATA_DIR: dir });
  const { pool } = await createGatewayModels(config, { fetch: async () => new Response(null, { status: 503 }) });
  const main = { provider: "env", model: "hub/main" };
  const mine = { provider: "env", model: "own/model" };
  expect(pool.view().chains.main).toEqual([main]);
  expect((await f.account(settingsPath, f.member.token, "PUT", {
    baseUrl: f.upstream + "/provider", model: mine.model, apiKey: "offline-key",
  })).status).toBe(200);
  await pool.refreshAliases();
  const ownRef = { ...mine, thinking: "high" };
  expect(pool.setChains({ main: [ownRef, { ...main, thinking: "low" }], task: [main, mine] }).main).toEqual([ownRef, main]);
  const models = pool.view().providers[0]!.models;
  expect(models.find(m => m.id === mine.model)?.thinkingLocked).toBeUndefined();
  expect(models.find(m => m.id === main.model)).toMatchObject({ thinkingLocked: true, capabilities: { thinkingLevelMap: null } });
  await pool.test("env", { model: mine.model });
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ used: 0, remaining: 5 });
  await pool.test("env", { model: main.model });
  expect(await (await f.account(quotaPath)).json()).toMatchObject({ used: 5, remaining: 0 });
  expect(f.calls.slice(-2).map(call => JSON.parse(call.raw).model)).toEqual(["own/model", "plan/main"]);
});

test("returns one retryable error when the entire private chain is unavailable", async () => {
  const f = await fixture({ upstream(res, raw) {
    res.writeHead(429).end("private error " + JSON.parse(raw).model);
  } });
  const response = await f.chat(f.instance, { ...payload, model: "hub/main" });
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("plan/");
  expect(f.calls.map(call => JSON.parse(call.raw).model)).toEqual(["plan/main", "plan/shared"]);
  expect((await (await f.account()).json()).usage.requests).toBe(1);
});

const imageMessages = [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }];

test("learns image rejection per member without retrying as text or exposing upstream errors", async () => {
  const f = await fixture({ upstream(res) {
    res.writeHead(422).end("plan/main does not support images");
  } });
  const input = { model: "hub/main", messages: imageMessages };
  const reply = await f.chat(f.instance, input);
  expect(reply.status).toBe(502);
  expect(await reply.text()).not.toContain("plan/");
  expect((await f.chat(f.instance, input)).status).toBe(502);
  expect(f.calls.map(c => JSON.parse(c.raw).messages)).toEqual([imageMessages, imageMessages]);
  expect((await (await f.models(f.instance)).json()).data[1].input).toEqual(["text"]);
});

test("refreshes live alias capabilities, skips text-only fallbacks and ignores thinking overrides", async () => {
  const main = "wbcn/minimax-m4,qwenwork/glm-5.4,wbcn/glm-5.3,gpt-4o";
  const f = await fixture({ main, upstream(res, raw) {
    const { model, stream } = JSON.parse(raw);
    if (model === "wbcn/minimax-m4") return res.writeHead(503).end(model);
    if (stream) return res.writeHead(200, { "Content-Type": "text/event-stream" })
      .end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    res.end('{"choices":[{"message":{"content":"ok"}}]}');
  } });
  const { brainEnv } = await import("../src/instances.ts");
  const { createGatewayModels, gatewayConfig } = await import("@alter/core");
  const dir = await mkdtemp(join(tmpdir(), "alter-live-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const env = brainEnv({ ALTER_MAIN_MODEL: main }, f.member.user, f.base);
  const app = await createGatewayModels(gatewayConfig({ ...env, ALTER_LLM_API_KEY: f.instance, ALTER_DATA_DIR: dir }),
    { fetch: async () => new Response(null, { status: 503 }) });
  const caps = () => app.pool.view().providers[0]!.models.find(m => m.id === "hub/main")!.capabilities;
  expect(caps().input).toContain("image");
  const reply = await f.chat(f.instance, { model: "hub/main", messages: imageMessages, max_tokens: 32768, reasoning_effort: "high", thinking: true });
  expect(reply.status).toBe(200);
  expect(f.calls.map(c => JSON.parse(c.raw))).toEqual([
    { model: "wbcn/minimax-m4", messages: imageMessages, max_tokens: 32768 },
    { model: "gpt-4o", messages: imageMessages, max_tokens: 16384 },
  ]);
  const invoke = () => app.models.completeSimple(app.models.getModel("alter-main", "chain")!,
    { messages: [{ role: "user", content: "hi", timestamp: 1 }] });
  expect((await invoke()).stopReason).toBe("stop");
  expect(caps().input).toEqual(["text"]);
  expect(JSON.parse(f.calls.at(-1)!.raw).model).toBe("qwenwork/glm-5.4");
  await app.models.completeSimple(app.models.getModel("alter-main", "chain")!, {
    messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }], timestamp: 2 }],
  });
  expect(JSON.parse(f.calls.at(-1)!.raw)).toMatchObject({ model: "gpt-4o", messages: imageMessages });
  f.advance(30_000);
  await invoke();
  expect(caps().input).toContain("image");
  expect(JSON.stringify(app.pool.view())).not.toContain("wbcn/");
  await f.chat(f.admin.user.id + ".valid", { ...payload, model: "gpt-4o", reasoning_effort: "high" });
  expect(JSON.parse(f.calls.at(-1)!.raw).reasoning_effort).toBe("high");
});

test("ASR accepts only Brain credentials and fails closed without Hub configuration", async () => {
  const { base, instance, admin } = await fixture();
  const post = (token: string) => fetch(base + "/gateway/llm/v1/audio/transcriptions",
    { method: "POST", headers: { authorization: "Bearer " + token, "Content-Type": "audio/wav" }, body: "test" });
  expect((await post(admin.user.id + ".valid")).status).toBe(403);
  expect((await post(instance)).status).toBe(503);
});

async function speechFixture(handler: (res: ServerResponse, raw: string) => void) {
  const f = await fixture({ quota: 7, upstream: handler });
  Object.assign(f.env, {
    ALTER_ASR_URL: "https://fake.invalid/compatible-mode/v1/", ALTER_ASR_MODEL: "asr-private", ALTER_ASR_API_KEY: "recognize",
    ALTER_TTS_URL: "https://fake.invalid/v1", ALTER_TTS_MODEL: "tts-private", ALTER_TTS_API_KEY: "synthesize", ALTER_TTS_VOICE: "冰糖",
  });
  const original = fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
    original(url instanceof URL && url.hostname === "fake.invalid" ? f.upstream + url.pathname : url, init));
  cleanups.push(() => spy.mockRestore());
  const post = (body: string | Uint8Array<ArrayBuffer>, token = f.instance) => {
    const tts = typeof body === "string";
    return fetch(f.base + "/gateway/llm/v1/audio/" + (tts ? "speech" : "transcriptions"), { method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": tts ? "application/json" : "audio/wav" }, body });
  };
  return { ...f, post };
}

const wav = Buffer.from("524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100", "hex");

test("speech ASR retries a transient failure, hides annotations and charges the plan once", async () => {
  let attempts = 0;
  const f = await speechFixture(res => {
    if (++attempts === 1) return res.writeHead(503).end("private failure");
    res.end(JSON.stringify({ choices: [{ message: { content: "你好", annotations: ["private"] } }],
      usage: { prompt_tokens: 6, completion_tokens: 1 } }));
  });
  const answer = await f.post(wav);
  expect(answer.headers.get("x-alter-speech-usage")).toBe("6,1");
  expect(await answer.json()).toEqual({ text: "你好" });
  expect(f.calls).toHaveLength(2);
  expect(f.calls[1]).toMatchObject({ url: "/compatible-mode/v1/chat/completions", headers: { authorization: "Bearer recognize" } });
  expect(JSON.parse(f.calls[1]!.raw)).toEqual({ model: "asr-private", stream: false, messages: [
    { role: "user", content: [{ type: "input_audio", input_audio: { data: "data:audio/wav;base64," + wav.toString("base64") } }] },
  ] });
  expect(await (await f.account()).json()).toMatchObject({ allowance: { remaining: 0 }, usage: { byModel: [
    { model: "hub/asr", requests: 1, inputTokens: 6, outputTokens: 1 },
  ] } });
  expect((await f.post(wav)).status).toBe(429);
  expect((await f.post('{"text":"你好"}')).status).toBe(429);
  expect(f.calls).toHaveLength(2);
});

test("speech TTS returns WAV and streams PCM before completion with independent credentials", async () => {
  let finish!: () => void;
  const f = await speechFixture((res, raw) => {
    if (!JSON.parse(raw).stream) return res.end(JSON.stringify({ choices: [{ message: { audio: { data: wav.toString("base64") } } }] }));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const event = (data: string) => 'data: {"choices":[{"delta":{"audio":{"data":"' + data + '"}}}]}\r\n\r\n';
    res.write(event("AQI=") + "dat");
    finish = () => res.end(event("AwQ=").slice(3) + 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  });
  const local = localSpeechToken(secret);
  expect((await f.models(local)).status).toBe(401);
  expect((await f.post('{"text":"你好"}', f.admin.user.id + ".valid")).status).toBe(403);
  const reply = await f.post('{"text":"你好","style":"轻声"}', local);
  expect(reply.headers.get("content-type")).toBe("audio/wav");
  expect(Buffer.from(await reply.arrayBuffer())).toEqual(wav);
  expect(f.calls[0]).toMatchObject({ url: "/v1/chat/completions", headers: { "api-key": "synthesize" } });
  expect(f.calls[0]!.headers.authorization).toBeUndefined();
  expect(await (await f.account(settingsPath, f.admin.token)).json()).toMatchObject({ usage: { byModel: [
    { model: "hub/tts", requests: 1, inputTokens: 4, outputTokens: 0 },
  ] } });
  expect(JSON.parse(f.calls[0]!.raw)).toEqual({ model: "tts-private", stream: false, audio: { voice: "冰糖", format: "wav" },
    messages: [{ role: "user", content: "轻声" }, { role: "assistant", content: "你好" }] });
  const stream = await new Promise<IncomingMessage>((resolve, reject) => {
    request(f.base + "/gateway/llm/v1/audio/speech", { method: "POST", headers: {
      authorization: "Bearer " + f.instance, "content-type": "application/json", te: "trailers", connection: "TE, close",
    } }, resolve).on("error", reject).end('{"text":"你好","stream":true}');
  });
  expect(stream.headers["content-type"]).toContain("audio/pcm");
  expect(JSON.parse(f.calls[1]!.raw).audio.format).toBe("pcm16");
  const reader = stream.iterator();
  expect((await reader.next()).value).toEqual(Buffer.from([1, 2]));
  finish();
  expect((await reader.next()).value).toEqual(Buffer.from([3, 4]));
  expect((await reader.next()).done).toBe(true);
  expect(stream.trailers["x-alter-speech-usage"]).toBe("1,2");
  expect(await (await f.account()).json()).toMatchObject({ usage: { byModel: [
    { model: "hub/tts", requests: 1, inputTokens: 1, outputTokens: 2 },
  ] } });
});

test("realtime speech leaves the retry budget to the plugin", async () => {
  const f = await speechFixture(res => { res.writeHead(503).end(); });
  const response = await fetch(f.base + "/gateway/llm/v1/audio/transcriptions", {
    method: "POST", body: wav,
    headers: { authorization: "Bearer " + f.instance, "content-type": "audio/wav", "x-alter-realtime": "1" },
  });
  expect(response.status).toBe(502);
  expect(f.calls).toHaveLength(1);
});
