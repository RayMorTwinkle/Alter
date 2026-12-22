import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { openRecords } from "@alter/core";
import { createContext, type NodeContext } from "@alter/plugin-sdk";
import { upload, retry, processRecord } from "../src/recordings.ts";

function fixture(asr: (wav: Buffer) => Promise<string>, model: (prompt: string) => Promise<string>) {
  const db = openRecords(":memory:", Date.now, () => 30);
  const id = randomUUID(), start = Date.now();
  const ctx = createContext({ pluginId: "phone", nodeId: "n" }, new AbortController().signal, async (method, params) => {
    let p = params as Record<string, unknown>;
    if (method === "records.invoke") { method = String(p.method); p = p.data as Record<string, unknown>; }
    if (method === "check" || method === "schedule" || method === "granted") return false;
    if (method === "speech.asr") {
      const { wav, next } = db.segment("phone", "n", p.recordId, p.from);
      return { text: await asr(wav), next };
    }
    if (method === "model") { expect(p.thread).toBe(id); return model(String(p.prompt)); }
    return db.request("phone", "n", method, p);
  }) as NodeContext;
  return {
    send: (index: number, bytes: Buffer, last: boolean) => upload({ params: {}, query: {},
      body: { id, start, callId: "17", index, last, pcm: bytes.toString("base64") } }, ctx),
    run: async () => { await processRecord({ key: id }, ctx); return ctx.records.get(id); },
    retry: () => retry({ params: { id }, query: {}, body: {} }, ctx),
    remove: () => ctx.records.delete(id), close: db.close,
  };
}

it("retries only failed stages and rejects late uploads after deletion", async () => {
  const transcribe = vi.fn(async (wav: Buffer) => {
    expect(wav.readUInt32LE(40)).toBe(192002);
    expect(wav.readUInt32LE(24)).toBe(16000);
    return "明天下午三点开会";
  }).mockRejectedValueOnce(Error("offline"));
  const model = vi.fn(async () => "会议时间为明天下午三点").mockRejectedValueOnce(Error("timeout"));
  const f = fixture(transcribe, model);
  try {
    const first = Buffer.alloc(576000), last = Buffer.alloc(2);
    expect((await f.send(1, last, true)).status).toBe(409);
    for (let n = 0; n < 2; n++) expect((await f.send(0, first, false)).status).toBe(200);
    await f.send(1, last, true);
    expect(await f.run()).toMatchObject({ status: "asr_failed", actions: [{ name: "retry" }] });
    await f.retry();
    expect(await f.run()).toMatchObject({ status: "summary_failed" });
    await f.retry();
    expect(await f.run()).toMatchObject({ status: "ready", raw: { transcript: "明天下午三点开会", summary: "会议时间为明天下午三点" } });
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(model).toHaveBeenCalledTimes(2);
    await f.remove();
    expect((await f.send(0, first, false)).status).toBe(409);
  } finally { f.close(); }
});

it("cuts 5m12s at a quiet boundary and resumes only the failed segment", async () => {
  const seconds: number[] = [];
  const f = fixture(async wav => {
    seconds.push(wav.readUInt32LE(40) / 32000);
    if (seconds.length === 2) throw Error("offline");
    return seconds.length === 1 ? "开始" : "结束";
  }, async text => text);
  try {
    for (let index = 0; index < 52; index++) {
      const frame = Buffer.alloc(576000, 1);
      if (index === 26) frame.fill(0, frame.length - 4800);
      if (index === 27) frame.fill(0, 0, 4800);
      await f.send(index, frame, index === 51);
    }
    expect(await f.run()).toMatchObject({ status: "asr_failed", meta: { processed: 27 } });
    await f.retry();
    expect(await f.run()).toMatchObject({ status: "ready", meta: { processed: 52 }, raw: { transcript: "开始\n结束", summary: "开始\n结束" } });
    expect(seconds).toEqual([162, 150, 150]);
  } finally { f.close(); }
});
