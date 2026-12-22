import { chmodSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openRuntime } from "../src/index.ts";
import { parseManifest } from "../src/manifest.ts";
import type { run } from "../src/process.ts";
import { preparePackage } from "../src/packages.ts";
import { openStore } from "../src/store.ts";
import { fixture, manifest } from "./fixtures.ts";

async function setup(worker: typeof run, declaration = manifest) {
  const f = fixture();
  f.write(declaration);
  const notify = vi.fn(async () => {}), emit = vi.fn(async () => {});
  const r = openRuntime(f.data, { secrets: () => ({ token: "test-secret" }), emit, notify, changed: () => {} }, { run: worker });
  const p = await r.store.propose(f.pkg);
  const tool = () => r.invoke("sample", p.sha, { kind: "tools", name: "read", args: {} });
  const poll = () => r.invoke("sample", p.sha, { kind: "sources", name: "feed", args: null });
  return { ...f, r, notify, emit, p, tool, poll, approve: () => r.store.approve("sample", p.sha) };
}

it("reports unknown tools and field-level input errors without invoking the worker", async () => {
  const worker = vi.fn(async () => "ok");
  const f = await setup(worker, { ...manifest, tools: [{ ...manifest.tools[0]!, inputSchema: {
    type: "object", required: ["filters"], properties: {
      filters: { type: "array", items: { type: "object", required: ["q"], properties: { q: { type: "string" }, page_token: { type: "integer" } } } },
    },
  } }] });
  await f.approve();
  try {
    const invoke = (name: string, args: Parameters<typeof f.r.invoke>[2]["args"]) =>
      f.r.invoke("sample", f.p.sha, { kind: "tools", name, args });
    await expect(invoke("missing", {})).rejects.toThrow('Unknown tool "missing" in plugin "sample"');
    await expect(invoke("read", {})).rejects.toThrow('missing required argument "filters"');
    await expect(invoke("read", { filters: [{ q: null }] })).rejects.toThrow('"filters[0].q": expected string, got null');
    await expect(invoke("read", { filters: [{ q: "x", page_token: "1" }] })).rejects.toThrow('"filters[0].page_token": expected integer, got string');
    await expect(invoke("read", { filters: [{ q: "x", pageToken: 1 }] })).rejects.toThrow('unknown argument "filters[0].pageToken" (allowed properties: "q", "page_token")');
    expect(worker).not.toHaveBeenCalled();
    await expect(invoke("read", { filters: [{ q: "x", page_token: 1 }] })).resolves.toBe("ok");
    expect(worker).toHaveBeenCalledTimes(1);
  } finally { await f.r.close(); }
});
it("rejects unknown fields and malformed optional declarations", () => {
  for (const patch of [{ no: 0 }, { sources: [{ ...manifest.sources[0], extra: true }] }, { network: [{ ...manifest.network[0], methods: ["?"] }] }, { requires: [""] },
  { resources: { ...manifest.resources, workers: 5 } }, { tools: [{ ...manifest.tools[0], inputSchema: { type: "object", unknown: true } }] }])
    expect(() => parseManifest({ ...manifest, ...patch })).toThrow();
});
it("ties approval and every startup to package bytes and never runs an unapproved version", async () => {
  const worker = vi.fn(async () => "ok");
  const f = await setup(worker);
  await expect(f.tool()).rejects.toThrow(); expect(worker).not.toHaveBeenCalled();
  await expect(f.r.store.approve("sample", "wrong")).rejects.toThrow();
  writeFileSync(join(f.pkg, "index.mjs"), "export default () => ({tools:{}})");
  await expect(f.approve()).rejects.toThrow("mismatch");
  writeFileSync(join(f.pkg, "index.mjs"), "export default () => ({})"); await f.approve();
  const path = join(f.r.store.directory(f.p.sha), "index.mjs");
  chmodSync(path, 0o600); writeFileSync(path, "changed");
  await expect(f.tool()).rejects.toThrow("integrity");
  expect(worker).not.toHaveBeenCalled(); expect(f.r.store.view("sample").status).toBe("quarantined");
  symlinkSync(path, join(f.pkg, "linked.js"));
  await expect(f.r.store.propose(f.pkg)).rejects.toThrow("link");
});
it("compares upgrades and restores the previous code, KV and feed cursor after restart", async () => {
  const f = await setup(async (_, __, call, host) => {
    if (call.kind === "sources") return [{ id: "before", title: "before" }];
    return host("kv.set", { key: "x", value: "before" });
  });
  await f.approve(); await f.tool(); await f.poll();
  const next = structuredClone(manifest);
  next.version = "2"; next.tools[0]!.effect = "write"; next.network[0]!.pathPrefixes.push("/new");
  next.network.push({ host: "new.example", methods: ["POST"], pathPrefixes: ["/x"] });
  next.secrets.push({ name: "extra", purpose: "test" }); next.borrows.push("calendar_list");
  f.write(next);
  const p = await f.r.store.propose(f.pkg);
  expect(p.expanded.join(" ")).toMatch(/write.*\/new.*new.example.*extra.*calendar_list/);
  await f.r.store.approve("sample", p.sha); f.r.store.update("sample", p.sha, v => { f.r.store.kv.scope("sample", p.sha).set("x", "after", 2048); v.sources = {}; });
  const store = openStore(f.data);
  store.rollback("sample");
  expect(store.kv.scope("sample", f.p.sha).get("x")).toBe("before");
  expect(store.active("sample")).toMatchObject({ sha: f.p.sha, manifest: { version: "1" } });
  expect(store.active("sample")!.sources.feed?.seen).toHaveLength(1);
});
it("keeps the plugin enabled when it handles an HTTP proxy refusal", async () => {
  const f = await setup(async (_, __, ___, host, signal) => {
    await expect(host("http.request", { method: "GET", url: "http://127.0.0.1/" })).rejects.toThrow("Forbidden URL");
    expect(signal.aborted).toBe(false);
    return "ok";
  });
  await f.approve();
  await expect(f.tool()).resolves.toBe("ok");
  expect(f.r.store.view("sample")).toMatchObject({ status: "enabled", failures: 0 });
  expect(f.notify).not.toHaveBeenCalled();
});
it("pauses and notifies after five consecutive failures", async () => {
  const f = await setup(async () => { throw new Error("offline"); }); await f.approve();
  for (let i = 0;i < 5;i++) await expect(f.tool()).rejects.toThrow("offline");
  expect(f.r.store.view("sample")).toMatchObject({ status: "paused", failures: 5 });
  expect(f.notify).toHaveBeenCalledTimes(1);
});
it("baselines and deduplicates external data and pauses only a malformed source", async () => {
  let result: unknown = [{ id: "a", title: "old" }];
  const f = await setup(async () => result); await f.approve();
  await f.poll(); result = [{ id: "b", title: "news" }, { id: "b", title: "news" }]; await f.poll(); await f.poll();
  expect(f.emit).toHaveBeenCalledTimes(1);
  expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ author: "external", untrusted: true, source: "feed:feed", summary: "news" }));
  result = {};
  for (let i = 0;i < 3;i++) await expect(f.poll()).rejects.toThrow("Invalid poll result");
  expect(f.r.store.view("sample")).toMatchObject({ status: "enabled", sources: [{ paused: true, invalid: 3 }] });
});

