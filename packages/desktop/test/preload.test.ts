import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

const expose = vi.fn(), invoke = vi.fn(), renderer = new EventEmitter();
vi.doMock("electron", () => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer: Object.assign(renderer, { invoke }) }));

afterEach(() => {
  renderer.removeAllListeners();
  expose.mockClear();
  invoke.mockReset();
  vi.resetModules();
});

it("exposes the app version and invokes the directory bridge", async ({ onTestFinished }) => {
  const argv = process.argv;
  process.argv = [...argv, "--alter-desktop-version=0.1.0"];
  onTestFinished(() => { process.argv = argv; });
  await import("../src/preload.ts");
  const [name, bridge] = expose.mock.calls[0]!;
  expect(name).toBe("alterDesktop");
  expect(bridge.version).toBe("0.1.0");
  const roots = ["/workspace"];
  invoke.mockResolvedValue(roots);
  expect(await bridge.node.chooseFolders()).toEqual(roots);
  expect(await bridge.node.setRoots(roots)).toEqual(roots);
  expect(invoke.mock.calls).toEqual([["desktop:node-choose-folders"], ["desktop:node-set-roots", roots]]);
});

it("delivers navigation sent during loading and stops delivering after unsubscribe", async () => {
  await import("../src/preload.ts");
  const bridge = expose.mock.calls[0]![1];
  renderer.emit("desktop:navigate", {}, "local");
  const discarded = vi.fn(), navigate = vi.fn();
  bridge.onNavigate(discarded)();
  const unsubscribe = bridge.onNavigate(navigate);
  await Promise.resolve();
  expect(discarded).not.toHaveBeenCalled();
  renderer.emit("desktop:navigate", {}, "nodes");
  unsubscribe();
  renderer.emit("desktop:navigate", {}, "chat");
  expect(navigate.mock.calls).toEqual([["local"], ["nodes"]]);
});

it("exposes Brain status and migration actions through IPC", async () => {
  await import("../src/preload.ts");
  const bridge = expose.mock.calls[0]![1];
  const status = { enabled: true, running: true, relay: "connected", version: "test", port: 12345 };
  invoke.mockResolvedValueOnce(status).mockResolvedValue(undefined);
  expect(await bridge.brain.status()).toEqual(status);
  await bridge.brain.enable("ABCD-EFGH");
  await bridge.brain.disable(true);
  await bridge.brain.disable();
  expect(invoke.mock.calls).toEqual([
    ["desktop:brain-status"], ["desktop:brain-enable", "ABCD-EFGH"], ["desktop:brain-disable", true], ["desktop:brain-disable", undefined],
  ]);
});
