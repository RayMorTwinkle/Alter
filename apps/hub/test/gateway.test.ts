import { fork } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { json as readJson } from "node:stream/consumers";
import { createGatewayModels, gatewayConfig, openAlter, openNodeSqliteStorage } from "@alter/core";
import { attachmentUploadPath, connectPath, nodeModelPath, protocolVersion, protocolVersionHeader, type Hello } from "@alter/node-protocol";
import { brainOfflineCloseCode, nodeAuthenticatedHeader, parseBrainClose } from "@alter/node-protocol";
import { unpackBrainArchive } from "@alter/node-protocol/brain-archive";
import { relayClient, relayMaxPayload } from "@alter/node-protocol/relay";
import { WebSocket as RelayWebSocket, WebSocketServer } from "ws";
import { afterEach, expect, test, vi } from "vitest";
import { fakeGateway, say } from "../../../packages/core/test/fixtures/gateway.ts";
import { createPluginRegistry, createWebServer } from "../../brain/src/server.ts";
import { type User, openAccounts } from "../src/accounts.ts";
import { manageInstances } from "../src/instances.ts";
import { openGateway } from "../src/main.ts";
import { gatewayServer } from "../src/server.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "alter-gw-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}
async function unusedPort() {
  const s = createServer(), p = await listen(s);
  await new Promise<void>(resolve => s.close(() => resolve()));
  return p;
}
// Account ports are consecutive. Ephemeral port + 1 can be the gateway client's
// own source port by the time the second instance starts.
async function twoInstancePorts() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const base = randomInt(16000, 30000);
    const probes = [createServer(), createServer()];
    try {
      for (const [i, probe] of probes.entries()) {
        probe.listen(base + i, "127.0.0.1");
        await once(probe, "listening");
      }
      return base;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    } finally {
      await Promise.all(probes.filter(s => s.listening).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    }
  }
  throw new Error("Could not find two free instance ports");
}
async function adminServer() {
  const s = createServer((_, res) => res.end('{"rss":123}'));
  const port = await listen(s);
  cleanup.push(() => new Promise<void>(resolve => { s.close(() => resolve()); s.closeAllConnections(); }));
  return port;
}
function client(port: number) {
  const base = "http://127.0.0.1:" + port;
  function call(path: string, method = "GET", value?: unknown, cookie = "", extra = {}) {
    return fetch(base + path, { method, headers: { cookie, "Content-Type": "application/json", ...extra }, body: JSON.stringify(value) });
  }
  async function login(username: string, password: string) {
    const res = await call("/gateway/login", "POST", { username, password }, "", { "X-Forwarded-Proto": "https" });
    expect(res.status).toBe(200);
    const header = res.headers.get("set-cookie")!;
    expect(header).toMatch(new RegExp(`^alter_gw_${port}=.*HttpOnly.*SameSite=Lax.*Max-Age=31536000; Secure$`));
    return header.split(";")[0]!;
  }
  async function register(admin: string, username: string) {
    const invitation = await call("/gateway/admin/invites", "POST", {}, admin);
    expect(invitation.status).toBe(201);
    const response = await call("/gateway/register", "POST", { username, password: "password", invite: (await invitation.json()).code });
    expect(response.status).toBe(201);
    return await response.json() as Pick<User, "id" | "username" | "role">;
  }
  return { call, login, register, base };
}
function legacyCloud(database: string, id: string, port: number) {
  using db = new DatabaseSync(database);
  db.prepare("UPDATE users SET brain='cloud',port=? WHERE id=?").run(port, id);
}
async function fixture({ setup = false, multi = !setup, official = false, adminOffline = false }: {
  setup?: boolean; multi?: boolean; official?: boolean; adminOffline?: boolean;
} = {}) {
  const dir = await temp(), adminPort = await (adminOffline ? unusedPort() : adminServer());
  const database = join(dir, "accounts.sqlite");
  const accounts = await openAccounts(database, await unusedPort(), "admin", setup ? undefined : "password");
  cleanup.push(accounts.close);
  if (multi) accounts.setMode((await accounts.login("admin", "password")).token, { mode: "multi", acceptDisclaimer: true });
  const instances = manageInstances({ adminPort, gatewayPort: 4300, env: {}, secret: "admin-secret", usersDir: dir,
    entry: join(import.meta.dirname, "fixtures/instance.mjs"), backoffMs: 100 });
  await writeFile(join(dir, "index.html"), "login app");
  await mkdir(join(dir, "site"));
  await writeFile(join(dir, "site/brain-offline.html"), await readFile(new URL("../../web/public/site/brain-offline.html", import.meta.url)));
  const web = gatewayServer(accounts, instances, { env: { ALTER_GATEWAY_DATA: join(dir, "gateway"),
    ALTER_OFFICIAL_HUB: official ? "1" : undefined }, secret: "admin-secret", dist: dir,
    desktopReleases: join(dir, "desktop"), pages: join(dir, "pages") });
  const port = await listen(web.server);
  cleanup.push(web.close);
  return { ...client(port), dir, accounts, instances, legacy: async (id: string) => legacyCloud(database, id, await unusedPort()) };
}

test("reports a cloud Brain outage even though the Hub is reachable", async () => {
  const { call, login, base, accounts } = await fixture({ adminOffline: true });
  const cookie = await login("admin", "password");
  expect((await call("/healthz")).status).toBe(200);
  const brain = { location: "cloud", online: false };
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toMatchObject({ brain });
  const api = await call("/api/state", "GET", undefined, cookie);
  expect(api.status).toBe(503);
  expect(await api.json()).toEqual({ error: "Brain offline", code: "BRAIN_OFFLINE", brain });
  const ws = new RelayWebSocket(base.replace("http:", "ws:") + connectPath, { headers: { Authorization: "Bearer " + accounts.primaryAdmin()!.id + ".fixture" } });
  const [code, reason] = await once(ws, "close");
  expect(parseBrainClose(code, reason.toString())).toMatchObject({ code: "BRAIN_OFFLINE" });
});

