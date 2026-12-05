import { expect, test } from "vitest";
import { parseQuota } from "../src/components/Admin.tsx";

test("parseQuota reads K/M suffixes, blank as unlimited, and rejects junk", () => {
  expect(parseQuota("2M")).toBe(2_000_000);
  expect(parseQuota(" 500k ")).toBe(500_000);
  expect(parseQuota("1.5m")).toBe(1_500_000);
  expect(parseQuota("1000000")).toBe(1_000_000);
  expect(parseQuota("")).toBeNull();
  expect(parseQuota("abc")).toBeUndefined();
  expect(parseQuota("-1")).toBeUndefined();
});
