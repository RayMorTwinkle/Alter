import { expect, it } from "vitest";
import { checkGrant, checkStorage, grantLedger, initializeGrants, listGrants, nodeApplicant, setGrant } from "../src/host-grants.ts";
import type { Tx } from "../src/runtime.ts";

it("starts without implicit grants, shares decisions and bounds the ledger independently", async () => {
  const state = { sequence: 0, decisions: [], entries: [] };
  const tx = { doc: async () => state } as unknown as Tx;
  const enabled = nodeApplicant("offline", { id: "meter", name: "Meter", enabled: true,
    hostCapabilities: [{ capability: "model", purpose: "摘要" },
      { capability: "speech.asr", purpose: "转写" }, { capability: "speech.tts", purpose: "朗读" }],
    streams: [{ id: "audio", kind: "audio", direction: "send" }] });
  const disabled = { ...enabled, id: "other", enabled: false };
  await initializeGrants(tx, [enabled, disabled], 1);
  expect((await grantLedger(tx, 10, 10)).items).toEqual([]);
  await setGrant(tx, [enabled], "meter", "stream", true, 1);
  const another = { ...enabled, nodeId: "another" };
  expect(await checkGrant(tx, "meter", "stream", "another", 2, another)).toBeNull();
  await setGrant(tx, [enabled], "meter", "stream", false, 3);
  await initializeGrants(tx, [another, { ...disabled, enabled: true }], 4);
  expect(await listGrants(tx, [enabled, another, disabled])).toMatchObject([
    { pluginId: "meter", hostCapabilities: [{ capability: "model", granted: false },
      { capability: "speech.asr", granted: false }, { capability: "speech.tts", granted: false }, { capability: "stream", granted: false }] },
    { pluginId: "other", hostCapabilities: [{ capability: "model", granted: false },
      { capability: "speech.asr", granted: false }, { capability: "speech.tts", granted: false }, { capability: "stream", granted: false }] },
  ]);
  for (let i = 0; i < 2000; i++) await checkGrant(tx, "meter", "stream", "another", 5 + i, another);
  expect(state.entries).toHaveLength(2000);
  expect(await grantLedger(tx, 5, 1)).toEqual({ items: [
    { id: 4, at: 5, callId: expect.any(String), errorCode: "revoked", pluginId: "meter", nodeId: "another", capability: "stream", result: "deny", reason: "not_granted" },
  ], nextBefore: null });
});

it("logs only new storage refusals", async () => {
  const state = { sequence: 0, decisions: [], entries: [] as object[] };
  const tx = { doc: async () => state } as unknown as Tx;
  const plugin = nodeApplicant("phone", { id: "p", name: "P", enabled: true, hostCapabilities: [{ capability: "records", purpose: "产出" }] });
  for (let i = 0; i < 3; i++) expect(await checkStorage(tx, "p", "records", "phone", i, plugin)).toBe("not_granted");
  expect(state.entries).toMatchObject([{ result: "deny", reason: "not_granted", errorCode: "revoked" }]);
  await setGrant(tx, [plugin], "p", "records", true, 4);
  for (let i = 0; i < 3; i++) expect(await checkStorage(tx, "p", "records", "phone", i, plugin)).toBeNull();
  await setGrant(tx, [plugin], "p", "records", false, 5);
  await checkStorage(tx, "p", "records", "phone", 6, plugin);
  expect(state.entries).toHaveLength(4);
});