test("first-run setup is public, rate limited, and creates exactly one logged-in cloud administrator", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  cleanup.push(() => log.mockRestore());
  const { base, call } = await fixture({ setup: true, official: true });
  const code = /首次设置码：([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(String(log.mock.lastCall?.[0]))![1]!;
  expect(await (await call("/gateway/setup")).json()).toEqual({ needsAdmin: true });
  const info = await call("/gateway/info");
  expect(info.headers.get("cache-control")).toBe("no-store");
  expect(await info.json()).toEqual({ mode: "single", needsAdmin: true, protocolVersion, version: expect.any(String),
    official: true, openRegistration: false });
  for (const route of ["/", "/app", "/gateway/login", "/gateway/desktop/app"]) {
    const reply = await fetch(base + route, { redirect: "manual" });
    expect(reply.status).toBe(302);
    expect(reply.headers.get("location")).toBe("/setup");
  }
  expect(await (await call("/setup")).text()).toBe("login app");
  for (const route of ["/gateway/me", "/api/state"]) {
    const reply = await call(route);
    expect(reply.status).toBe(401);
    expect(await reply.json()).toEqual({ setup: true, error: "请先完成首次设置" });
  }
  const input = { code, username: "owner", password: "long-password" };
  expect((await call("/gateway/login", "POST", input)).status).toBe(401);
  for (let i = 0; i < 10; i++) {
    const wrong = await call("/gateway/setup", "POST", { ...input, code: "invalid!" });
    expect(wrong.status).toBe(403);
  }
  expect((await call("/gateway/setup", "POST", input)).status).toBe(429);
  const source = { "X-Real-IP": "192.0.2.1", "X-Forwarded-Proto": "https" };
  const setup = (name: string) => call("/gateway/setup", "POST", { ...input, username: name }, "", source);
  const results = await Promise.all([setup("owner"), setup("second_owner")]);
  expect(results.map(r => r.status).sort()).toEqual([201, 409]);
  const created = results.find(r => r.status === 201)!;
  const user = await created.json();
  expect(user).toMatchObject({ id: expect.any(String), role: "admin", brain: { location: "cloud", online: true } });
  const header = created.headers.get("set-cookie")!;
  expect(header).toMatch(/HttpOnly; SameSite=Lax; Max-Age=31536000; Secure$/);
  const cookie = header.split(";")[0]!;
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toEqual(user);
  expect(await (await call("/gateway/setup")).json()).toEqual({ needsAdmin: false });
  expect((await setup("third_owner")).status).toBe(409);
  const brain = await call("/api/state", "GET", undefined, cookie);
  expect(await brain.json()).toEqual({ rss: 123 });
});

test("only an admin can enable multi with a disclaimer; switching back preserves existing logins", async () => {
  const { call, register, login } = await fixture({ multi: false });
  const admin = await login("admin", "password");
  const mode = "/gateway/admin/mode";
  expect(await (await call("/gateway/info")).json()).toMatchObject({ mode: "single", needsAdmin: false, official: false, openRegistration: false });
  expect((await call(mode)).status).toBe(401);
  expect(await (await call(mode, "GET", undefined, admin)).json()).toEqual({ mode: "single" });
  const registerBlocked = await call("/gateway/register", "POST", {});
  expect(registerBlocked.status).toBe(403);
  expect(await registerBlocked.json()).toEqual({ error: "这台服务器只供管理员使用" });
  const inviteBlocked = await call("/gateway/admin/invites", "POST", {}, admin);
  expect(inviteBlocked.status).toBe(403);
  expect(await inviteBlocked.json()).toEqual({ error: "请先开启多账号模式，再创建邀请码" });
  expect((await call(mode, "PUT", { mode: "unknown" }, admin)).status).toBe(400);
  const disclaimer = await call(mode, "PUT", { mode: "multi", acceptDisclaimer: "true" }, admin);
  expect(disclaimer.status).toBe(400);
  expect((await disclaimer.json()).error).toContain("不推荐一台服务器给多人用");
  expect(await (await call(mode, "PUT", { mode: "multi", acceptDisclaimer: true }, admin)).json()).toEqual({ mode: "multi" });
  expect(await (await call("/gateway/info")).json()).toMatchObject({ mode: "multi", openRegistration: true });
  expect((await call("/gateway/register", "POST", { username: "no_invite", password: "password" })).status).toBe(201);
  expect((await call("/gateway/register", "POST", { username: "bad_invite", password: "password", invite: "missing" })).status).toBe(400);
  const settings = "/gateway/admin/settings";
  expect(await (await call(settings, "PATCH", { registration: "invite" }, admin)).json())
    .toEqual({ registration: "invite", defaultPlanId: "monthly-10m" });
  expect(await (await call("/gateway/info")).json()).toMatchObject({ mode: "multi", openRegistration: false });
  expect((await call("/gateway/register", "POST", { username: "no_invite", password: "password" })).status).toBe(400);
  await register(admin, "roommate");
  const user = await login("roommate", "password");
  expect((await call(mode, "PUT", { mode: "single" }, user)).status).toBe(403);
  expect(await (await call(mode, "PUT", { mode: "single" }, admin)).json()).toEqual({ mode: "single" });
  expect((await call("/gateway/register", "POST", {})).status).toBe(403);
  expect(await login("roommate", "password")).toBeTruthy();
});

test("open registration caps attempts per IP, including successful signups", async () => {
  const { call } = await fixture();
  const path = "/gateway/register";
  const ip = { "X-Real-IP": "192.0.2.30" };
  const input = { username: "new_user", password: "password" };
  expect((await call(path, "POST", input, "", ip)).status).toBe(201);
  for (let i = 0; i < 9; i++) expect((await call(path, "POST", {}, "", ip)).status).toBe(400);
  expect((await call(path, "POST", { ...input, username: "second_user" }, "", ip)).status).toBe(429);
  expect((await call(path, "POST", { ...input, username: "second_user" }, "", { "X-Real-IP": "192.0.2.31" })).status).toBe(201);
});

test("admin plan and settings routes validate and enforce plan references", async () => {
  const { call, login, register } = await fixture();
  const admin = await login("admin", "password");
  const member = await register(admin, "member");
  const session = await login(member.username, "password");
  const plans = "/gateway/admin/plans", settings = "/gateway/admin/settings";
  const user = "/gateway/admin/users/" + member.id;
  expect((await call(plans)).status).toBe(401);
  expect((await call(plans, "GET", undefined, session)).status).toBe(403);
  expect((await call(settings, "PATCH", { registration: "invite" }, session)).status).toBe(403);
  expect(await (await call(plans, "GET", undefined, admin)).json()).toMatchObject([
    { id: "official-trial", name: "官方试用", stages: [
      { hours: 24, window: "stage", limit: 3_000_000 },
      { hours: 360, window: "day", limit: 1_000_000 },
      { hours: null, window: "day", limit: 300_000 },
    ] },
    { id: "monthly-10m", name: "每月 1000 万", stages: [{ hours: null, window: "month", limit: 10_000_000 }] },
    { id: "unlimited", name: "不限量", stages: [{ hours: null, window: "stage", limit: null }] },
  ]);
  const daily = { hours: null, window: "day", limit: 3 };
  for (const stages of [[], [daily, daily], [{ ...daily, hours: 1 }], [{ ...daily, hours: 0 }, daily],
    [{ ...daily, hours: 1e15 }, daily], [{ ...daily, window: "week" }], [{ ...daily, limit: -1 }],
    [{ ...daily, limit: 1.5 }], [{ hours: null, window: "day" }]]) {
    expect((await call(plans, "POST", { name: "Invalid", stages }, admin)).status).toBe(400);
  }
  expect((await call(plans, "POST", { name: " ", stages: [daily] }, admin)).status).toBe(400);
  const stages = [{ hours: 1.5, window: "stage", limit: null }, daily];
  const created = await call(plans, "POST", { name: " 自定义 ", stages }, admin);
  expect(created.status).toBe(201);
  const plan = await created.json();
  expect(plan).toEqual({ id: expect.any(String), name: "自定义", stages });
  const resource = plans + "/" + plan.id;
  expect((await call(resource, "PATCH", { stages: [] }, admin)).status).toBe(400);
  expect(await (await call(resource, "PATCH", { name: "每日 3 token" }, admin)).json())
    .toEqual({ ...plan, name: "每日 3 token" });
  expect((await call(plans + "/official-trial", "PATCH", { name: "试用" }, admin)).status).toBe(200);
  expect((await call(plans + "/unknown", "PATCH", { name: "Unknown" }, admin)).status).toBe(404);
  expect((await call(plans + "/monthly-10m", "DELETE", undefined, admin)).status).toBe(409);
  expect((await call(settings, "PATCH", { registration: "closed", defaultPlanId: plan.id }, admin)).status).toBe(400);
  expect((await call(settings, "PATCH", { defaultPlanId: null }, admin)).status).toBe(400);
  expect((await call(settings, "PATCH", { defaultPlanId: "missing" }, admin)).status).toBe(400);
  expect(await (await call(settings, "GET", undefined, admin)).json())
    .toEqual({ registration: "open", defaultPlanId: "monthly-10m" });
  expect((await call(user, "PATCH", { planId: 12 }, admin)).status).toBe(400);
  expect((await call(user, "PATCH", { planId: "missing" }, admin)).status).toBe(400);
  expect((await call(user, "PATCH", { tokenQuota: 30 }, admin)).status).toBe(400);
  expect(await (await call(user, "PATCH", { planId: plan.id }, admin)).json()).toMatchObject({ planId: plan.id });
  expect((await call(resource, "DELETE", undefined, admin)).status).toBe(409);
  expect(await (await call("/gateway/quota", "GET", undefined, session)).json())
    .toMatchObject({ planId: plan.id, planName: "每日 3 token" });
  expect(await (await call(settings, "PATCH", { defaultPlanId: "unlimited" }, admin)).json())
    .toEqual({ registration: "open", defaultPlanId: "unlimited" });
  const inherited = await (await call(user, "PATCH", { planId: null }, admin)).json();
  expect(inherited.planId).toBeNull();
  expect(inherited).not.toHaveProperty("tokenQuota");
  expect(await (await call("/gateway/quota", "GET", undefined, session)).json())
    .toMatchObject({ planId: "unlimited", limit: null });
  expect((await call(resource, "DELETE", undefined, admin)).status).toBe(204);
  expect((await call(resource, "DELETE", undefined, admin)).status).toBe(404);
});

test("container Brain starts without model or password env and serves the new administrator without a restart", async () => {
  const dir = await temp(), adminPort = await unusedPort(), gatewayPort = await unusedPort();
  const env = { PATH: process.env.PATH, HOME: dir, SHELL: "sh", ALTER_RUNTIME: "container",
    ALTER_ROLE: "admin", ALTER_DATA_DIR: dir, ALTER_GATEWAY_DATA: join(dir, "gateway"),
    ALTER_GATEWAY_PORT: String(gatewayPort), ALTER_ADMIN_INSTANCE: "http://127.0.0.1:" + adminPort,
    ALTER_WEB_PORT: String(adminPort), ALTER_HEARTBEAT: "off" };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  cleanup.push(() => log.mockRestore());
  const web = await openGateway(env);
  cleanup.push(web.close);
  const code = /首次设置码：([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(String(log.mock.lastCall?.[0]))![1]!;
  const child = fork(join(import.meta.dirname, "../../brain/src/main.ts"), [], {
    execArgv: [], env, stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  const closed = once(child, "close");
  cleanup.push(async () => { child.kill("SIGTERM"); await closed; });
  await expect.poll(async () => (await fetch(`http://127.0.0.1:${adminPort}/healthz`).catch(() => undefined))?.status,
    { timeout: 10_000 }).toBe(200);
  const { call } = client(gatewayPort);
  const setup = await call("/gateway/setup", "POST", { code, username: "owner", password: "long-password" });
  expect(setup.status).toBe(201);
  const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
  const models = await call("/api/model-pool", "GET", undefined, cookie);
  expect(models.status).toBe(200);
  expect(await models.json()).toMatchObject({ providers: [] });
}, 15_000);

test("anonymous GET and HEAD serve the website at root and the SPA at /app", async () => {
  const { base, call, dir } = await fixture();
  expect(await (await call("/")).text()).toBe("login app");
  await writeFile(join(dir, "site/index.html"), "website");
  for (const [path, body] of [["/?from=link", "website"], ["/site/", "website"], ["/app", "login app"], ["/?invite=OLD", "login app"]] as const) {
    const invalidCookie = `alter_gw_${new URL(base).port}=invalid`;
    const get = await call(path, "GET", undefined, invalidCookie);
    expect(get.status).toBe(200);
    expect(await get.text()).toBe(body);
    const head = await call(path, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
    expect(await head.text()).toBe("");
  }
});

test("private pages serve their own files and directory indexes for any session", async () => {
  const { base, call, dir, login } = await fixture();
  const page = join(dir, "pages/abc-123");
  await mkdir(join(page, "nested"), { recursive: true });
  await mkdir(join(page, "empty"));
  await writeFile(join(page, "index.html"), "private page");
  await writeFile(join(page, "nested/index.html"), "nested page");
  await writeFile(join(page, "nested/info.txt"), "private asset");
  await symlink(join(dir, "index.html"), join(page, "escaped.html"));
  await symlink(join(dir, "index.html"), join(page, "empty/index.html"));
  await symlink(page, join(dir, "pages/linked-slug"));
  const admin = await login("admin", "password");
  const privateHeaders = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };
  for (const [path, body] of [["", "private page"], ["/", "private page"], ["/nested/", "nested page"],
    ["/nested/info.txt", "private asset"]] as const) {
    for (const cookie of ["", admin]) {
      const response = await call("/p/abc-123" + path, "GET", undefined, cookie);
      expect(response.status).toBe(200);
      expect(Object.fromEntries(response.headers)).toMatchObject(privateHeaders);
      expect(await response.text()).toBe(body);
    }
  }
  const head = await call("/p/abc-123/nested/", "HEAD");
  expect(head.status).toBe(200);
  expect(Object.fromEntries(head.headers)).toMatchObject({ ...privateHeaders, "content-type": "text/html; charset=utf-8" });
  expect(await head.text()).toBe("");
  for (const path of ["/p/abc-123/missing", "/p/abc-123/empty/", "/p/abc-123/escaped.html", "/p/linked-slug/",
    "/p/absent/", "/p/short/", "/p/ABC-123/", `/p/${"a".repeat(65)}/`]) {
    const response = await call(path);
    expect(response.status).toBe(404);
    expect(Object.fromEntries(response.headers)).toMatchObject({ ...privateHeaders, "content-type": "text/plain; charset=utf-8" });
    expect(await response.text()).toBe("Not found");
  }
  const malformed = await call("/p/abc-123/..%2Findex.html");
  expect(malformed.status).toBe(400);
  expect(Object.fromEntries(malformed.headers)).toMatchObject(privateHeaders);
  const missingHead = await fetch(base + "/p/absent", { method: "HEAD" });
  expect(missingHead.status).toBe(404);
  expect(Object.fromEntries(missingHead.headers)).toMatchObject(privateHeaders);
  expect(await missingHead.text()).toBe("");
});

test("desktop releases are public, stream byte ranges and redirect installer downloads", async () => {
  const { base, dir } = await fixture();
  const desktop = join(dir, "desktop"), endpoint = base + "/gateway/desktop";
  const latest = endpoint + "/latest.json";
  const missing = await fetch(latest);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: "Desktop release not found" });

  await mkdir(desktop);
  const zip = "Alter-0.1.1-arm64.zip";
  const dmg = "/gateway/desktop/files/Alter-0.1.1-arm64.dmg", pkg = "https://downloads.example.test/release.pkg";
  const manifest = JSON.stringify({ version: "0.1.1", files: { arm64: { dmg: { url: dmg }, pkg: { url: pkg } } } }, null, 2) + "\n";
  const exe = "/gateway/desktop/files/Alter-0.1.1-x64.exe";
  const windows = { version: "0.1.1", files: { x64: { exe: { url: exe } } } };
  await writeFile(join(desktop, "latest.json"), manifest);
  await writeFile(join(desktop, "latest-win-x64.json"), JSON.stringify(windows));
  expect(await (await fetch(endpoint + "/latest-win-x64.json")).json()).toEqual(windows);
  await writeFile(join(desktop, zip), "0123456789");
  await symlink(join(dir, "index.html"), join(desktop, "linked.zip"));
  const release = await fetch(latest);
  expect(release.status).toBe(200);
  expect(release.headers.get("cache-control")).toBe("no-store");
  expect(await release.text()).toBe(manifest);

  for (const [kind, url] of [["dmg", dmg], ["pkg", pkg], ["exe", exe]]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await fetch(endpoint + "/download/" + kind, { method, redirect: "manual" });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(url);
      expect(await response.text()).toBe("");
    }
  }

  const file = endpoint + "/files/" + zip;
  const full = await fetch(file);
  expect(full.status).toBe(200);
  expect(Object.fromEntries(full.headers)).toMatchObject({ "content-length": "10", "accept-ranges": "bytes",
    "content-type": "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" });
  expect(await full.text()).toBe("0123456789");
  const head = await fetch(file, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe("10");
  expect(await head.text()).toBe("");
  for (const [range, contents, contentRange] of [["bytes=2-4", "234", "bytes 2-4/10"],
    ["bytes=8-99", "89", "bytes 8-9/10"], ["bytes=7-", "789", "bytes 7-9/10"], ["bytes=-2", "89", "bytes 8-9/10"]]) {
    const response = await fetch(file, { headers: { Range: range! } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.headers.get("content-length")).toBe(String(contents!.length));
    expect(await response.text()).toBe(contents);
  }
  for (const range of ["bytes=10-12", "bytes=5-3", "bytes=-0", "bytes=0-1,3-4"]) {
    const response = await fetch(file, { headers: { Range: range } });
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10");
  }
  for (const invalid of ["..%2Findex.html", "sub%2F" + zip, "bad%20name.zip", "bad%5Cname.zip"]) {
    expect((await fetch(endpoint + "/files/" + invalid)).status).toBe(400);
  }
  expect((await fetch(endpoint + "/files/linked.zip")).status).toBe(404);
});

test("admin authorization, registration, revocation, login throttle and static login page", async () => {
  const { call, login, register } = await fixture();
  expect(await (await call("/room")).text()).toBe("login app");
  expect((await call("/api/state")).status).toBe(401);
  expect((await call("/gateway/admin/users")).status).toBe(401);
  const admin = await login("admin", "password");
  const user = await register(admin, "roommate");
  const cookie = await login(user.username, "password");
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toEqual({ ...user, brain: { location: "none", online: false } });
  const endpoint = "/gateway/admin/users/" + user.id;
  for (const [path, method] of [[endpoint, "PATCH"], [endpoint + "/restart", "POST"], ["/gateway/admin/users", "GET"],
    ["/gateway/admin/invites", "GET"], ["/gateway/admin/invites", "POST"], ["/gateway/admin/invites/nope", "DELETE"]] as const) {
    expect((await call(path, method, undefined, cookie)).status).toBe(403);
  }
  const listing = await (await call("/gateway/admin/users", "GET", undefined, admin)).json();
  expect(listing).toContainEqual(expect.objectContaining({ username: "admin", instance: expect.objectContaining({ managed: false, rss: 123 }) }));
  const code = (await (await call("/gateway/admin/invites", "POST", { days: 2 }, admin)).json()).code;
  expect((await call("/gateway/admin/invites/" + code, "DELETE", {}, admin)).status).toBe(204);
  expect(await (await call("/gateway/admin/invites", "GET", undefined, admin)).json()).toContainEqual(expect.objectContaining({ code, revoked: true }));
  expect((await call(endpoint, "PATCH", { disabled: true, password: "newpassword" }, admin)).status).toBe(200);
  expect((await call("/gateway/me", "GET", undefined, cookie)).status).toBe(401);
  expect((await call("/gateway/login", "POST", { username: user.username, password: "newpassword" })).status).toBe(401);
  expect((await call(endpoint, "PATCH", { disabled: false, role: "admin" }, admin)).status).toBe(200);
  const promoted = await login(user.username, "newpassword");
  expect(await (await call("/instance", "GET", undefined, promoted)).json()).toMatchObject({ id: user.id });
  expect((await call("/gateway/admin/users", "GET", undefined, promoted)).status).toBe(200);
  const password = "incorrect";
  for (let i = 0; i < 10; i++) expect((await call("/gateway/login", "POST", { username: "nobody", password }, "", { "X-Real-IP": "192.0.2.1" })).status).toBe(401);
  expect((await call("/gateway/login", "POST", { username: "nobody", password }, "", { "X-Real-IP": "192.0.2.2" })).status).toBe(429);
}, 15_000);

test("new accounts get an offline page and gateway services without a managed instance", async () => {
  const { call, login, register, accounts, instances, dir } = await fixture();
  const admin = await login("admin", "password");
  const user = await register(admin, "new_user");
  expect(accounts.find(user.id)).toMatchObject({ brain: "none", port: null });
  const cookie = await login(user.username, "password");
  const html = { Accept: "text/html" };
  const page = await call("/app", "GET", undefined, cookie, html);
  expect(page.status).toBe(503);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const content = await page.text();
  expect(content).toContain("还没有 Brain");
  expect(content).toContain("下载 Alter 桌面版并登录，让这台电脑运行 Brain");
  expect(content).not.toContain("运行 Brain 的电脑不在线");
  expect(content).toContain('href="/gateway/desktop/download/dmg"');
  expect(content).toContain("退出登录");
  const api = await call("/api/state", "GET", undefined, cookie, html);
  expect(api.status).toBe(503);
  expect(await api.json()).toEqual({ error: "Brain offline", code: "BRAIN_OFFLINE", brain: { location: "none", online: false } });
  const listing = await (await call("/gateway/admin/users", "GET", undefined, admin)).json();
  expect(listing).toContainEqual(expect.objectContaining({ id: user.id, brain: "none",
    instance: { port: null, status: "unavailable", rss: null, managed: false } }));
  expect((await call(`/gateway/admin/users/${user.id}/restart`, "POST", {}, admin)).status).toBe(409);
  expect(instances.stopped(user.id)).toBe(true);
  await expect(stat(join(dir, user.id))).rejects.toMatchObject({ code: "ENOENT" });

  expect(await (await call("/gateway/desktop/app", "GET", undefined, cookie)).text()).toBe("login app");
  expect((await call("/gateway/me/model", "GET", undefined, cookie)).status).toBe(200);
  const cloud = await call("/gateway/brain/cloud", "POST", {}, cookie);
  expect(cloud.status).toBe(403);
  expect(await cloud.json()).toEqual({ error: "云端 Brain 暂未开放" });

  const { code } = await (await call("/gateway/pairing-codes", "POST", {}, cookie)).json();
  const signedIn = await call("/gateway/device/pair", "POST", { code, name: "Mac" });
  expect(signedIn.status).toBe(200);
  const pairedCookie = signedIn.headers.get("set-cookie")!.split(";")[0];
  const session = await signedIn.json();
  expect(session.user).toEqual(user);
  expect(session.nodeToken).toBeUndefined();
  expect(await (await call("/gateway/me", "GET", undefined, pairedCookie)).json()).toEqual({ ...user, brain: { location: "none", online: false } });

  const { code: brainCode } = await (await call("/gateway/pairing-codes", "POST", { purpose: "brain" }, pairedCookie)).json();
  const setupToken = `brain.${user.id}.${"x".repeat(43)}`;
  const claim = await call("/gateway/brain/claim", "POST", { code: brainCode, name: "Mac", setupToken });
  expect(claim.status).toBe(201);
  const { token } = await claim.json();
  expect(token).toBe(setupToken);
  const bearer = { Authorization: "Bearer " + token };
  const snapshot = await call("/gateway/brain/export", "GET", undefined, "", bearer);
  expect(snapshot.status).toBe(200);
  const archive = join(dir, "first-brain.tar.gz"), unpacked = join(dir, "unpacked");
  await writeFile(archive, Buffer.from(await snapshot.arrayBuffer()));
  await mkdir(unpacked);
  await unpackBrainArchive(archive, unpacked);
  expect((await readdir(unpacked)).sort()).toEqual(["main.sqlite", "models.json"]);
  expect((await call("/gateway/brain/cancel-setup", "POST", undefined, "", bearer)).status).toBe(204);
  expect(accounts.find(user.id)).toMatchObject({ brain: "none", port: null });
  expect((await call("/gateway/brain/export", "GET", undefined, "", bearer)).status).toBe(401);
}, 15_000);

function websocket(url: string, headers: Record<string, string>) {
  // Node's built-in client also accepts request headers in its second argument.
  const NodeWebSocket = WebSocket as typeof WebSocket & (new(url: string, init: { headers: Record<string, string> }) => WebSocket);
  return new NodeWebSocket(url.replace("http:", "ws:"), { headers });
}

async function wsEcho(url: string, headers: Record<string, string>) {
  const ws = websocket(url, headers);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("Upgrade rejected"));
  });
  try {
    for (const text of ["first", "second"]) {
      ws.send(text);
      const data = await new Promise(resolve => { ws.onmessage = e => resolve(e.data); });
      expect(data).toBe(text);
    }
  } finally { ws.close(); }
}

test("HTTP, incremental SSE, session and node WebSocket proxying and child recovery", async () => {
  const { call, login, register, dir, base, legacy } = await fixture();
  const admin = await login("admin", "password");
  const user = await register(admin, "roommate");
  await legacy(user.id);
  const cookie = await login(user.username, "password");
  const spoof = { "X-Alter-Gateway-Secret": "forged", "X-Alter-User": "forged", "X-Alter-Username": "forged" };
  const result = await (await call("/echo?a=b", "POST", { hello: 42 }, cookie + "; theme=dark; alter_session_12=private", spoof)).json();
  expect(result).toMatchObject({ url: "/echo?a=b", method: "POST", body: '{"hello":42}', data: join(dir, user.id),
    headers: { cookie: "theme=dark" } });
  expect(result.headers).not.toHaveProperty("x-alter-user");
  expect(result.headers).not.toHaveProperty("x-alter-username");
  expect(result.headers["x-alter-gateway-secret"]).toMatch(/^[0-9a-f]{64}$/);
  const forwarded = await (await call("/echo", "GET", undefined, cookie, { "X-Forwarded-Proto": "https" })).json();
  expect(forwarded.headers["x-forwarded-proto"]).toBe("https");
  // Fetch rejects Connection header tokens other than close and keep-alive.
  const outgoing = httpRequest(base + "/echo", { headers: { cookie, "X-Forwarded-Proto": "https", Connection: "x-forwarded-proto" } });
  const pendingResponse = once(outgoing, "response");
  outgoing.end();
  const [stripped] = await pendingResponse;
  expect(await readJson(stripped)).toMatchObject({ headers: { "x-forwarded-proto": "https" } });
  const invalid = await (await call("/echo", "GET", undefined, cookie, { "X-Forwarded-Proto": "ftp" })).json();
  expect(invalid.headers["x-forwarded-proto"]).toBe("http");
  const nodeHeader = { Authorization: "Bearer " + user.id + ".fixture" };
  expect((await call("/api/node/connect", "GET", undefined, admin)).status).toBe(401);
  expect(await (await call("/api/node/connect", "GET", undefined, admin, nodeHeader)).json()).toMatchObject({
    id: user.id, headers: { authorization: nodeHeader.Authorization },
  });
  await wsEcho(base + "/socket", { cookie, ...spoof });
  await wsEcho(base + "/api/node/connect", { authorization: "Bearer " + user.id + ".fixture", cookie: admin, ...spoof });
  await expect(wsEcho(base + "/api/node/connect", { authorization: "Bearer " + user.id + ".wrong" })).rejects.toThrow(/rejected/);
  await expect(wsEcho(base + "/api/node/connect", { cookie: admin })).rejects.toThrow(/rejected/);
  const sse = await call("/events", "GET", undefined, cookie);
  const reader = sse.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: first\n\n");
  expect((await call("/gateway/logout", "POST", {}, cookie)).status).toBe(204);
  await expect(reader.read()).rejects.toThrow();
  const next = await login(user.username, "password");
  await call("/crash", "GET", undefined, next);
  await expect.poll(async () => {
    const listing = await (await call("/gateway/admin/users", "GET", undefined, admin)).json();
    return listing.find((u: User) => u.id === user.id).instance.status;
  }).toBe("running");

  await expect.poll(async () => {
    const r = await call("/pid", "GET", undefined, next);
    return r.ok ? (await r.json()).pid : result.pid;
  }).not.toBe(result.pid);
  expect((await call("/gateway/admin/users/" + user.id + "/restart", "POST", {}, admin)).status).toBe(204);
}, 15_000);

test("token pairing and both device credential flows connect to the external Brain", async () => {
  const dir = await temp(), secret = "admin-secret";
  const database = join(dir, "accounts.sqlite");
  const accounts = await openAccounts(database, await unusedPort(), "owner", "password");
  cleanup.push(accounts.close);
  vi.stubEnv("ALTER_USER_ID", undefined);
  vi.stubEnv("ALTER_AUTH", undefined);
  vi.stubEnv("ALTER_GATEWAY_SECRET", secret);
  vi.stubEnv("ALTER_HEARTBEAT", "off");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const config = gatewayConfig({ ALTER_LLM_BASE_URL: "http://127.0.0.1:1/v1", ALTER_LLM_API_KEY: "offline-key",
    ALTER_MAIN_MODEL: "offline/main", ALTER_TASK_MODEL: "offline/task", ALTER_DATA_DIR: dir });
  const { models, mainModel, taskModel } = await createGatewayModels(config);
  const app = await openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), models, mainModel, taskModel);
  cleanup.push(app.close);
  app.settings.set("off", undefined, undefined, join(dir, "workspace"));
  const instanceDist = join(dir, "instance-dist"), gatewayDist = join(dir, "gateway-dist");
  await mkdir(instanceDist);
  await mkdir(join(gatewayDist, "site"), { recursive: true });
  await writeFile(join(instanceDist, "index.html"), "instance SPA");
  await writeFile(join(gatewayDist, "site/index.html"), "website");
  const brain = await createWebServer(app, { registry: createPluginRegistry([]), password: "password", dataDir: dir, dist: instanceDist });
  cleanup.push(brain.close);
  const adminPort = await listen(brain.server);
  const web = gatewayServer(accounts, manageInstances({ adminPort, gatewayPort: 4300, env: {}, secret, usersDir: dir }),
    { env: { ALTER_TASK_MODEL: "offline/task", ALTER_MAIN_MODEL: "offline/main" }, secret, dist: gatewayDist });
  cleanup.push(web.close);
  const { base, call, login } = client(await listen(web.server));
  const cookie = await login("owner", "password");
  for (const path of ["/", "/app"]) {
    const page = await call(path, "GET", undefined, cookie);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("instance SPA");
    const head = await call(path, "HEAD", undefined, cookie);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await head.text()).toBe("");
  }
  const response = await call("/api/nodes", "POST", { name: "Laptop" }, cookie);
  expect(response.status).toBe(201);
  const { id, token } = await response.json();
  expect(token.startsWith("admin.")).toBe(true);
  expect((await call("/gateway/llm/v1/models", "GET", undefined, "", { Authorization: "Bearer " + token })).status).toBe(200);
  const readModels = (token: string) => call(nodeModelPath + "/models", "GET", undefined, "", { Authorization: "Bearer " + token });
  expect((await call(nodeModelPath + "/models", "GET", undefined, cookie)).status).toBe(401);
  expect((await readModels(token + "wrong")).status).toBe(401);
  expect(await (await readModels(token)).json()).toMatchObject({ object: "list", data: [
    { id: "alter/task-chain" }, { id: "offline/task" }, { id: "offline/main" },
  ] });
  expect((await call("/api/internal/node-token", "POST", {}, cookie, { Authorization: "Bearer " + token })).status).toBe(404);
  expect((await fetch(`http://127.0.0.1:${adminPort}/api/internal/node-token`, {
    method: "POST", headers: { Authorization: "Bearer " + token },
  })).status).toBe(401);

  async function handshake(token: string, online?: (ws: WebSocket) => Promise<void>, extra?: Partial<Hello>) {
    const ws = websocket(base + connectPath, { Authorization: "Bearer " + token });
    try {
      const frame = await new Promise<string>((resolve, reject) => {
        ws.onerror = () => reject(new Error("Upgrade rejected"));
        ws.onclose = () => reject(new Error("Node socket closed before handshake"));
        ws.onmessage = e => resolve(e.data);
        ws.onopen = () => ws.send(JSON.stringify({ type: "hello", protocol: protocolVersion, nodeId: "laptop", name: "Laptop",
          platform: "darwin", nodeVersion: "24", roots: [], harnesses: [], tasks: [], ...extra } satisfies Hello));
      });
      await online?.(ws);
      return JSON.parse(frame);
    } finally { ws.close(); }
  }
  expect(await handshake(token)).toMatchObject({ type: "welcome", protocol: protocolVersion, userId: "admin", nodeId: id, ackSeq: {} });
  for (const version of [0, protocolVersion + 1]) {
    const upgrade = version < protocolVersion ? "node" : "server";
    const frame = await handshake(token, async ws => {
      const close = await new Promise<CloseEvent>(resolve => { ws.onclose = resolve; });
      expect(close.code).toBe(1008);
      expect(close.reason).toBe("PROTOCOL_VERSION_MISMATCH:" + upgrade);
    }, { protocol: version });
    expect(frame).toMatchObject({ type: "rejected", code: "PROTOCOL_VERSION_MISMATCH", serverProtocolVersion: protocolVersion,
      clientProtocolVersion: version, upgrade, reason: upgrade === "node" ? "Alter 服务器版本较新，请升级节点" : "Alter 服务器版本较旧，请升级服务器" });
  }
  expect(await handshake("admin.invalid")).toMatchObject({ type: "rejected", reason: "Invalid node token" });
  const bytes = Buffer.from([0, 255, 65, 0, 197]);
  function upload(bearer?: string) {
    return fetch(base + attachmentUploadPath, { method: "POST", body: bytes, headers: {
      cookie, "X-Alter-Adapter-Id": "reader", "X-Alter-Filename": encodeURIComponent("测试.bin"), "Content-Type": "application/octet-stream",
      ...(bearer && { Authorization: "Bearer " + bearer }),
    } });
  }
  expect((await upload()).status).toBe(401);
  expect((await upload("admin.invalid")).status).toBe(401);
  expect(await handshake(token, async () => {
    const response = await upload(token);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id: expect.any(String), name: "测试.bin", size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), source: "reader" });
  }, { platform: "android", plugins: [{ id: "reader", name: "Reader", enabled: true, state: "ok", tools: [] }] })).toMatchObject({ type: "welcome" });
  const request = { username: "owner", password: "password", name: "Laptop" };
  expect((await call("/gateway/device/login", "POST", { ...request, password: "wrong" })).status).toBe(401);
  const outgoing = httpRequest(base + "/gateway/device/login", {
    method: "POST", headers: { "Content-Type": "application/json", Host: "alter.example.test:8443",
      "X-Forwarded-Proto": "https", Origin: "https://ignored.example.test", "X-Alter-User": "forged", "X-Alter-Gateway-Secret": "forged" },
  });
  const pendingResponse = once(outgoing, "response");
  outgoing.end(JSON.stringify(request));
  const [loggedIn] = await pendingResponse;
  expect(loggedIn.statusCode).toBe(200);
  expect(loggedIn.headers["cache-control"]).toBe("no-store");
  const credentials = JSON.parse(await loggedIn.setEncoding("utf8").toArray().then((chunks: string[]) => chunks.join("")));
  const { brain: _brain, ...owner } = await (await call("/gateway/me", "GET", undefined, cookie)).json();
  expect(credentials).toEqual({ user: owner, nodeId: expect.any(String), nodeToken: expect.stringMatching(/^admin\./),
    sessionToken: expect.any(String), server: "https://alter.example.test:8443" });
  const cookieHeader = loggedIn.headers["set-cookie"][0];
  const deviceCookie = cookieHeader.split(";")[0]!;
  expect(deviceCookie).toBe(cookie.split("=")[0] + "=" + credentials.sessionToken);
  expect(cookieHeader).toContain("; Secure");
  expect(await (await call("/gateway/me", "GET", undefined, deviceCookie)).json()).toEqual({ ...owner, brain: { location: "cloud", online: true } });
  expect(await handshake(credentials.nodeToken)).toMatchObject({ type: "welcome", nodeId: credentials.nodeId });

  expect((await call("/gateway/pairing-codes", "POST", {})).status).toBe(401);
  async function issueCode() {
    const start = Date.now();
    const issued = await call("/gateway/pairing-codes", "POST", {}, cookie);
    expect(issued.status).toBe(201);
    const { code, expiresAt } = await issued.json();
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}$/);
    expect(expiresAt).toBeGreaterThanOrEqual(start + 600_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    return code as string;
  }
  const codeHash = (code: string) => createHash("sha256").update(code.replace("-", "")).digest("hex");
  const code = await issueCode(), expired = await issueCode();
  const sql = new DatabaseSync(database);
  try {
    expect(sql.prepare("SELECT * FROM pairingCodes WHERE codeHash=?").get(codeHash(code))).toMatchObject({ userId: owner.id, used: 0 });
    sql.prepare("UPDATE pairingCodes SET expiresAt=? WHERE codeHash=?").run(Date.now(), codeHash(expired));
  } finally { sql.close(); }
  const redeem = (code: string) => call("/gateway/device/pair", "POST", { code, name: "Laptop" });
  expect((await redeem(expired)).status).toBe(400);
  const attempts = await Promise.all([redeem(code.toLowerCase().replace("-", "")), redeem(code)]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 400]);
  const paired = attempts.find(r => r.ok)!;
  const byCode = await paired.json();
  expect(byCode).toEqual({ user: owner, nodeId: expect.any(String), nodeToken: expect.stringMatching(/^admin\./),
    sessionToken: expect.any(String), server: base });
  expect(await (await call("/gateway/me", "GET", undefined, paired.headers.get("set-cookie")!.split(";")[0])).json()).toEqual({ ...owner, brain: { location: "cloud", online: true } });
  expect(await (await call("/api/nodes", "GET", undefined, cookie)).json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: credentials.nodeId, name: "Laptop (2)" }),
    expect.objectContaining({ id: byCode.nodeId, name: "Laptop (3)" }),
  ]));
  const name = "Renamed Laptop";
  expect(await handshake(token, undefined, { name })).toMatchObject({ type: "welcome", nodeId: id });
  expect(await (await call("/api/nodes", "GET", undefined, cookie)).json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, name }),
  ]));
  expect(await handshake(byCode.nodeToken, async ws => {
    const closed = new Promise<void>(resolve => ws.addEventListener("close", () => resolve(), { once: true }));
    expect((await call("/api/nodes/" + byCode.nodeId, "DELETE", {}, cookie)).status).toBe(204);
    await closed;
  })).toMatchObject({ type: "welcome" });
  expect(await handshake(byCode.nodeToken)).toMatchObject({ type: "rejected", reason: "Invalid node token" });
});

