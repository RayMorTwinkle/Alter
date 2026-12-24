import { expect, it } from "vitest";
import { brainCloseReason, brainOfflineCloseCode, parseBrainClose, validNodeId } from "../src/index.ts";

it("validates the IDs used in hello and welcome", () => {
  expect(validNodeId("node-1")).toBe(true);
  expect(validNodeId("x".repeat(256))).toBe(true);
  for (const invalid of [null, 42, "", "x".repeat(257)]) expect(validNodeId(invalid)).toBe(false);
});

it("fits Brain metadata in a WebSocket close reason without splitting Unicode", () => {
  const name = '辦公室 🧠 \\"'.repeat(20);
  const brain = { location: "local", online: false, name, platform: "darwin", lastSeenAt: 1760000000000 } as const;
  const reason = brainCloseReason(brain);
  expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
  const decoded = parseBrainClose(brainOfflineCloseCode, reason);
  expect(decoded).toMatchObject({ code: "BRAIN_OFFLINE", brain: { ...brain, name: expect.any(String) } });
  expect(name.startsWith(decoded!.brain!.name!)).toBe(true);
  expect(Buffer.from(decoded!.brain!.name!).toString("utf8")).toBe(decoded!.brain!.name);
  expect(parseBrainClose(brainOfflineCloseCode, "{}")).toEqual({ code: "BRAIN_OFFLINE", error: "Brain offline" });
  expect(parseBrainClose(brainOfflineCloseCode, "malformed")).toEqual({ code: "BRAIN_OFFLINE", error: "Brain offline" });
  expect(parseBrainClose(1008, reason)).toBeUndefined();
});
