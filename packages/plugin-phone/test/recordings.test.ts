import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { PluginRouteContext } from "@alter/core";
import { openRecordings } from "../src/recordings.ts";

it("recovers an ASR failure, reuses the transcript, and blocks resurrection by a late ACK retry", async () => {
  const transcribe = vi.fn(async (wav: Buffer) => {
    expect(wav.readUInt32LE(40)).toBe(576002);
    expect(wav.readUInt32LE(24)).toBe(48000);
    return "明天下午三点开会";
  }).mockRejectedValueOnce(Error("offline"));
  const model = vi.fn(async () => "会议时间为明天下午三点").mockRejectedValueOnce(Error("timeout"));
  const host = vi.fn((_nodeId: string) => ({ model }));
  const db = openRecordings(":memory:", { transcribe, host });
  const id = randomUUID(), path = "/api/phone/recordings/" + id, upload = "/api/node/plugins/phone/upload";
  async function request(method: string, url = path, body = {}) {
    const route = db.web.routes!.find(r => r.method === method && (typeof r.path === "string" ? r.path === url : r.path.test(url)))!;
    let response: unknown;
    await route.handle({ path: url, nodeId: "n1", body: async () => body,
      json: (_status: number, value: unknown) => { response = value; } } as PluginRouteContext);
    return response;
  }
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
