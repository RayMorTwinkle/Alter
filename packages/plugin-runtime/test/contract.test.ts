import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HostError } from "@alter/core";
import { openRuntime } from "../src/index.ts";
import { fixture, manifest } from "./fixtures.ts";

it.each(["direct", "worker"])("runs the same scoped SDK contract via %s", async mode => {
  const f = fixture(), entry = join(f.pkg, "index.mjs");
  const spec = { ...manifest, sources: [], node: { streams: ["audio"], routes: [
    { name: "probe", method: "POST" as const, path: "/probe" },
  ] }, tools: [] };
  f.write(spec);
  writeFileSync(entry, `
    export default () => ({
      async init(ctx) { if (ctx.nodeId !== null) throw Error("init must be unbound"); await ctx.kv.set("count", 0); },
      nodeRoutes: { async probe(args, ctx) {
        const [count] = await Promise.all(Array.from({length: 24}, () => ctx.kv.get("count")));
        await ctx.kv.set("count", count + 1);
        const chunks = [];
        for await (const bytes of ctx.speech.tts({ text: "hello" })) chunks.push(...bytes);
        let refused = false;
        try { await ctx.channel.answer("request","always"); } catch { refused = true; }
        if (!refused) throw Error("Undeclared channel");
        let code;
        try { await ctx.speech.asr({ wav: new Uint8Array(46) }); }
        catch (e) { code = [e.code, e.retryable, e.message]; }
        return { status: 200, body: { count, chunks, code, target: ctx.stream.target("audio") } };
      } }
    });`);
  const runtime = openRuntime(f.data, {
    secrets: () => ({}), changed() {}, async notify() {}, async emit() {},
    async channel() { return true; },
    speech: () => ({
      async transcribe() { throw new HostError("quota_exceeded", "quota"); },
      async streamPcm(node, _, signal, write) {
        expect(node).toBe("mobile");
        expect(signal.aborted).toBe(false);
        await write(Uint8Array.of(1, 2));
        await write(Uint8Array.of(3, 4));
      },
    }),
  });
  const local = runtime.builtin({ entry, manifest: spec });
  try {
    const { sha } = await runtime.store.propose(f.pkg);
    await runtime.store.approve(spec.id, sha);
    if (mode === "direct") await local.invoke({ kind: "init", name: "init", args: null }, AbortSignal.timeout(3000));
    const call = { kind: "nodeRoutes" as const, nodeId: "mobile", name: "probe", args: {} };
    for (const count of [0, 1]) {
      const result = mode === "worker" ? await runtime.invoke(spec.id, sha, call) : await local.invoke(call, AbortSignal.timeout(3000));
      expect(result).toEqual({ status: 200, body: { count, chunks: [1, 2, 3, 4],
        code: ["quota", false, "quota_exceeded"], target: { pluginId: spec.id, nodeId: "mobile", streamId: "audio" } } });
    }
  } finally { await local.close(); await runtime.close(); }
});

it("isolates a malformed manifest from the next directory", async () => {
  const { discover } = await import("../src/index.ts");
  const { mkdirSync } = await import("node:fs");
  const f = fixture();
  for (const id of ["bad", "ok"]) {
    mkdirSync(join(f.pkg, id));
    writeFileSync(join(f.pkg, id, "alter-plugin.json"), id === "bad" ? "{" : JSON.stringify(manifest));
    writeFileSync(join(f.pkg, id, "index.mjs"), "");
  }
  const errors: string[] = [];
  expect(discover(f.pkg, id => errors.push(id))).toHaveLength(1);
  expect(errors).toEqual(["bad"]);
});

