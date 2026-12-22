import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { PluginRouteContext } from "@alter/core";
import { openRecordings } from "../src/recordings.ts";

function requests(db: ReturnType<typeof openRecordings>, path: string) {
  return async function request(method: string, url = path, body = {}) {
    const route = db.web.routes!.find(r => r.method === method && (typeof r.path === "string" ? r.path === url : r.path.test(url)))!;
    let response: unknown;
    await route.handle({ path: url, nodeId: "n1", body: async () => body,
      json: (_status: number, value: unknown) => { response = value; } } as PluginRouteContext);
    return response;
  };
}

it("recovers an ASR failure, reuses the transcript, and blocks resurrection by a late ACK retry", async () => {
  const transcribe = vi.fn(async (wav: Buffer) => {
    expect(wav.readUInt32LE(40)).toBe(192002);
    expect(wav.readUInt32LE(24)).toBe(16000);
    return "明天下午三点开会";
  }).mockRejectedValueOnce(Error("offline"));
  const model = vi.fn(async () => "会议时间为明天下午三点").mockRejectedValueOnce(Error("timeout"));
  const host = vi.fn((_nodeId: string) => ({ model }));
  const db = openRecordings(":memory:", { transcribe, host });
  const id = randomUUID(), path = "/api/phone/recordings/" + id, upload = "/api/node/plugins/phone/upload";
  const request = requests(db, path);
  try {
    const common = { id, start: Date.now(), callId: "17" };
    const first = { ...common, index: 0, last: false, pcm: Buffer.alloc(576000).toString("base64") };
    const last = { ...common, index: 1, last: true, pcm: "AQI=" };
    await expect(request("POST", upload, last)).rejects.toMatchObject({ status: 409 });
    await request("POST", upload, first);
    await request("POST", upload, first);
    await request("POST", upload, last);
    await vi.waitFor(async () => expect(await request("GET")).toMatchObject({ status: "asr_failed" }));
    await request("POST", path + "/retry");
    await vi.waitFor(async () => expect(await request("GET")).toMatchObject({ status: "summary_failed" }));
    await request("POST", path + "/retry");
    await vi.waitFor(async () => expect(await request("GET")).toMatchObject({
      status: "ready", transcript: "明天下午三点开会", summary: "会议时间为明天下午三点", callId: "17", nodeId: "n1",
    }));
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(host.mock.calls).toEqual([["n1"], ["n1"]]);
    expect(model).toHaveBeenLastCalledWith({
      chain: "task", prompt: "明天下午三点开会", instructions: expect.stringContaining("未经信任"),
    }, expect.any(AbortSignal));
    await request("DELETE");
    await request("POST", upload, first);
    await expect(request("GET")).rejects.toMatchObject({ status: 404 });
  } finally { db.close(); }
});

it("merges 5m12s in order, stopping at a quiet boundary and resuming only the failed segment", async () => {
  const seconds: number[] = [];
  const db = openRecordings(":memory:", {
    async transcribe(wav) {
      seconds.push(wav.readUInt32LE(40) / 32000);
      if (seconds.length === 2) throw Error("offline");
      return seconds.length === 1 ? "开始" : "结束";
    },
    host: () => ({ async model({ prompt }) { return prompt!; } }),
  });
  const id = randomUUID(), start = Date.now(), path = "/api/phone/recordings/" + id;
  const call = requests(db, path);
  try {
    const tone = Buffer.alloc(576000);
    for (let i = 0; i < tone.length; i += 2) tone.writeInt16LE(Math.round(16000 * Math.sin(i * Math.PI / 48)), i);
    for (let index = 0; index < 52; index++) {
      const frame = Buffer.from(tone);
      if (index === 26) frame.fill(0, frame.length - 4800);
      if (index === 27) frame.fill(0, 0, 4800);
      await call("POST", "/api/node/plugins/phone/upload", { id, start, index, last: index === 51, pcm: frame.toString("base64") });
    }
    await vi.waitFor(async () => expect(await call("GET", path)).toMatchObject({ status: "asr_failed", processed: 27 }));
    await call("POST", path + "/retry");
    await vi.waitFor(async () => expect(await call("GET", path)).toMatchObject({
      status: "ready", processed: 52, transcript: "开始\n结束", summary: "开始\n结束",
    }));
    expect(seconds).toEqual([162, 150, 150]);
  } finally { db.close(); }
});
