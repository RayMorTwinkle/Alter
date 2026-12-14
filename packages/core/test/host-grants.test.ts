import { expect, it } from "vitest";
import { checkGrant, grantLedger, initializeGrants, listGrants, nodeApplicant, setGrant } from "../src/host-grants.ts";
import type { Tx } from "../src/runtime.ts";

it("migrates only enabled declarations once, shares decisions and bounds the ledger independently", async () => {
  const state = { migrated: false, sequence: 0, decisions: [], entries: [] };
  const tx = { doc: async () => state } as unknown as Tx;
  const enabled = nodeApplicant("offline", { id: "meter", name: "Meter", enabled: true,
    hostCapabilities: [{ capability: "model", purpose: "摘要" }, { capability: "agent", purpose: "处理" },
      { capability: "speech.asr", purpose: "转写" }, { capability: "speech.tts", purpose: "朗读" }],
    streams: [{ id: "audio", kind: "audio", direction: "send" }] });
  const disabled = { ...enabled, id: "other", enabled: false };
  await initializeGrants(tx, [enabled, disabled], 1, true);
  expect(await grantLedger(tx, 10, 10)).toMatchObject({ items: [
    { pluginId: "meter", nodeId: "offline", capability: "stream", result: "grant", reason: "migration" },
  ] });
  const another = { ...enabled, nodeId: "another" };
  expect(await checkGrant(tx, "meter", "stream", "another", 2, another)).toBeNull();
  await setGrant(tx, [enabled], "meter", "stream", false, 3);
  await initializeGrants(tx, [another, { ...disabled, enabled: true }], 4, true);
  expect(await listGrants(tx, [enabled, another, disabled])).toMatchObject([
    { pluginId: "meter", hostCapabilities: [{ capability: "model", granted: false }, { capability: "agent", granted: false },
      { capability: "speech.asr", granted: false }, { capability: "speech.tts", granted: false }, { capability: "stream", granted: false }] },
    { pluginId: "other", hostCapabilities: [{ capability: "model", granted: false }, { capability: "agent", granted: false },
      { capability: "speech.asr", granted: false }, { capability: "speech.tts", granted: false }, { capability: "stream", granted: false }] },
  ]);
  for (let i = 0; i < 2000; i++) await checkGrant(tx, "meter", "stream", "another", 5 + i, another);
  expect(state.entries).toHaveLength(2000);
  expect(await grantLedger(tx, 5, 1)).toEqual({ items: [
    { id: 4, at: 5, pluginId: "meter", nodeId: "another", capability: "stream", result: "deny", reason: "not_granted" },
  ], nextBefore: null });
});