it.each(["direct", "worker"])("keeps attachment ASR and scheduled calls scoped via %s", async mode => {
  const { openRecords } = await import("@alter/core");
  const records = openRecords(":memory:", Date.now, () => 30);
  const f = fixture(), entry = join(f.pkg, "index.mjs");
  const spec = { ...manifest, tools: [], sources: [], tasks: [{ name: "process" }],
    records: [{ kind: "clip", name: "片段", statuses: [{ name: "new", label: "新建" }], fields: [{ name: "text", label: "转写" }] }],
    hostCapabilities: [{ capability: "records" as const, purpose: "store" }, { capability: "schedule" as const, purpose: "run" }],
    node: { routes: [{ name: "save", method: "POST" as const, path: "/save" }] } };
  f.write(spec);
  writeFileSync(entry, `export default () => ({
    nodeRoutes: { async save(_, ctx) {
      await ctx.records.create({ id: "one", kind: "clip", status: "new" });
      await ctx.records.append("one", 0, new Uint8Array(960), true, "pcm48");
      await ctx.schedule("process", "one", 1);
      return { status: 200, body: null };
    } },
    tasks: { async process({key}, ctx) {
      const bound = await ctx.forRecord(key);
      const raw = await bound.speech.asr({ recordId: key, from: 0 });
      await bound.records.update(key, { raw });
    } }
  })`);
  const runtime = openRuntime(f.data, { records, authorize: async () => null,
    secrets: () => ({}), changed() {}, async notify() {}, async emit() {},
    async channel() { return true; },
    speech: () => ({ async transcribe(wav, _, node) {
      expect(node).toBe("device"); expect(wav.length).toBe(364); return "heard";
    }, async streamPcm() {} }),
  });
  const local = runtime.builtin({ entry, manifest: spec });
  try {
    const { sha } = await runtime.store.propose(f.pkg);
    await runtime.store.approve(spec.id, sha);
    const invoke = (call: import("../src/index.ts").Invoke) => mode === "worker" ? runtime.invoke(spec.id, sha, call) :
      local.invoke(call, AbortSignal.timeout(3000));
    await invoke({ kind: "nodeRoutes", name: "save", nodeId: "device", args: {} });
    const job = records.due(spec.id)!;
    await invoke({ kind: "tasks", name: job.name, args: { key: job.key } });
    expect(records.get(spec.id, "one")?.raw).toEqual({ text: "heard", next: 1 });
  } finally { await local.close(); await runtime.close(); records.close(); }
});

it("accepts the same management declarations in either transport", async () => {
  const { parseManifest } = await import("../src/manifest.ts");
  const settings = [{ key: "EXAMPLE", type: "text", required: true, label: "Example", help: "Value" }];
  const spec = { ...manifest, sources: [], tools: [], settings, skills: ["guide"] };
  for (const origin of ["worker","builtin"] as const) {
    expect(parseManifest(spec, origin).settings).toEqual(settings);
    expect(() => parseManifest({ ...spec, skills: ["../outside"] }, origin)).toThrow();
    expect(() => parseManifest({ ...spec, local: {} }, origin)).toThrow();
  }
});

it.each(["direct","worker"])("explains invalid publications and interrupted writes via %s", async mode => {
  const f = fixture(), entry = join(f.pkg,"index.mjs");
  const spec = { ...manifest, sources:[], secrets:[], resources:{...manifest.resources,timeoutMs:500},
    tools: (["read","write","irreversible"] as const).map(effect => ({...manifest.tools[0]!,name:effect,effect})) };
  f.write(spec);
  writeFileSync(entry,`
    const hang = () => new Promise(() => {});
    export default () => ({tools:{
      read: (_,ctx) => ctx.emit({source:"other",ref:"1",at:1,summary:"test"}),
      write: hang, irreversible:hang,
    }});
  `);
  const runtime = openRuntime(f.data,{secrets:()=>({}),changed(){},async notify(){},async emit(){}});
  const local = runtime.builtin({entry,manifest:spec});
  try {
    const {sha} = await runtime.store.propose(f.pkg);
    await runtime.store.approve(spec.id,sha);
    const invoke = (name:string) => {
      const call = {kind:"tools" as const,name,args:{}};
      return mode === "worker" ? runtime.invoke(spec.id,sha,call) : local.invoke(call,new AbortController().signal);
    };
    await expect(invoke("read")).rejects.toMatchObject({code:"invalid",message:expect.stringContaining("Undeclared source")});
    for (const effect of ["write","irreversible"]) await expect(invoke(effect)).rejects.toMatchObject({
      code:"timeout",retryable:false,message:expect.stringMatching(/timeout.*结果未确认.*先核实/),
    });
  } finally { await local.close();await runtime.close(); }
});

