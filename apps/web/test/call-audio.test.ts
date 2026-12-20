import { afterEach, expect, it, vi } from "vitest";
import { joinCall, leaveCall } from "../src/call-audio.ts";

afterEach(() => {
  leaveCall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("overlaps ICE and upgrade, then sends start, offer and early candidates without waiting for ready", async () => {
  const sent: unknown[] = [];
  let resolveIce!: (response: Response) => void;
  const ice = new Promise<Response>(resolve => { resolveIce = resolve; });
  const fetch = vi.fn(() => ice);
  const stop = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("location", { origin: "https://example.org" });
  vi.stubGlobal("navigator", { mediaDevices: {
    getUserMedia: async () => ({ getTracks: () => [{ stop }], getAudioTracks: () => [{}] }),
  } });
  vi.stubGlobal("Audio", class { pause() {} });
  let opened = false;
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    constructor() { queueMicrotask(() => { opened = true; this.onopen?.(); }); }
    send(data: string) { sent.push(JSON.parse(data)); }
    close() {}
  });
  vi.stubGlobal("RTCPeerConnection", class {
    onicecandidate?: (event: { candidate: null }) => void;
    addTrack() {}
    async createOffer() { return { sdp: "offer" }; }
    async setLocalDescription() { this.onicecandidate?.({ candidate: null }); }
    close() {}
  });
  joinCall({ nodeId: "n", pluginId: "meter", streamId: "audio" }, "Test");
  await vi.waitFor(() => expect(opened).toBe(true));
  expect(fetch).toHaveBeenCalledOnce();
  expect(sent).toEqual([]);
  resolveIce(Response.json({ iceServers: [] }));
  await vi.waitFor(() => expect(sent).toEqual([
    { type: "stream.start", iceServers: [] },
    { type: "rtc.signal", signal: { type: "offer", sdp: "offer" } },
    { type: "rtc.signal", signal: { type: "candidate", candidate: null } },
  ]));
  leaveCall();
  expect(stop).toHaveBeenCalledOnce();
});
