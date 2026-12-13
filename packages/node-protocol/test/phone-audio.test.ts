import { expect, it } from "vitest";
import { decodeStreamFrame, encodeStreamFrame, phoneAudioFrameBytes } from "../src/index.ts";

it("preserves the exact S + ASCII UUID + PCM layout and rejects malformed headers", () => {
  const id = "12345678-1234-4321-8765-123456789abc";
  const pcm = new Uint8Array(phoneAudioFrameBytes).fill(0xff);
  const bytes = encodeStreamFrame(id, pcm);
  expect(bytes.length).toBe(37 + phoneAudioFrameBytes);
  expect(bytes.slice(0, 37)).toEqual(new TextEncoder().encode("S" + id));
  expect(decodeStreamFrame(bytes)).toEqual({ streamId: id, payload: pcm });
  expect(decodeStreamFrame(bytes.slice(0, 37))).toBeUndefined();
  bytes[0] = 0;
  expect(decodeStreamFrame(bytes)).toBeUndefined();
  bytes[0] = 0x53;
  bytes[1] = 0xb1;
  expect(decodeStreamFrame(bytes)).toBeUndefined();
  expect(() => encodeStreamFrame("bad", pcm)).toThrow();
});