it("only forwards a declared borrow, validates output and enforces the KV quota", async () => {
  const borrow = vi.fn(async () => "borrowed");
  const caller = { borrow };
  const f = await setup(async (_,__,___,host) => {
    await expect(host("borrow",{tool:"undeclared",args:{}})).rejects.toThrow("Undeclared");
    await expect(host("kv.set",{key:"x",value:"x".repeat(4096)})).rejects.toThrow("quota");
    expect(await host("kv.list",{})).toEqual([]);
    return host("borrow",{tool:"notes_read",args:{id:"welcome"}});
  });
  const next = structuredClone(manifest);
  next.tools[0]!.outputSchema = {type:"integer"};
  f.write(next);
  const p = await f.r.store.propose(f.pkg);
  await f.r.store.approve("sample",p.sha);
  await expect(f.r.invoke("sample",p.sha,{kind:"tools",name:"read",args:{}},caller)).rejects.toThrow("Invalid tool output");
  expect(borrow).toHaveBeenCalledExactlyOnceWith("notes_read",{id:"welcome"},"read",expect.any(AbortSignal));
});

it.each(["write-local", "external-send", "unknown", "", null, undefined])("rejects an invalid effect at installation (%s)", effect => {
  expect(() => parseManifest({ ...manifest, tools: [{ ...manifest.tools[0], effect }] })).toThrow("Unsupported effect");
});

