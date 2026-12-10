import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { openAccounts } from "../src/accounts.ts";
import { manageInstances } from "../src/instances.ts";
import { instanceModelToken } from "../src/model-credentials.ts";
import type { ModelFetch } from "../src/model-upstream.ts";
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
const payload = { model: "plan/task", messages: [{ role: "user", content: "你好" }], max_tokens: 7 };

async function fixture(options: {
  quota?: number; ownFetch?: ModelFetch; upstream?: (res: ServerResponse, raw: string) => void;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "alter-model-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "accounts.sqlite");
  let now = Date.parse("2026-11-30T16:05:00Z"), checks = 0;
  const validNodes = new Set(["admin.valid"]);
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
  const env = { ALTER_LLM_BASE_URL: upstream, ALTER_LLM_API_KEY: planKey, ALTER_TZ: "Asia/Shanghai",
    ALTER_TASK_MODEL: "plan/task,plan/shared,plan/task", ALTER_MAIN_MODEL: "plan/main,plan/shared" };
  const accounts = await openAccounts(path, 4700, "admin", "password", [], options.quota ?? null);
  cleanups.push(accounts.close);
  const admin = await accounts.login("admin", "password");
  accounts.setMode(admin.token, { mode: "multi", acceptDisclaimer: true });
  await accounts.register({ username: "roommate", password: "password", invite: accounts.invite(admin.user.id).code });
  {
    using db = new DatabaseSync(path);
    db.prepare("UPDATE users SET brain='cloud',port=4700 WHERE username=?").run("roommate");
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
  return { accounts, account, admin, member, instance, chat, models, path, base, calls, upstream, validNodes,
    checks: () => checks, advance: (ms: number) => { now += ms; } };
}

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
  expect(await (await f.models(f.instance)).json()).toEqual(planModels);
  expect(f.checks()).toBe(0);
  const concurrent = await Promise.all([f.models("admin.valid"), f.models("admin.valid")]);
  for (const response of concurrent) expect(await response.json()).toEqual(planModels);
  expect(f.checks()).toBe(1);
  expect((await f.models("admin.wrong")).status).toBe(401);
  f.validNodes.delete("admin.valid");
  f.validNodes.add("admin.wrong");
  f.advance(59_999);
  expect((await f.models("admin.wrong")).status).toBe(401);
  expect((await f.models("admin.valid")).status).toBe(200);
  expect(f.checks()).toBe(2);
  f.advance(1);
  expect((await f.models("admin.valid")).status).toBe(401);
  expect((await f.models("admin.wrong")).status).toBe(200);
  expect(f.checks()).toBe(4);
});

test("forwards plan requests and errors verbatim, attributes month and source, and enforces quota only for ordinary plan accounts", async () => {
  const f = await fixture({ quota: 5, upstream(res, raw) {
    if (JSON.parse(raw).model === "plan/error") return res.writeHead(418, { "Content-Type": "text/plain" }).end("upstream error\n");
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"usage":{"prompt_tokens":2,"completion_tokens":3}}');
  } });
  const first = await f.chat();
  expect(first.status).toBe(200);
  await first.text();
  expect(f.calls[0]).toMatchObject({ method: "POST", url: "/v1/chat/completions", raw: JSON.stringify(payload),
    headers: { authorization: "Bearer " + planKey, accept: "application/json", "content-type": "application/json" } });
  expect(f.calls[0]!.headers).not.toHaveProperty("cookie");
  expect(f.calls[0]!.headers).not.toHaveProperty("x-client-test");
  const denied = await f.chat();
  expect(denied.status).toBe(429);
  expect(await denied.json()).toEqual({ error: { message: "本月模型额度已用完（已用 5 / 额度 5 tokens）。请联系管理员提高额度，或在账号设置里填写自己的模型 key。",
    type: "quota_exceeded", code: "quota_exceeded" } });
  expect(f.calls).toHaveLength(1);
  const adminPatch = "/gateway/admin/users/" + f.admin.user.id;
  expect((await f.account(adminPatch, f.admin.token, "PATCH", { tokenQuota: 0 })).status).toBe(200);
  const error = await f.chat("admin.valid", { ...payload, model: "plan/error" });
  expect(error.status).toBe(418);
  expect(error.headers.get("content-type")).toBe("text/plain");
  expect(await error.text()).toBe("upstream error\n");
  const row = { requests: 1, inputTokens: 2, outputTokens: 3 };
  expect(await (await f.account()).json()).toEqual({ mode: "plan", own: null, quota: 5,
    usage: { month: "2026-12", ...row, byModel: [{ model: "plan/task", ...row }] } });
  const adminUsage = "/gateway/admin/usage";
  expect((await f.account(adminUsage)).status).toBe(403);
  expect((await f.account(adminUsage, "")).status).toBe(401);
  expect(await (await f.account(adminUsage, f.admin.token)).json()).toEqual({ month: "2026-12", users: [
    { id: f.admin.user.id, username: "admin", role: "admin", mode: "plan", quota: 0, requests: 1, inputTokens: 0, outputTokens: 0 },
    { id: f.member.user.id, username: "roommate", role: "user", mode: "plan", quota: 5, ...row },
  ] });
  const db = new DatabaseSync(f.path, { readOnly: true });
  try {
    expect(db.prepare("SELECT source, model FROM modelUsage ORDER BY source").all()).toEqual([
      { source: "instance", model: "plan/task" }, { source: "node", model: "plan/error" },
    ]);
  } finally { db.close(); }
  const memberPatch = "/gateway/admin/users/" + f.member.user.id;
  for (const tokenQuota of [-1, 0.5, "12"]) expect((await f.account(memberPatch, f.admin.token, "PATCH", { tokenQuota })).status).toBe(400);
  expect((await f.account(memberPatch, f.admin.token, "PATCH", { tokenQuota: null })).status).toBe(200);
  expect(await (await f.account()).json()).toMatchObject({ quota: null });
  f.advance(31 * 24 * 60 * 60_000);
  expect(await (await f.account()).json()).toMatchObject({ usage: { month: "2027-01", requests: 0 } });
});

