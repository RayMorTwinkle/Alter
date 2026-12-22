import { delta, say } from "../../../packages/core/test/fixtures/gateway.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { installedPlugins } from "../src/plugins.ts";
import { setup, stream } from "./web-fixture.ts";

it("approves the proposed bytes only via authenticated plugin management and preserves the generic plugin list", async () => {
  const web = await setup(undefined, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "off" }));
  const path = join(web.dir, "local");
  mkdirSync(path); writeFileSync(join(path, "index.mjs"), "export default () => ({tools:{get:()=>1}})");
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ apiVersion: 1, brain: { entry: "./index.mjs" }, id: "demo", version: "1", name: "Demo", description: "test",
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
  await web.app.borrowSource("example", "ext-demo_get", {}, AbortSignal.timeout(5000));
  expect((await web.post(endpoint + "/disable", {})).status).toBe(204);
  expect(web.app.capabilities.toolActions.has("ext-demo_get")).toBe(false);
  expect(await (await web.read("/api/plugins")).json()).toContainEqual(expect.objectContaining({ id: "ext-demo", status: { state: "off", detail: "disabled" } }));
  expect((await web.post(endpoint + "/enable")).status).toBe(204);
  writeFileSync(join(path, "index.mjs"), "export default () => ({tools:{get:()=>2}})");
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
    const manifest = { id: "fixture", name: "Fixture", version: "1", tools: [], secrets: [], borrows: [], sources: [{ name: "feed" }] };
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
    export default () => ({ sources: { feed: () => [{id:"old", title:"baseline"}] },
      close: () => writeFileSync(${JSON.stringify(marker)}, "closed") });
  `);
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ apiVersion: 1, brain: { entry: "./index.mjs" }, id: "feed", version: "1", name: "Feed", description: "test",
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
  writeFileSync(join(path, "index.mjs"), `export default () => ({tools:{run: async (_, ctx) => {
    try { await ctx.notifications.publish({ id: "activity", title: "worker notice", ongoing: true }); }
    catch (err) { return err.message; }
    return "published";
  }}})`);
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ apiVersion: 1, brain: { entry: "./index.mjs" }, id: "notifier", version: "1",
    name: "Notifier", description: "test", hostCapabilities: [{ capability: "notify.live", purpose: "activity" }],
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

it("runs a real worker through model and notification grants and a shared daily quota", async () => {
  const requests: { model: string; tools: string[]; text: string }[] = [];
  const web = await setup(({ model, tools, messages }, res) => {
    requests.push({ model, tools: tools?.map(t => t.function.name).sort() ?? [], text: messages.at(-1)!.content });
    say(res, "明早回电");
  }, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "off" }));
  await web.login();
  const path = join(web.dir, "assistant");
  mkdirSync(path);
  writeFileSync(join(path, "index.mjs"), `export default () => ({tools:{run: async (_, ctx) => {
    const text = await ctx.model({chain:"main",prompt:"总结转写：明早回电话"});
    await ctx.model({chain:"task",prompt:"总结转写：明早回电话"});
    return ctx.notifications.publish({id:"done",title:text,body:"done"});
  }}})`);
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ apiVersion: 1, brain: { entry: "./index.mjs" }, id: "assistant", version: "1",
    name: "Assistant", description: "test", hostCapabilities: ["model", "notify"].map(capability => ({ capability, purpose: "来电处理" })),
    tools: [{ name: "run", description: "run", effect: "read", inputSchema: { type: "object" } }], sources: [], borrows: [],
    secrets: [], resources: { memoryMB: 256, storageKB: 10, timeoutMs: 15000 } }));
  const { sha } = await (await web.post("/api/ext-plugins/install", { path })).json();
  expect((await web.post("/api/ext-plugins/assistant/approve", { sha })).status).toBe(204);
  const pluginId = "ext-assistant", base = "/api/plugin-grants";
  for (const capability of ["model", "notify"])
    expect((await web.post(base, { pluginId, capability, granted: true })).status).toBe(200);
  expect((await web.post(base + "/usage", { pluginId, dailyTokenLimit: 20, dailyCallLimit: 2000 })).status).toBe(200);
  await web.app.borrowSource("example", "ext-assistant_run", {}, AbortSignal.timeout(15000));
  expect(requests).toEqual([
    { model: "offline/main", tools: [], text: "总结转写：明早回电话" },
    { model: "offline/task", tools: [], text: "总结转写：明早回电话" },
  ]);
  const state = await web.state();
  expect(state.notifications).toContainEqual(expect.objectContaining({ title: "明早回电", body: "done" }));
  expect((await (await web.read(base + "/usage")).json()).plugins).toContainEqual(expect.objectContaining({
    pluginId, usedCalls: 2, usedTokens: 22, dailyCallLimit: 2000, inputTokens: 16, outputTokens: 6 }));
  await expect(web.app.pluginHost(pluginId).model({ chain: "task", prompt: "再试" })).rejects.toThrow("quota_exceeded");
  expect((await (await web.read(base + "/ledger?limit=1")).json()).items).toMatchObject([
    { pluginId, result: "deny", reason: "quota_exceeded", usage: { usedCalls: 2, usedTokens: 22, dailyCallLimit: 2000 } }]);
}, 25000);

it("bounds built-in host AI across concurrent calls, and stops on revocation", async () => {
  let calls = 0, hold = false;
  const web = await setup((_, res) => {
    calls++;
    if (hold) return;
    say(res, "ok");
  });
  const id = "assistant";
  await web.app.replacePlugin(id, { capability: { id, actions: [] }, tools: [], hostCapabilities: [
    { capability: "model", purpose: "summary" },
  ] });
  const host = web.app.pluginHost(id);
  const model = () => host.model({ chain: "task", prompt: "text" });
  await web.app.nodes.setGrant(id, "model", true);
  expect(await web.app.pluginAI.configure(id, 2000000, 1)).toBe("ok");
  const pair = await Promise.allSettled([model(), model()]);
  expect(pair.filter(p => p.status === "fulfilled")).toHaveLength(1);
  expect(calls).toBe(1);
  await expect(model()).rejects.toThrow("quota_exceeded");
  expect((await web.app.nodes.grantLedger(100, 1)).items[0]).toMatchObject({ reason: "quota_exceeded", capability: "model" });
  hold = true;
  await web.app.pluginAI.configure(id, 2000000, 10);
  const running = Promise.allSettled([model(), model()]);
  await expect.poll(() => calls, { timeout: 10000 }).toBe(3);
  await web.app.nodes.setGrant(id, "model", false);
  expect((await running).map(r => r.status === "rejected" && r.reason.message)).toEqual(["cancelled", "cancelled"]);
}, 25000);

it("validates built-in JSON, meters a cancelled first delta and isolates sync namespaces", async () => {
  const web = await setup(({ messages }, res) => {
    if (messages.at(-1)?.content === "wait") return delta(res, { content: "first" });
    say(res, messages[0]?.content.includes('"required"') ? '{"n":2}' : "plain");
  });
  for (const id of ["first", "second"]) {
    await web.app.replacePlugin(id, { capability: { id, actions: [] }, tools: [], hostCapabilities: [
      { capability: "model", purpose: "test" }, { capability: "sync", purpose: "test" },
    ] });
    for (const cap of ["sync", "model"]) await web.app.nodes.setGrant(id, cap, true);
  }
  const host = web.app.pluginHost("first");
  await host.sync({ op: "set", key: "x", value: 1 });
  expect(await web.app.pluginHost("second").sync({ op: "read" })).toEqual({ version: 0, documents: {} });
  await expect(host.sync({ op: "set", key: "x", value: "a".repeat(32768) })).rejects.toThrow("storage_exceeded");
  const input = { chain: "task", prompt: "extract" } as const;
  const schema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };
  expect(await host.model({ ...input, schema })).toEqual({ n: 2 });
  await expect(host.model({ ...input, schema: { ...schema, properties: { n: { type: "string" } } } })).rejects.toThrow("structured_schema_mismatch");
  await expect(host.model({ ...input, schema: { type: "object" } })).rejects.toThrow("structured_invalid_json");
  await expect(host.model({ ...input, schema: { bogus: true } })).rejects.toThrow("invalid_schema");
  const abort = new AbortController(), chunks: string[] = [];
  await expect(host.model({ ...input, prompt: "wait" }, abort.signal, chunk => { chunks.push(chunk); abort.abort(); })).rejects.toThrow("cancelled");
  expect(chunks).toEqual(["first"]);
  await web.app.nodes.setGrant("first", "model", false);
  await expect(host.model(input)).rejects.toThrow("not_granted");
  expect((await web.app.nodes.grantLedger(100, 1)).items[0]).toMatchObject({ result: "deny", usage: { usedCalls: 6 } });
}, 20000);

it("streams to a real worker before completion and delivers validated JSON and snapshots", async () => {
  const web = await setup(({ messages }, res) => {
    if (messages.at(-1)?.content === "wait") return delta(res, { content: "first" });
    say(res, '{"ok":true}');
  }, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: "off" }));
  await web.login();
  const path = join(web.dir, "consumer");
  mkdirSync(path);
  writeFileSync(join(path, "index.mjs"), `export default () => ({tools:{run: async (_, ctx) => {
    const input = {chain:"main",prompt:"wait"};
    const stop = new AbortController();
    let text = "";
    const error = await ctx.model(input, stop.signal, chunk => { text += chunk; stop.abort(); }).catch(e => e.message);
    if (error === "not_granted") return error;
    const result = await ctx.model({...input,prompt:"json",schema:{type:"object",properties:{ok:{type:"boolean"}},required:["ok"]}});
    await ctx.sync({op:"set", key:"x", value:result.ok});
    const end = new AbortController();
    let seen;
    await ctx.sync({op:"subscribe"}, end.signal, s => { seen=s.documents.x; end.abort(); }).catch(() => {});
    return ctx.notifications.publish({id:"done",title:JSON.stringify([text,error,seen])});
  }}})`);
  const caps = ["model", "sync", "notify"];
  writeFileSync(join(path, "alter-plugin.json"), JSON.stringify({ apiVersion: 1, brain: { entry: "./index.mjs" }, id: "consumer", version: "1",
    name: "Consumer", description: "test", hostCapabilities: caps.map(capability => ({ capability, purpose: "test" })),
    tools: [{ name: "run", description: "run", effect: "read", inputSchema: { type: "object" } }], sources: [], borrows: [],
    secrets: [], resources: { memoryMB: 256, storageKB: 10, timeoutMs: 15000 } }));
  const { sha } = await (await web.post("/api/ext-plugins/install", { path })).json();
  expect((await web.post("/api/ext-plugins/consumer/approve", { sha })).status).toBe(204);
  for (const cap of caps) await web.app.nodes.setGrant("ext-consumer", cap, true);
  const invoke = () => web.app.borrowSource("example", "ext-consumer_run", {}, AbortSignal.timeout(15000));
  await invoke();
  expect((await web.state()).notifications).toContainEqual(expect.objectContaining({ title: '["first","cancelled",true]' }));
  await web.app.nodes.setGrant("ext-consumer", "model", false);
  await invoke();
  expect((await web.app.nodes.grantLedger(100, 1)).items[0]).toMatchObject({
    pluginId: "ext-consumer", capability: "model", result: "deny", reason: "not_granted", usage: { usedCalls: 4 },
  });
}, 25000);

it("links multi-turn model usage and grants, then denies after token settlement", async () => {
  const web = await setup(({ messages }, res) => {
    expect(messages.map(m => m.role)).toEqual(["user", "assistant", "user"]);
    say(res, "ok");
  });
  const id = "dialogue";
  await web.app.replacePlugin(id, { capability: { id, actions: [] }, tools: [],
    hostCapabilities: [{ capability: "model", purpose: "dialogue" }] });
  await web.app.nodes.setGrant(id, "model", true);
  await web.app.pluginAI.configure(id, 1, 2000);
  const host = web.app.pluginHost(id);
  const run = () => host.model({ chain: "task", thread: "demo-1", messages: [
    { role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "next" },
  ] });
  expect(await run()).toBe("ok");
  await expect(run()).rejects.toMatchObject({ code: "quota", retryable: false });
  const [deny, allow] = (await web.app.nodes.grantLedger(100, 2)).items;
  expect(deny).toMatchObject({ errorCode: "quota", thread: "demo-1", usage: { usedCalls: 1, usedTokens: 11 } });
  expect(allow).toMatchObject({ callId: expect.any(String), thread: "demo-1", nodeId: null });
});

it("isolates a broken manifest and a throwing builtin init while starting a healthy neighbor", async () => {
  const { externalPlugins } = await import("../src/ext-plugins.ts");
  const { openSecrets } = await import("../src/secrets.ts");
  const web = await setup();
  const root = join(web.dir, "fixtures");
  for (const name of ["bad", "broken", "healthy"]) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "alter-plugin.json"), name === "bad" ? "{" : JSON.stringify({
      apiVersion: 1, id: name, version: "1", name, description: "test", brain: { entry: "./index.mjs" },
      node: { sources: [{ sourceId: name, name: "messages" }] },
    }));
    writeFileSync(join(dir, "index.mjs"), `export default () => ({
      init() { ${name === "broken" ? 'throw Error("bad init token=should-not-appear")' : 'return'} },
      nodeSources: { messages: () => "consume" }
    })`);
  }
  const loader = externalPlugins(web.app, root, openSecrets(root), {}, root);
  try {
    await loader.start();
    expect(loader.failed().sort()).toEqual(["bad", "broken"]);
    const audit = readFileSync(join(root, "plugins/audit.jsonl"), "utf8");
    expect(audit).toContain("bad init");
    expect(audit).not.toContain("should-not-appear");
    await web.login();
    expect((await web.state()).notifications.filter(n => n.title.includes("插件加载失败"))).toHaveLength(2);
  } finally { await loader.close(); }
});