it("accepts only fixed anonymous GET callbacks",async()=>{
  const {parseManifest} = await import("../src/manifest.ts");
  const route = {name:"callback",method:"GET",path:"/callback",publicCallback:true};
  for (const change of [{method:"POST"},{path:"/callback/:user"},{setup:true}]) {
    expect(()=>parseManifest({...manifest,web:[{...route,...change}]})).toThrow();
  }
  expect(()=>parseManifest({...manifest,node:{routes:[{...route,method:"POST"}]}})).toThrow();
});

it("accepts bound node operations and shows each of them for approval", async () => {
  const { parseManifest, permissions } = await import("../src/manifest.ts");
  const spec = { ...manifest, sources: [], tools: [{ ...manifest.tools[0]!, timeoutMs: 1_920_000 }], node: { service: [
    { name: "run", effect: "write" as const, timeoutMs: 1_800_000 }, { name: "detect", effect: "read" as const, management: true as const },
  ] } };
  for (const origin of ["worker", "builtin"] as const) {
    const parsed = parseManifest(spec, origin);
    expect(permissions(parsed)).toEqual(expect.arrayContaining(["调用自己的节点插件 run write", "调用自己的节点插件 detect read（节点后端关闭时仍可用）"]));
    for (const service of [[{ name: "run", effect: "admin" }], [{ name: "run", effect: "read", timeoutMs: 1_800_001 }], [{ name: "run", effect: "read" }, { name: "run", effect: "write" }]])
      expect(() => parseManifest({ ...spec, node: { service } }, origin)).toThrow();
    expect(() => parseManifest({ ...spec, node: { ...spec.node, tools: [] } }, origin)).toThrow("either tools or a service");
    expect(() => parseManifest({ ...spec, tools: [{ ...spec.tools[0]!, timeoutMs: 1_920_001 }] }, origin)).toThrow();
  }
});

it("bounds the tools a plugin chooses at runtime", async () => {
  const { parseManifest, parseToolSets, permissions, expanded } = await import("../src/manifest.ts");
  const spec = { ...manifest, sources: [], tools: [], dynamicTools: { effect: "write" as const } };
  const m = parseManifest(spec), nodes = [{ id: "n1" }];
  expect(permissions(m)).toContain("运行时决定提供哪些工具，最多可写入数据 (write)");
  expect(expanded(m, parseManifest({ ...spec, dynamicTools: { effect: "irreversible" } }))).toHaveLength(1);
  expect(() => parseManifest({ ...spec, tools: manifest.tools })).toThrow("either tools or dynamicTools");
  expect(() => parseManifest({ ...spec, dynamicTools: { effect: "admin" } })).toThrow();

  // Schemas come from other programs, so they can use more of JSON Schema than a manifest can.
  const tool = { name: "open", description: "Open", effect: "write", inputSchema: { type: "object", $defs: { url: { type: "string", format: "uri" } },
    properties: { url: { $ref: "#/$defs/url" } }, patternProperties: { "^x-": {} } } };
  const at = (change: object, set: object = {}) => [{ node: "n1", revision: "r1", tools: [{ ...tool, ...change }], ...set }];
  expect(parseToolSets(at({ readWhen: { url: ["about:blank"] }, timeoutMs: 1_920_000 }), m, nodes)).toHaveLength(1);
  for (const change of [{ effect: "irreversible" }, { name: "Open-It" }, { readWhen: {} }, { readWhen: { url: [] } }, { readWhen: { url: [null] } },
    { timeoutMs: 1_920_001 }, { inputSchema: { type: "string" } }, { inputSchema: { type: "object", properties: { node: {} } } },
    { inputSchema: { type: "object", properties: { url: { type: "string", pattern: "(" } } } }, { inputSchema: { type: "object", description: "x".repeat(65_536) } }])
    expect(() => parseToolSets(at(change), m, nodes), JSON.stringify(change).slice(0, 80)).toThrow();
  for (const set of [{ node: "n2" }, { revision: undefined }, { node: null }, { tools: [tool, tool] }]) expect(() => parseToolSets(at({}, set), m, nodes)).toThrow();
  expect(() => parseToolSets([{ node: null, tools: [{ ...tool, management: true }] }], m, nodes)).toThrow();
  expect(() => parseToolSets([...at({ management: true }), { node: "n2", revision: "r1", tools: [tool] }], m, [...nodes, { id: "n2" }])).toThrow("differs");
  expect(() => parseToolSets([...at({}), ...at({})], m, nodes)).toThrow("Duplicate");
});
