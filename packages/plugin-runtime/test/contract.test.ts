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
        let code;
        try { await ctx.speech.asr({ wav: new Uint8Array(46) }); }
        catch (e) { code = [e.code, e.retryable, e.message]; }
        return { status: 200, body: { count, chunks, code, target: ctx.stream.target("audio") } };
      } }
    });`);
  const runtime = openRuntime(f.data, {
    secrets: () => ({}), changed() {}, async notify() {}, async emit() {},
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
