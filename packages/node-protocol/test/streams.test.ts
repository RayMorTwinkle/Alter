import { expect, it } from "vitest";
import { validStreamRequest } from "../src/index.ts";

it("accepts ICE servers and trickle ICE but rejects invalid payloads and client-selected session IDs", () => {
  const start = { type: "stream.start", iceServers: [{ urls: ["stun:example.org"] }] };
  expect(validStreamRequest(start)).toBe(true);
  expect(validStreamRequest({ ...start, streamId: "other" })).toBe(false);
  expect(validStreamRequest({ ...start, iceServers: [{ urls: "https://example.org" }] })).toBe(false);
  const candidate = (candidate: unknown) => validStreamRequest({ type: "rtc.signal", signal: { type: "candidate", candidate } });
  expect(candidate(null)).toBe(true);
  expect(candidate({ candidate: "ice", sdpMid: null, sdpMLineIndex: 0 })).toBe(true);
  expect(candidate({ candidate: "ice", sdpMid: "0", sdpMLineIndex: -1 })).toBe(false);
});