test("device login shares the web login limiter and pairing limits failed codes by IP", async () => {
  const dir = await temp(), adminPort = await adminServer();
  const accounts = await openAccounts(join(dir, "accounts.sqlite"), await unusedPort(), "owner", "password");
  cleanup.push(accounts.close);
  const web = gatewayServer(accounts, manageInstances({ adminPort, gatewayPort: 4300, env: {}, secret: "test-secret", usersDir: dir }),
    { env: {}, secret: "test-secret" });
  cleanup.push(web.close);
  const { call } = client(await listen(web.server));
  const request = { username: "owner", password: "wrong", name: "Laptop" };
  for (let i = 0; i < 10; i++) {
    const path = i % 2 ? "/gateway/device/login" : "/gateway/login";
    expect((await call(path, "POST", request)).status).toBe(401);
    expect((await call("/gateway/device/pair", "POST", { code: "wrong-" + i, name: "Laptop" })).status).toBe(400);
  }
  expect((await call("/gateway/device/login", "POST", { ...request, password: "password" })).status).toBe(429);
  expect((await call("/gateway/login", "POST", request)).status).toBe(429);
  expect((await call("/gateway/device/pair", "POST", { code: "wrong", name: "Laptop" })).status).toBe(429);
  expect((await call("/gateway/device/pair", "POST", { code: "wrong", name: "Laptop" }, "", { "X-Real-IP": "192.0.2.1" })).status).toBe(400);
});

