import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { installedPlugins } from "../src/plugins.ts";
import { setup, stream } from "./web-fixture.ts";

it("approves the proposed bytes only via authenticated plugin management and preserves the generic plugin list", async () => {
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "off" }));
  const path = join(web.dir, "local");
  mkdirSync(path); writeFileSync(join(path, "index.mjs"), "export default {tools:{get:()=>1}}");
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ schemaVersion: 1, id: "demo", version: "1", displayName: "Demo", description: "test",
    tools: [{ name: "get", description: "get", effect: "read", inputSchema: { type: "object" } }], sources: [], network: [], borrows: [],
    secrets: [], resources: { memoryMB: 128, storageKB: 10, timeoutMs: 1000 } }));
  const base = "/api/ext-plugins", endpoint = base + "/demo";
  expect((await web.post(base + "/install", { path })).status).toBe(401);
  await web.login();
  const events = await stream(web.read);
  await events.seen(e => e.event === "ext-plugins" && e.data.length === 0);
  const response = await web.post(base + "/install", { path });
  expect(response.status).toBe(201);
  const { sha, summary, codeUrl, dependencies, manifest } = await response.json();
  expect(manifest.tools).toMatchObject([{ name: "get", description: "get", effect: "read" }]);
  expect(await (await web.read(base)).json()).toMatchObject([{ pending: { manifest } }]);
  expect(summary.split("\n")[0]).toBe("此插件以你的权限运行，可以读写文件、联网、执行命令");
  expect(codeUrl).toMatch(/^file:/);
  expect(dependencies).toEqual({});
  await events.seen(e => e.event === "ext-plugins" && e.data.some(p => p.pending?.sha === sha));
  expect((await web.post("/api/permissions/" + sha, { decision: "task-full" })).status).toBe(400);
  expect((await web.post(endpoint + "/enable", {})).status).toBe(400);
  const user = join(web.dir, "config/user.yaml");
  const original = readFileSync(user, "utf8");
  const override = (enabled: boolean) => writeFileSync(user, original + "\nplugins: { ext-demo: { enabled: " + enabled + " } }\n");
  override(true);
  await web.app.syncSettings();
  expect((await web.post(endpoint + "/approve", { sha: "wrong" })).status).toBe(400);
  expect(web.app.capabilities.toolActions.has("ext-demo_get")).toBe(false);
  expect((await web.post(endpoint + "/approve", { sha })).status).toBe(204);
  expect(await (await web.read("/api/plugins")).json()).toContainEqual(expect.objectContaining({
    id: "ext-demo", provides: { channels: [], capabilities: ["ext-demo_get"], sources: [], skills: [] } }));
  expect(web.app.capabilities.toolActions.get("ext-demo_get")?.effect).toBe("read");
  override(false);
  await web.app.syncSettings();
  expect(web.app.capabilities.toolActions.has("ext-demo_get")).toBe(false);
  expect(await (await web.read(base)).json()).toMatchObject([{ status: "disabled" }]);
  writeFileSync(user, original);
  await web.app.syncSettings();
  expect(web.app.capabilities.toolActions.has("ext-demo_get")).toBe(true);
  const feedback = async () => (await web.app.feedback.more()).filter(q => q.multi);
  expect(await feedback()).toEqual([]);
  await web.app.borrowSource("example", "ext-demo_get", {}, AbortSignal.timeout(5000));
  expect(await feedback()).toEqual([]);
  expect((await web.post(endpoint + "/disable", {})).status).toBe(204);
  expect(web.app.capabilities.toolActions.has("ext-demo_get")).toBe(false);
  expect(await (await web.read("/api/plugins")).json()).toContainEqual(expect.objectContaining({ id: "ext-demo", status: { state: "off", detail: "disabled" } }));
  expect((await web.post(endpoint + "/enable")).status).toBe(204);
  writeFileSync(join(path, "index.mjs"), "export default {tools:{get:()=>2}}");
  const next = await (await web.post(base + "/install", { path })).json();
  expect((await web.post(endpoint + "/reject")).status).toBe(204);
  expect((await web.post(endpoint + "/approve", {sha:next.sha})).status).toBe(400);
  await web.post(base + "/install", { path });
  expect((await web.post(endpoint + "/approve", {sha:next.sha})).status).toBe(204);
  expect((await web.post(endpoint + "/rollback", {sha})).status).toBe(204);
  expect(await (await web.read(base)).json()).toMatchObject([{active:sha}]);
  expect((await fetch(web.base + endpoint, { method:"DELETE", headers:{cookie:web.sessionCookie(), "content-type":"application/json"} })).status).toBe(204);
  expect(await (await web.read(base)).json()).toEqual([]);
});