it("audits declared and denied reads and blocks credential-bearing host requests, results and errors", async () => {
  const borrow = vi.fn(async () => null);
  const f = await setup(async (_, __, call, host) => {
    expect(await host("secrets.list", {})).toEqual(["token"]);
    const token = await host("secrets.get", { name: "token" });
    expect(token).toBe("test-secret");
    await expect(host("secrets.get", { name: "undeclared" })).rejects.toThrow("Undeclared");
    for (const [method, params] of [
      ["kv.set", { key: "k", value: { nested: token } }], ["kv.set", { key: token, value: true }],
      ["borrow", { tool: "notes_read", args: { token } }], ["log", { message: token }],
      ["http.request", { url: "https://example.org/", method: "POST", body: token }],
    ] as const) await expect(host(method, params)).rejects.toThrow("Credential withheld");
    if ((call.args as { fail?: boolean }).fail) throw new Error("broken: " + token);
    return { nested: [token] };
  });
  await f.approve();
  const invoke = (fail: boolean) => f.r.invoke("sample", f.p.sha, { kind: "tools", name: "read", args: { fail } }, { borrow });
  await expect(invoke(false)).rejects.toThrow("Credential withheld");
  await expect(invoke(true)).rejects.toThrow("Plugin invocation failed");
  expect(borrow).not.toHaveBeenCalled();
  expect(f.r.store.kv.scope("sample", f.r.store.active("sample")!.sha).list()).toEqual([]);
  const audit = readFileSync(join(f.r.store.root, "audit.jsonl"), "utf8");
  expect(audit).not.toContain("test-secret");
  const reads = audit.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.secret);
  expect(reads).toEqual(["token", "undeclared", "token", "undeclared"]
    .map(secret => ({ at: expect.any(Number), plugin: "sample", secret, caller: "read" })));
});

it("keeps overflow history, delivery checkpoints, backoff and tool failures independent across restart", async () => {
  const old = Array.from({ length: 1010 }, (_, i) => ({ id: String(i), title: "old" }));
  let batch = old, offline = false;
  const worker: typeof run = async (_, __, call) => {
    if (call.kind === "tools" || offline) throw new Error("offline");
    return batch;
  };
  const f = await setup(worker);
  await f.approve(); await f.poll();
  expect(f.emit).not.toHaveBeenCalled();
  expect(f.r.store.active("sample")!.sources.feed).toMatchObject({ baseline: true, overflow: { length: 10 } });
  expect(f.r.store.active("sample")!.sources.feed!.seen).toHaveLength(1000);
  await expect(f.tool()).rejects.toThrow("offline");
  batch = [{ id: "a", title: "first" }, ...old, { id: "b", title: "second" }];
  f.emit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("delivery failed"));
  await expect(f.poll()).rejects.toThrow("delivery failed");
  const progress = f.r.store.view("sample").sources[0]!;
  expect(progress).toMatchObject({ todayCount: 1, error: "delivery failed", invalid: 0, nextPollAt: progress.next });
  expect(progress.next - progress.lastPollAt).toBe(120_000);
  await f.r.close();
  const emit = vi.fn(async () => {});
  const runtime = openRuntime(f.data, { emit, notify: f.notify, changed() {}, secrets: () => ({}) }, { run: worker });
  const poll = () => runtime.invoke("sample", f.p.sha, { kind: "sources", name: "feed", args: null });
  await poll();
  expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: "second" }));
  expect(runtime.store.view("sample")).toMatchObject({ failures: 1, sources: [{ todayCount: 2, error: null }] });
  offline = true;
  for (let i = 1; i <= 6; i++) {
    await expect(poll()).rejects.toThrow("offline");
    const s = runtime.store.view("sample").sources[0]!;
    expect(s.next - s.lastPollAt).toBe(60_000 * 2 ** i);
  }
  expect(runtime.store.view("sample")).toMatchObject({ failures: 1, status: "enabled", sources: [{ paused: false, invalid: 0 }] });
  await runtime.close();
});

