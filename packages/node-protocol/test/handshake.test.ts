import { expect, it } from "vitest";
import { validNodeId } from "../src/index.ts";

it("validates the IDs used in hello and welcome", () => {
  expect(validNodeId("node-1")).toBe(true);
  expect(validNodeId("x".repeat(256))).toBe(true);
  for (const invalid of [null, 42, "", "x".repeat(257)]) expect(validNodeId(invalid)).toBe(false);
});