test("production gateway starts a real restricted server, reopens accounts and retains the shared secret", async () => {
  const dir = await temp(), adminPort = await adminServer();
  const upstream = await fakeGateway(({ model }, res) => say(res, model === "offline/task" ? '{"inScope":true,"reason":"测试"}' : "收到"));
  cleanup.push(upstream.close);
  const port = await unusedPort(), childPort = await twoInstancePorts();
  const pages = join(dir, "private-pages");
  await mkdir(join(pages, "fixture"), { recursive: true });
  await writeFile(join(pages, "fixture/index.html"), "custom pages directory");
  const env = { ALTER_GATEWAY_DATA: join(dir, "gateway"), ALTER_GATEWAY_PORT: String(port), ALTER_INSTANCE_BASE_PORT: String(childPort),
    ALTER_ADMIN_INSTANCE: "http://127.0.0.1:" + adminPort, ALTER_WEB_PASSWORD: "password", ALTER_HEARTBEAT: "off", ALTER_GATEWAY_PAGES: pages,
    ALTER_DEFAULT_TOKEN_QUOTA: "1234",
    ALTER_LLM_BASE_URL: upstream.baseUrl, ALTER_LLM_API_KEY: "offline-key", ALTER_MAIN_MODEL: "offline/main", ALTER_TASK_MODEL: "offline/task" };
  let web = await openGateway(env);
  cleanup.push(() => web.close());
  const { call, login, register } = client(port);
  expect(await (await call("/p/fixture/")).text()).toBe("custom pages directory");
  const admin = await login("admin", "password");
  expect((await call("/gateway/admin/mode", "PUT", { mode: "multi", acceptDisclaimer: true }, admin)).status).toBe(200);
  const user = await register(admin, "roommate");
  const database = join(env.ALTER_GATEWAY_DATA, "accounts.sqlite");
  legacyCloud(database, user.id, childPort);
  const cookie = await login(user.username, "password");
  const pool = await (await call("/api/model-pool", "GET", undefined, cookie)).json();
  expect(pool.chains).toEqual({ main: [{ provider: "env", model: "hub/main" }], task: [{ provider: "env", model: "hub/task" }] });
  expect(JSON.stringify(pool)).not.toContain("offline/");
  expect(pool.providers[0]).toMatchObject({ opaque: true, readonly: true, baseUrl: "" });
  expect((await call("/api/model-pool/chains", "PUT", {
    main: [{ provider: "env", model: "offline/main" }], task: [],
  }, cookie)).status).toBe(400);
  const service = await call("/api/service", "GET", undefined, cookie);
  expect(service.status).toBe(200);
  expect(await service.json()).toMatchObject({ supported: expect.any(Boolean) });
  expect((await fetch("http://127.0.0.1:" + childPort + "/")).status).toBe(401);
  expect((await fetch("http://127.0.0.1:" + childPort + "/api/state", { headers: { "X-Alter-Gateway-Secret": "wrong", cookie } })).status).toBe(401);
  for (const path of ["/api/login", "/api/logout"]) expect((await call(path, "POST", {}, cookie)).status).toBe(404);
  const plugins = await (await call("/api/plugins", "GET", undefined, cookie)).json();
  expect(plugins.map((p: { id: string }) => p.id).sort()).toEqual(["browser", "calendar", "feishu", "mail", "sources"]);
  expect(await (await call("/api/plugins/browser/check", "POST", {}, cookie)).json()).toMatchObject({
    enabled: true, status: { state: "error", detail: "没有在线的电脑提供浏览器" },
  });
  const server = "http://127.0.0.1:" + port;
  const issued = await call("/gateway/pairing-codes", "POST", {}, cookie);
  expect(issued.status).toBe(201);
  const { code } = await issued.json();
  const paired = await call("/gateway/device/pair", "POST", { code, name: "Laptop" }, admin);
  expect(paired.status).toBe(200);
  const { user: owner, nodeId: id, nodeToken: token } = await paired.json();
  expect(owner).toEqual(user);
  expect(token).toMatch(new RegExp("^" + user.id + "\\."));
  expect(await (await call("/gateway/llm/v1/models", "GET", undefined, "", { Authorization: "Bearer " + token })).json())
    .toMatchObject({ object: "list", data: [{ id: "hub/task", object: "model" }, { id: "hub/main", object: "model" }] });
  expect(await (await call("/gateway/me/model", "GET", undefined, cookie)).json()).toMatchObject({ quota: 1234 });
  expect((await call("/api/messages", "POST", { text: "你好" }, cookie)).status).toBe(202);
  await expect.poll(async () => (await (await call("/gateway/me/model", "GET", undefined, cookie)).json()).usage.inputTokens,
    { timeout: 5000 }).toBeGreaterThan(0);
  const traces = async () => (await (await call("/api/debug/traces", "GET", undefined, cookie)).json()).items;
  await expect.poll(async () => (await traces())[0]?.model).toBe("hub/main");
  for (const path of ["/api/state", "/api/usage", "/api/debug/traces/" + (await traces())[0].id]) {
    const response = await call(path, "GET", undefined, cookie);
    expect(response.status).toBe(200);
    expect((await response.text()).includes("offline/")).toBe(false);
  }
  expect(upstream.requests.length).toBeGreaterThan(0);
  const node = fork(join(import.meta.dirname, "fixtures/paired-node.mjs"), [], { execArgv: [] });
  const ended = once(node, "exit");
  cleanup.push(async () => { if (node.connected) node.disconnect(); await ended; });
  node.send({ server, token, dir: join(dir, "laptop") });
  await expect.poll(async () => (await (await call("/api/nodes", "GET", undefined, cookie)).json())
    .some((node: { id: string; online: boolean }) => node.id === id && node.online), { timeout: 5000 }).toBe(true);
  const removed = "/api/nodes/" + id + "/adapters";
  for (const path of ["/api/nodes/adapter-presets", removed])
    expect((await call(path, "GET", undefined, cookie)).status).toBe(404);
  expect((await call(removed, "POST", {}, cookie)).status).toBe(404);
  node.disconnect();
  await ended;
  const secretPath = join(env.ALTER_GATEWAY_DATA, "secret");
  const secret = await readFile(secretPath, "utf8");
  expect((await stat(secretPath)).mode & 0o777).toBe(0o600);
  expect((await stat(join(dir, "users", user.id, "main.sqlite"))).isFile()).toBe(true);
  await web.close();
  await expect(fetch("http://127.0.0.1:" + childPort + "/api/state")).rejects.toThrow();
  web = await openGateway({ ...env, ALTER_DEFAULT_TOKEN_QUOTA: undefined });
  expect(await readFile(secretPath, "utf8")).toBe(secret);
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toEqual({ ...user, brain: { location: "cloud", online: true } });
  expect(await (await call("/gateway/me/model", "GET", undefined, cookie)).json()).toMatchObject({ quota: 1234 });
  const newcomer = await register(admin, "newcomer");
  const newCookie = await login(newcomer.username, "password");
  expect(await (await call("/gateway/me/model", "GET", undefined, newCookie)).json()).toMatchObject({ quota: 1234 });
  expect((await call("/api/state", "GET", undefined, cookie)).status).toBe(200);
}, 30_000);