test("streams each chunk before upstream closes, adds usage opt-in, and records the last usage event", async () => {
  const first = 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\r\n\r\n';
  const final = 'data: {"choices":[],\r\ndata: "usage":{"prompt_tokens":4,"completion_tokens":6}}\r\n\r\ndata: [DONE]\n\n';
  let upstream!: ServerResponse;
  const f = await fixture({ upstream(res) {
    upstream = res;
    res.writeHead(200, { "Content-Type": "text/event-stream" }).write(first);
  } });
  const input = '{ "model": "plan/task", "max_tokens": 7, "stream": true, "seed": 9223372036854775807 }\n';
  const response = await f.chat(f.instance, input);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
  const split = final.indexOf("\r\n") + 1;
  upstream.write(final.slice(0, split));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(final.slice(0, split));
  upstream.end(final.slice(split));
  let rest = "";
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    rest += new TextDecoder().decode(next.value);
  }
  expect(rest).toBe(final.slice(split));
  expect(f.calls[0]!.raw).toBe(input.replace("}", ',"stream_options":{"include_usage":true}}'));
  expect(await (await f.account()).json()).toMatchObject({ usage: { requests: 1, inputTokens: 4, outputTokens: 6 } });
});

test("aborts the upstream on disconnect and preserves client-provided stream_options", async () => {
  let abort!: Promise<unknown>;
  const f = await fixture({ upstream(res) {
    abort = once(res, "close");
    res.writeHead(200, { "Content-Type": "text/event-stream" }).write("data: first\n\n");
  } });
  const controller = new AbortController();
  const input = { ...payload, stream: true, stream_options: { include_usage: false, vendor: "keep" } };
  const response = await f.chat(f.instance, input, controller.signal);
  expect((await response.body!.getReader().read()).done).toBe(false);
  controller.abort();
  await abort;
  expect(JSON.parse(f.calls[0]!.raw)).toEqual(input);
  expect(await (await f.account()).json()).toMatchObject({ usage: { requests: 1, inputTokens: 0, outputTokens: 0 } });
});

test("validates and encrypts own keys, rewrites the model, and returns to plan on deletion", async () => {
  const key = "private-user-key-1234";
  const ownFetch = vi.fn<ModelFetch>((url, init) => {
    if (url.pathname === "/invalid/models") return Promise.resolve(new Response(null, { status: 401 }));
    if (url.pathname === "/catalog/models") return Promise.resolve(Response.json({ data: [{ id: "own/model" }] }));
    return fetch(url, init);
  });
  const f = await fixture({ quota: 0, ownFetch });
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
  expect(await (await f.models(f.instance)).json()).toEqual({ object: "list", data: [{ ...planModels.data[0], id: "own/model" }] });
  const raw = JSON.stringify(payload).replace(/}$/, ',"seed":9223372036854775807}');
  const chat = await f.chat(f.instance, raw);
  expect(chat.status).toBe(200);
  await chat.text();
  expect(f.calls[2]).toMatchObject({ url: "/provider/chat/completions", headers: { authorization: "Bearer " + key } });
  expect(f.calls[2]!.raw).toBe(raw.replace('"plan/task"', '"own/model"'));
  expect(await (await f.account()).json()).toMatchObject({ usage: { requests: 1, byModel: [{ model: "own/model", inputTokens: 2, outputTokens: 3 }] } });
  expect(await (await f.account(settingsPath, f.member.token, "DELETE")).json()).toMatchObject({ mode: "plan", own: null, quota: 0 });
  expect(await (await f.models(f.instance)).json()).toEqual(planModels);
  expect((await f.chat()).status).toBe(429);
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
  expect(await (await f.models(token)).json()).toEqual(planModels);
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