it("lists external plugin status without calculating source history", async () => {
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) => {
    const manifest = { id: "fixture", displayName: "Fixture", version: "1", tools: [], secrets: [], borrows: [], sources: [{ name: "feed" }] };
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: app.timeZone }).format(new Date());
    const version = { manifest, sha: "fixture", status: "disabled", userApproved: true, sources: { feed: { baseline: true, count: 1, day } } };
    mkdirSync(join(dir, "plugins"));
    writeFileSync(join(dir, "plugins", "registry.json"), JSON.stringify({ fixture: { versions: [version] } }));
    return installedPlugins(app, dir, { ALTER_BROWSER: "off" });
  });
  await web.login();
  const formatter = vi.spyOn(Intl, "DateTimeFormat");
  try {
    expect(await (await web.read("/api/plugins")).json()).toContainEqual(expect.objectContaining({ id: "ext-fixture",
      provides: { channels: [], capabilities: [], sources: ["feed"], skills: [] }, status: { state: "off", detail: "disabled" } }));
    expect(formatter).not.toHaveBeenCalled();
  } finally { formatter.mockRestore(); }
  expect(await (await web.read("/api/ext-plugins")).json()).toMatchObject([{ sources: [{ todayCount: 1 }] }]);
});

it("runs an unattended source borrow as its own restricted task through the broker", async () => {
  const web = await setup();
  const result = await web.app.borrowSource("example", "notes_read", { id: "welcome" }, AbortSignal.timeout(5000));
  expect(result).toBe("Remember the planning meeting.");
  const { Audit, context } = await import("@alter/core");
  const audit = await web.app.harness.snapshot(Audit, web.app.main.id, context);
  expect(audit?.entries).toContainEqual(expect.objectContaining({ borrower: "example", tool: "notes_read", decision: "allow" }));
  await expect(web.app.borrowSource("example", "outbox_send", { message: "fixture" }, AbortSignal.timeout(5000))).rejects.toThrow();
  expect(web.app.demo.outbox).toEqual([]);
});

it("publishes external source checkpoints over HTTP and SSE and awaits graceful disable", async () => {
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "off" }));
  const path = join(web.dir, "feed"), marker = join(web.dir, "feed-closed");
  mkdirSync(path);
  writeFileSync(join(path, "index.mjs"), `
    import { writeFileSync } from "node:fs";
    export default { sources: { feed: () => [{id:"old", title:"baseline"}] },
      close: () => writeFileSync(${JSON.stringify(marker)}, "closed") };
  `);
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ schemaVersion: 1, id: "feed", version: "1", displayName: "Feed", description: "test",
    tools: [], sources: [{ name: "feed", minIntervalSeconds: 60 }], secrets: [], borrows: [],
    resources: { memoryMB: 128, storageKB: 0, timeoutMs: 5000 } }));
  await web.login();
  const base = "/api/ext-plugins", events = await stream(web.read);
  const { sha } = await (await web.post(base + "/install", { path })).json();
  expect((await web.post(base + "/feed/approve", { sha })).status).toBe(204);
  await events.seen(e => e.event === "ext-plugins" && (e.data[0]?.sources[0]?.lastPollAt ?? 0) > 0);
  const [installed] = await (await web.read(base)).json();
  const s = installed.sources[0];
  expect(s).toMatchObject({ name: "feed", paused: false, invalid: 0, error: null, todayCount: 0,
    next: s.lastPollAt + 60_000, nextPollAt: s.lastPollAt + 60_000 });
  expect((await web.post(base + "/feed/disable", {})).status).toBe(204);
  expect(readFileSync(marker, "utf8")).toBe("closed");
  expect(await (await web.read(base)).json()).toMatchObject([{ sources: [{ nextPollAt: null, lastPollAt: s.lastPollAt }] }]);
});

it("checks worker notifications under the installed plugin identity on every publish", async () => {
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "off" }));
  await web.login();
  const path = join(web.dir, "notifier");
  mkdirSync(path);
  writeFileSync(join(path, "index.mjs"), `export default {tools:{run: async (_, ctx) => {
    try { await ctx.notifications.publish({ id: "activity", title: "worker notice", ongoing: true }); }
    catch (err) { return err.message; }
    return "published";
  }}}`);
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ schemaVersion: 1, id: "notifier", version: "1",
    displayName: "Notifier", description: "test", hostCapabilities: [{ capability: "notify.live", purpose: "activity" }],
    tools: [{ name: "run", description: "run", effect: "read", inputSchema: { type: "object" } }], sources: [], borrows: [],
    secrets: [], resources: { memoryMB: 128, storageKB: 10, timeoutMs: 5000 } }));
  const { sha } = await (await web.post("/api/ext-plugins/install", { path })).json();
  expect((await web.post("/api/ext-plugins/notifier/approve", { sha })).status).toBe(204);
  const invoke = () => web.app.borrowSource("example", "ext-notifier_run", {}, AbortSignal.timeout(5000));
  await invoke();
  expect((await (await web.read("/api/plugin-grants/ledger")).json()).items)
    .toMatchObject([{ pluginId: "ext-notifier", result: "deny", reason: "not_granted", nodeId: null }]);
  expect((await web.post("/api/plugin-grants", { pluginId: "ext-notifier", capability: "notify.live", granted: true })).ok).toBe(true);
  await invoke();
  expect((await web.state()).notifications).toContainEqual(expect.objectContaining({ title: "worker notice", ongoing: true }));
  expect((await fetch(web.base + "/api/ext-plugins/notifier", { method: "DELETE",
    headers: { cookie: web.sessionCookie(), "content-type": "application/json" } })).status).toBe(204);
  expect((await (await web.read("/api/plugin-grants/ledger?limit=1")).json()).items)
    .toMatchObject([{ pluginId: "ext-notifier", result: "revoke", reason: "uninstall" }]);
});