test("moves a legacy cloud Brain through an authenticated snapshot and relay", async () => {
  const { base, call, register, login, accounts, dir, legacy } = await fixture();
  const admin = await login("admin", "password");
  const code = async (cookie: string, purpose?: "brain") => {
    const res = await call("/gateway/pairing-codes", "POST", purpose ? { purpose } : undefined, cookie);
    expect(res.status).toBe(201);
    return (await res.json()).code as string;
  };
  const blocked = await call("/gateway/pairing-codes", "POST", { purpose: "brain" }, admin);
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toEqual({ error: "管理员 Brain 只能在服务器上运行" });
  expect((await call("/gateway/brain/cloud", "POST", {}, admin)).status).toBe(403);

  const user = await register(admin, "brainowner");
  await legacy(user.id);
  const cookie = await login(user.username, "password");
  const { pid } = await (await call("/api/state", "GET", undefined, cookie)).json();
  const data = join(dir, user.id);
  await mkdir(data);
  const sqlite = new DatabaseSync(join(data, "main.sqlite"));
  cleanup.push(() => sqlite.close());
  sqlite.exec("PRAGMA journal_mode=WAL; CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES ('in WAL')");
  await writeFile(join(data, "brain.lock"), "not migrated");

  const claim = (code: string) => call("/gateway/brain/claim", "POST", { code, name: "laptop" });
  expect((await claim(await code(cookie))).status).toBe(400);
  const brainCode = await code(cookie, "brain");
  expect((await call("/gateway/device/pair", "POST", { code: brainCode, name: "laptop" })).status).toBe(400);
  const claimed = await claim(brainCode);
  expect(claimed.status).toBe(201);
  const { userId, token, trustSecret, env } = await claimed.json();
  expect(userId).toBe(user.id);
  expect(token).toMatch(/^brain\.[\w-]+\.[\w-]{43}$/);
  expect(env).toEqual({ ALTER_USER_ID: user.id, ALTER_AUTH: "gateway", ALTER_BROWSER: "node",
    ALTER_MAIN_MODEL: "", ALTER_TASK_MODEL: "", ALTER_LLM_ALIASES: "{}", ALTER_LLM_BASE_URL: base + "/gateway/llm/v1" });
  expect(() => process.kill(pid, 0)).toThrow();
  expect(accounts.find(user.id)?.brain).toBe("local");
  expect((await claim(await code(cookie, "brain"))).status).toBe(409);
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toMatchObject({ brain: { location: "local", online: false } });
  expect(await (await call("/gateway/admin/users", "GET", undefined, admin)).json()).toContainEqual(expect.objectContaining({ id: user.id, brain: "local" }));

  const waitRejected = (path: string, credentials: string, version?: number) => new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const ws = new RelayWebSocket(base.replace("http:", "ws:") + path, { headers: { Authorization: "Bearer " + credentials,
      ...(version !== undefined && { [protocolVersionHeader]: String(version) }) } });
    ws.on("error", reject);
    ws.on("unexpected-response", async (_req, response) => {
      resolve({ status: response.statusCode, body: Buffer.concat(await response.toArray()).toString() });
      ws.terminate();
    });
  });
  const unavailable = await call("/api/state", "GET", undefined, cookie);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: "Brain offline", code: "BRAIN_OFFLINE", brain: { location: "local", online: false, name: "laptop" } });
  const page = await call("/app", "GET", undefined, cookie, { Accept: "text/html" });
  expect(page.status).toBe(503);
  expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const html = await page.text();
  expect(html).toContain("你的电脑不在线");
  expect(html).not.toContain("还没有 Brain");
  function connectNode(credential: string) {
    return new RelayWebSocket(base.replace("http:", "ws:") + connectPath, { headers: { Authorization: "Bearer " + credential } });
  }
  async function waitBrainOffline(credential: string) {
    const [close, reason] = await once(connectNode(credential), "close");
    expect(close).toBe(brainOfflineCloseCode);
    return parseBrainClose(close, reason.toString());
  }
  expect(await waitBrainOffline(user.id + ".fake")).toEqual({ code: "BRAIN_OFFLINE", error: "Brain offline" });
  expect((await waitRejected("/gateway/brain/connect", user.id + ".fake")).status).toBe(401);
  for (const [path, credential] of [[connectPath, user.id + ".fake"], ["/gateway/brain/connect", token]] as const) {
    for (const version of [0, protocolVersion + 1]) {
      const notice = await waitRejected(path, credential, version);
      expect(notice.status).toBe(426);
      expect(JSON.parse(notice.body)).toMatchObject({ code: "PROTOCOL_VERSION_MISMATCH", serverProtocolVersion: protocolVersion,
        clientProtocolVersion: version, upgrade: version < protocolVersion ? "node" : "server",
        error: expect.stringContaining(version < protocolVersion ? "请升级节点" : "请升级服务器") });
    }
  }

  const get = (path: string, auth = token) => fetch(base + "/gateway/brain/" + path, { headers: { Authorization: "Bearer " + auth } });
  expect((await get("export", user.id + ".fake")).status).toBe(401);
  expect((await get("settings", user.id + ".fake")).status).toBe(401);
  expect(await (await get("settings")).json()).toEqual({ env });
  for (const item of ["runtime.json", "runtime.tgz"]) {
    const missing = await get(item);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "服务器还没有准备 Brain 运行包" });
  }
  const snapshot = join(dir, "snapshot.tar.gz"), unpacked = join(dir, "unpacked");
  const exported = await get("export");
  expect(exported.status).toBe(200);
  await writeFile(snapshot, Buffer.from(await exported.arrayBuffer()));
  await mkdir(unpacked);
  await unpackBrainArchive(snapshot, unpacked);
  expect((await readdir(unpacked)).sort()).toEqual(["main.sqlite", "models.json"]);
  {
    using db = new DatabaseSync(join(unpacked, "main.sqlite"));
    expect(db.prepare("SELECT value FROM sample").get()?.value).toBe("in WAL");
  }

  const modelBearer = "Bearer " + user.id + ".fixture-node";
  const local = createServer(async (req, res) => {
    if (req.headers["x-alter-gateway-secret"] !== trustSecret) {
      res.writeHead(401).end();
    } else if (req.url === nodeModelPath + "/chat/completions") {
      if (req.method !== "POST" || req.headers.authorization !== modelBearer) return res.writeHead(401).end();
      const payload = await readJson(req) as { model?: string };
      if (payload?.model !== "fixture/model") return res.writeHead(400).end();
      say(res, "local model");
    } else res.end("local Brain");
  });
  const localPort = await listen(local);
  cleanup.push(() => { local.close(); local.closeAllConnections(); });
  const nodes = new WebSocketServer({ server: local, path: connectPath });
  nodes.on("headers", (headers, req) => headers.push(`${nodeAuthenticatedHeader}: ${req.headers.authorization === modelBearer ? 1 : 0}`));
  cleanup.push(() => { for (const socket of nodes.clients) socket.terminate(); nodes.close(); });
  async function attach() {
    const ws = new RelayWebSocket(base.replace("http:", "ws:") + "/gateway/brain/connect",
      { headers: { Authorization: "Bearer " + token, "x-alter-brain-name": encodeURIComponent("工作 Mac"), "x-alter-brain-platform": "darwin" },
        maxPayload: relayMaxPayload });
    relayClient(ws, () => connect({ port: localPort, host: "127.0.0.1", allowHalfOpen: true }));
    cleanup.push(() => ws.terminate());
    await once(ws, "open");
    return ws;
  }
  const first = await attach();
  const replaced = once(first, "close");
  const relay = await attach();
  await replaced;
  expect(await (await call("/api/state", "GET", undefined, cookie)).text()).toBe("local Brain");
  const completion = await call(nodeModelPath + "/chat/completions", "POST", { model: "fixture/model", stream: true }, "", { Authorization: modelBearer });
  expect(completion.headers.get("content-type")).toBe("text/event-stream");
  expect(await completion.text()).toContain("local model");
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toMatchObject({ brain: { location: "local", online: true } });

  const approved = connectNode(modelBearer.slice("Bearer ".length));
  const [upgrade] = await once(approved, "upgrade");
  expect(upgrade.headers[nodeAuthenticatedHeader]).toBeUndefined();
  const outage = once(approved, "close");
  relay.terminate();
  await outage;
  const brain = { location: "local", online: false, name: "工作 Mac", platform: "darwin", lastSeenAt: expect.any(Number) };
  expect(await waitBrainOffline(modelBearer.slice("Bearer ".length))).toMatchObject({ code: "BRAIN_OFFLINE", brain });
  expect(await waitBrainOffline(user.id + ".fake")).toEqual({ code: "BRAIN_OFFLINE", error: "Brain offline" });
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toMatchObject({ brain });
  const nodeHttp = await call(attachmentUploadPath, "POST", undefined, "", { Authorization: modelBearer });
  expect(nodeHttp.status).toBe(503);
  expect(await nodeHttp.json()).toMatchObject({ code: "BRAIN_OFFLINE", brain });
  const unknownHttp = await call(attachmentUploadPath, "POST", undefined, "", { Authorization: `Bearer ${user.id}.fake` });
  expect(await unknownHttp.json()).toEqual({ code: "BRAIN_OFFLINE", error: "Brain offline" });
  await attach();
  const recovered = connectNode(modelBearer.slice("Bearer ".length));
  cleanup.push(() => recovered.terminate());
  await once(recovered, "open");
  expect(await (await call("/gateway/me", "GET", undefined, cookie)).json()).toMatchObject({ brain: { online: true } });

  const cloud = (body: Buffer) => fetch(base + "/gateway/brain/cloud", { method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/gzip" }, body: Uint8Array.from(body) });
  const returned = await cloud(Buffer.from("data"));
  expect(returned.status).toBe(403);
  expect(await returned.json()).toEqual({ error: "云端 Brain 暂未开放" });
  const cancelled = await call("/gateway/brain/cancel-setup", "POST", undefined, "", { Authorization: "Bearer " + token });
  expect(cancelled.status).toBe(409);
  expect(accounts.find(user.id)?.brain).toBe("local");
}, 15_000);

