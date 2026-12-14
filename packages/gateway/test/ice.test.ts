import { expect, it, vi } from "vitest";
import { iceProvider } from "../src/ice.ts";

it("coalesces TURN requests, filters port 53 and refreshes after twelve hours", async () => {
  const request = vi.fn(async () => Response.json({ iceServers: [
    { urls: "stun:example.org:53" }, { urls: ["turn:example.org:53?transport=udp", "turn:example.org:5349"] },
  ] }));
  let now = 0;
  const servers = iceProvider({ ALTER_TURN_KEY_ID: "test", ALTER_TURN_API_TOKEN: "fixture" }, request, () => now);
  const [first] = await Promise.all([servers(), servers()]);
  expect(first).toEqual([{ urls: ["turn:example.org:5349"] }]);
  now = 12 * 3600_000 - 1;
  await servers();
  expect(request).toHaveBeenCalledTimes(1);
  now++;
  await servers();
  expect(request).toHaveBeenCalledTimes(2);
});