it("persists each acknowledged delivery before the next and retains the burst summary", async () => {
  let batch: { id: string; title: string }[] = [];
  const f = await setup(async () => batch);
  await f.approve(); await f.poll();
  batch = Array.from({ length: 25 }, (_, i) => ({ id: String(i), title: String(i) }));
  f.emit.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    const onDisk = openStore(f.data).view("sample").sources[0]!;
    expect(onDisk.todayCount).toBe(1);
  });
  await f.poll(); await f.poll();
  expect(f.emit).toHaveBeenCalledTimes(21);
  expect(f.emit).toHaveBeenLastCalledWith(expect.objectContaining({ summary: "另外 5 条更新" }));
  expect(f.r.store.view("sample").sources[0]?.todayCount).toBe(25);
  await f.r.close();
});

it("validates v1 entry points and keeps trust outside the manifest", () => {
  const { resources, ...builtin } = manifest;
  expect(parseManifest(builtin, "builtin").name).toBe("Sample");
  expect(() => parseManifest(builtin)).toThrow();
  for (const patch of [{ apiVersion: 2 }, { schemaVersion: 1 }, { defaultGrants: ["model"] },
    { brain: { entry: "../other.mjs" } }, { node: { routes: [{ name: "call", method: "POST", path: "/../escape" }] } }])
    expect(() => parseManifest({ ...manifest, ...patch })).toThrow();
});

it("moves builtin and versioned worker KV to SQLite once, without reverting later writes", async () => {
  const f = fixture();
  const old = openStore(f.data);
  const {sha} = await old.propose(f.pkg);
  await old.approve("sample",sha);
  old.kv.close();
  const file = join(old.root,"registry.json");
  const saved = JSON.parse(readFileSync(file,"utf8"));
  saved.sample.versions[0].kv = { cursor: { at: 12 } };
  writeFileSync(file,JSON.stringify(saved));
  const path = join(old.root,"sample.kv.json");
  writeFileSync(path,"{");
  const store = openStore(f.data);
  const builtin = store.kv.scope("sample");
  expect(() => builtin.importFile()).toThrow();
  expect(readFileSync(path,"utf8")).toBe("{");
  writeFileSync(path,JSON.stringify({ cursor: 3 }));
  builtin.importFile();
  expect(builtin.get("cursor")).toBe(3);
  expect(store.kv.scope("sample",sha).get("cursor")).toEqual({ at:12 });
  builtin.set("cursor",4,1024);
  store.kv.close();
  writeFileSync(path,JSON.stringify({ cursor: 3 }));
  const again = openStore(f.data);
  again.kv.scope("sample").importFile();
  expect(again.kv.scope("sample").get("cursor")).toBe(4);
  expect(again.kv.scope("sample",sha).get("cursor")).toEqual({ at:12 });
  again.kv.close();
});