test("routes session and paired node signaling and verifies ICE and RPC access through the user's local Brain tunnel", async () => {
  const { base, call, login, register } = await fixture();
  const user = await register(await login("admin", "password"), "audiouser");
  const cookie = await login(user.username, "password");
  const { code } = await (await call("/gateway/pairing-codes", "POST", { purpose: "brain" }, cookie)).json();
  const claim = await call("/gateway/brain/claim", "POST", { code, name: "Mac" });
  expect(claim.status).toBe(201);
  const { token, trustSecret } = await claim.json();
  vi.stubEnv("ALTER_USER_ID", user.id);
  vi.stubEnv("ALTER_AUTH", "gateway");
  vi.stubEnv("ALTER_GATEWAY_SECRET", trustSecret);
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const dir = await temp();
  const config = gatewayConfig({ ALTER_LLM_BASE_URL: "http://127.0.0.1:1/v1", ALTER_LLM_API_KEY: "offline-key",
    ALTER_MAIN_MODEL: "offline/main", ALTER_TASK_MODEL: "offline/task", ALTER_DATA_DIR: dir });
  const { models, mainModel, taskModel } = await createGatewayModels(config);
  const app = await openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), models, mainModel, taskModel);
  cleanup.push(app.close);
  const brain = await createWebServer(app, { registry: createPluginRegistry([]), password: "", dataDir: dir });
  cleanup.push(brain.close);
  const port = await listen(brain.server);
  const wsBase = base.replace("http:", "ws:");
  const relay = new RelayWebSocket(wsBase + "/gateway/brain/connect", { headers: { Authorization: "Bearer " + token } });
  cleanup.push(() => relay.terminate());
  relayClient(relay, () => connect({ port, host: "127.0.0.1", allowHalfOpen: true }));
  await once(relay, "open");
  const pairing = (await app.nodes.create("Phone"))!;
  const phone = new RelayWebSocket(wsBase + connectPath, { headers: { Authorization: "Bearer " + pairing.token } });
  cleanup.push(() => phone.terminate());
  await once(phone, "open");
  phone.send(JSON.stringify({ type: "hello", protocol: protocolVersion, nodeId: "phone", name: "Phone", platform: "android",
    nodeVersion: "24", roots: [], harnesses: [], tasks: [], plugins: [{ id: "phone", name: "电话", state: "ok", enabled: true, streams: [{ id: "audio", kind: "audio", direction: "duplex" }], tools: [
      { name: "status", effect: "read", directCallers: ["user"], inputSchema: { type: "object" } },
      { name: "restricted", effect: "read", directCallers: ["adapter"], inputSchema: { type: "object" } },
    ] }] } satisfies Hello));
  expect(JSON.parse((await once(phone, "message"))[0]).type).toBe("welcome");
  await app.nodes.setGrant("phone", "stream", true);
  const url = wsBase + "/api/nodes/" + pairing.id + "/streams/phone/audio";
  const headers = { cookie, origin: base };
  const auth = { Authorization: "Bearer " + pairing.token };
  const ice = "/gateway/rtc/ice-servers";
  expect((await call(ice)).status).toBe(401);
  const servers = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] };
  expect(await (await call(ice, "GET", undefined, cookie)).json()).toEqual(servers);
  expect(await (await fetch(base + ice, { headers: auth })).json()).toEqual(servers);
  const forged = { Authorization: auth.Authorization + "x" };
  expect((await fetch(base + ice, { headers: forged })).status).toBe(401);
  expect((await fetch(base + "/api/state", { headers: auth })).status).toBe(401);
  const rpc = base + "/api/nodes/" + pairing.id + "/plugins/phone/tools/status";
  const invoke = (credentials: typeof auth) => fetch(rpc, { method: "POST",
    headers: { ...credentials, "Content-Type": "application/json" }, body: "{}" });
  expect((await invoke(forged)).status).toBe(401);
  const request = invoke(auth);
  const action = JSON.parse((await once(phone, "message"))[0]);
  expect(action.type).toBe("tool.call");
  phone.send(JSON.stringify({ type: "tool.result", callId: action.callId, ok: true, content: "done" }));
  expect(await (await request).json()).toEqual({ output: "done", attachmentIds: [] });
  expect((await fetch(rpc.replace("/status", "/restricted"), { method: "POST", headers: auth })).status).toBe(403);
  for (let i = 0; i < 8; i++) expect((await call(ice, "GET", undefined, cookie)).status).toBe(200);
  expect((await fetch(base + ice, { headers: auth })).status).toBe(429);
  const client = new RelayWebSocket(url, { headers: auth });
  cleanup.push(() => client.terminate());
  await once(client, "open");
  client.send(JSON.stringify({ type: "stream.start", ...servers }));
  const { streamId, type } = JSON.parse((await once(phone, "message"))[0]);
  expect(type).toBe("stream.start");
  const busy = new RelayWebSocket(url, { headers });
  expect((await once(busy, "close"))[0]).toBe(4409);
  phone.send(JSON.stringify({ type: "stream.started", ok: true, streamId }));
  expect(JSON.parse((await once(client, "message"))[0])).toEqual({ type: "stream.ready", streamId });
  const offer = { type: "rtc.signal", signal: { type: "offer", sdp: "offer" } };
  client.send(JSON.stringify(offer));
  expect(JSON.parse((await once(phone, "message"))[0])).toEqual({ ...offer, streamId });
  const answer = { type: "rtc.signal", signal: { type: "answer", sdp: "answer" } };
  phone.send(JSON.stringify({ ...answer, streamId }));
  expect(JSON.parse((await once(client, "message"))[0])).toEqual(answer);
  client.close();
  expect(JSON.parse((await once(phone, "message"))[0])).toEqual({ type: "stream.stop", streamId });
}, 15_000);
