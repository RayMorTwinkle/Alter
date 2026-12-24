import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openRecords } from "@alter/core";
import { createContext, sendRoute, type JsonObject, type NodeContext, type Transport } from "@alter/plugin-sdk";
import { answers } from "../src/answer.ts";

function fixture() {
  const db = openRecords(":memory:", Date.now, () => 30);
  const plugin = answers();
  const calls: string[] = [], frames: string[] = [], notices: string[] = [];
  const failures: string[] = [];
  let id = randomUUID(), connected = false;
  const host: Transport = async (method, data, _, emit) => {
    const p = data as JsonObject;
    if (method.startsWith("records.")) return db.request("phone", "mobile", method, p);
    if (method === "route.write") { frames.push(Buffer.from(String(p.data), "base64").toString()); return; }
    if (method === "notifications.publish") { notices.push(String(p.body)); return; }
    if (method === "schedule" || method === "check" || method === "notifications.end") return;
    calls.push(method === "speech.tts" && !connected ? String(p.text) : method);
    if (connected && failures[0]?.startsWith(method + "/")) {
      const code = failures.shift()!.split("/")[1];
      throw Object.assign(Error("sensitive"), { code, retryable: true });
    }
    if (method === "speech.asr") return "明天见";
    if (method === "model") return "好";
    if (method === "speech.tts") { emit?.("AAA="); return; }
    throw Error(method);
  };
  async function request(op: string, extra: JsonObject = {}) {
    const ctx = createContext({ pluginId: "phone", nodeId: "mobile", streams: ["audio"] },
      AbortSignal.timeout(2000), host) as NodeContext;
    const reply = await plugin.answer({ body: { id, op, ...extra }, params: {}, query: {} }, ctx);
    await sendRoute(reply, host, ctx.signal);
    return reply;
  }
  async function start() {
    id = randomUUID(); connected = false;
    const prepared = await request("prepare", { ringRef: id, greeting: "请留言", instructions: "" });
    const { preparationId, apology } = prepared.body as JsonObject;
    expect(apology).toMatchObject({ data: "AAA=" });
    expect((await request("start", { preparationId: preparationId!, ringRef: id })).status).toBe(200);
    expect((await request("connected")).status).toBe(200);
    connected = true;
  }
  return { calls, frames, notices, failures, start, request, row: () => db.get("phone", id),
    close() { plugin.close(); db.close(); } };
}

it("shares one retry across all stages, keeps committed speech, and accepts a late outcome once", async () => {
  const f = fixture();
  try {
    await f.start();
    const before = f.calls.length;
    f.failures.push("model/timeout", "speech.tts/upstream");
    expect(await f.request("turn", { turn: 1, pcm: "AAA=" })).toMatchObject({ status: 502,
      body: { error: { code: "upstream", stage: "tts", retryable: false } } });
    expect(f.calls.slice(before)).toEqual(["speech.asr", "model", "model", "speech.tts"]);
    expect(f.notices.at(-1)).toContain("上游服务");
    expect(f.notices.join("")).not.toContain("sensitive");
    expect((await f.request("turn", { turn: 1, pcm: "AAA=" })).status).toBe(409);
    await f.request("finish", { reason: "idle" });
    const deviceOutcome = { apology: "played", hangup: "completed" };
    await f.request("finish", { reason: "failed", deviceOutcome });
    expect(f.row()).toMatchObject({ status: "processing", meta: { deviceOutcome } });
    await f.request("link", { callId: "1" });
    expect((await f.request("link", { callId: "2" })).status).toBe(409);
    await f.start();
    expect(f.calls.filter(t => t.startsWith("抱歉"))).toHaveLength(1);
  } finally { f.close(); }
});

it.each(["quota", "invalid", "revoked"])("never retries %s even if marked retryable", async code => {
  const f = fixture();
  try {
    await f.start();
    const before = f.calls.length;
    f.failures.push("speech.asr/" + code);
    expect(await f.request("turn", { turn: 1, pcm: "AAA=" })).toMatchObject({ body: { error: { code, retryable: false } } });
    expect(f.calls.slice(before)).toEqual(["speech.asr"]);
  } finally { f.close(); }
});

it("retries synthesis before first output without repeating ASR, model or transcript", async () => {
  const f = fixture();
  try {
    await f.start();
    const before = f.calls.length;
    f.failures.push("speech.tts/timeout");
    await f.request("turn", { turn: 1, pcm: "AAA=" });
    expect(f.frames.map(line => JSON.parse(line))).toEqual([{ type: "audio", seq: 0, data: "AAA=" }, { type: "end", turn: 1 }]);
    expect(f.calls.slice(before)).toEqual(["speech.asr", "model", "speech.tts", "speech.tts"]);
    expect(JSON.stringify(f.row()?.raw).match(/明天见/g)).toHaveLength(1);
    expect((await f.request("turn", { turn: 1, pcm: "AQI=" })).status).toBe(409);
    // Turn 2 was interrupted on the phone and never arrived.
    expect((await f.request("turn", { turn: 3, pcm: "AAA=" })).status).toBe(200);
    expect((await f.request("turn", { turn: 2, pcm: "AAA=" })).status).toBe(409);
  } finally { f.close(); }
});
