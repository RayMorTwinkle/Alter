import type { HubMessage } from "@alter/node-protocol";
import { expect, it } from "vitest";
import { createCapabilityRegistry } from "../src/capabilities.ts";
import { NodeBrowser } from "../src/node-browser.ts";

it("lists only online providers at the locations allowed by a capability", async () => {
  const registry = createCapabilityRegistry([], false);
  const browser = { id: "browser", actions: [] };
  const nodes = [
    { id: "online", online: true, capabilities: ["browser"] },
    { id: "offline", online: false, capabilities: ["browser"] },
    { id: "adapter-host", online: true, adapters: [{ capabilityId: "adapter", enabled: true, state: "ok" }] },
  ];
  expect(await registry.locations(browser, nodes)).toEqual({ server: true, nodes: [] });
  expect(await registry.locations({ ...browser, runsOn: "both" }, nodes)).toEqual({ server: true, nodes: ["online"] });
  expect(await registry.locations({ ...browser, runsOn: "node" }, nodes.slice(1))).toEqual({ server: false, nodes: [] });
  expect(await registry.locations({ id: "adapter", runsOn: "node", actions: [] }, nodes)).toEqual({ server: false, nodes: ["adapter-host"] });
});

it("binds browser chunks to their original peer and cancels a pending call at the deadline", async () => {
  const browser = new NodeBrowser(), sent: HubMessage[] = [];
  const peer = { open: () => true, send: (message: HubMessage) => sent.push(message), close() {} };
  const operation = { command: "skill" as const, script: "" };
  const result = browser.call(peer, operation, 1000);
  const request = sent[0]!;
  if (request.type !== "browser.call") throw new Error("Missing browser call");
  browser.receive({ ...peer }, { type: "browser.result", callId: request.callId, output: "foreign" });
  browser.receive(peer, { type: "browser.result", callId: request.callId, output: "first", more: true });
  browser.receive(peer, { type: "browser.result", callId: request.callId, output: "second" });
  await expect(result).resolves.toBe("firstsecond");
  const timeout = browser.call(peer, operation, 20);
  await expect(timeout).rejects.toThrow("等待电脑上的浏览器响应超时");
  expect(sent.at(-1)).toMatchObject({ type: "browser.cancel", callId: (sent[1] as typeof request).callId });
});
