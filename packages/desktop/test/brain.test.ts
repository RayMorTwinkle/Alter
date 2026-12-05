import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig, pair, unpair } from "../../node/src/config.ts";

it("checks IPC origin, restores failed migrations, and restarts the helper", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-desktop-brain-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv("ALTER_NODE_HOME", dir);
  vi.stubEnv("ALTER_DESKTOP_SERVER", "https://gateway.example");
  vi.stubEnv("ALTER_DESKTOP_UPDATES", "off");
  onTestFinished(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  const app = Object.assign(new EventEmitter(), { whenReady: async () => {}, isPackaged: false, getVersion: () => "1" });
  onTestFinished(() => { app.emit("will-quit"); });
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => any>();
  vi.doMock("electron", () => ({
    app,
    BrowserWindow: class {
      webContents = { setWindowOpenHandler() {}, on() {} };
      async loadURL() {}
    },
    dialog: {}, ipcMain: { handle: (name: string, handler: () => void) => handlers.set(name, handler) },
    Menu: { setApplicationMenu() {}, buildFromTemplate() {} },
    net: {}, session: { defaultSession: { setPermissionRequestHandler() {} } }, shell: {},
    Tray: class { on() {} isDestroyed() { return false; } setToolTip() {} destroy() {} },
  }));
  vi.doMock("@alter/task-workspace/login-path", () => ({ initializeLoginPath: async () => {}, prependSearchPath: (path: string) => path }));
  vi.doMock("../src/harnesses.ts", () => ({ installHarness() {}, installPiOnStartup() {}, listHarnesses() {}, writeNodeShim() {} }));
  vi.doMock("../src/updater.ts", () => ({ createUpdater: () => ({}) }));
  const startNode = vi.fn(async () => {}), stopNode = vi.fn(async () => {});
  vi.doMock("../src/helper.ts", () => ({
    defaultLabel: "test", loadOptions: () => ({}), loadPendingRoots: () => undefined, nodeState: async () => ({}),
    savePendingRoots() {}, setRoots() {}, startNode, stopNode, trayStatus: () => "", updateOptions() {},
  }));
  let fail = true;
  const enableBrain = vi.fn(async () => {
    expect(loadConfig(dir).token).toBe("");
    if (fail) throw new Error("claim failed");
    pair(dir, "http://127.0.0.1:12345", "user.local", "test");
  });
  const disableBrain = vi.fn(async () => { unpair(dir); });
  const status = { enabled: false, running: false, relay: "offline" };
  vi.doMock("../../node/src/brain.ts", () => ({ brainStatus: () => status, loadBrain: () => undefined, enableBrain, disableBrain }));
  const original = pair(dir, "https://gateway.example", "user.original", "test", [dir], "session-value");

  await import("../src/main.ts");
  await expect.poll(() => handlers.has("desktop:brain-status")).toBe(true);
  await expect.poll(() => startNode.mock.calls.length).toBe(1);
  startNode.mockClear();
  const authorized = { senderFrame: { url: "https://gateway.example/app" } };
  const hostile = { senderFrame: { url: "https://other.example/app" } };
  expect(() => handlers.get("desktop:brain-enable")!(hostile, "code")).toThrow("Untrusted origin");
  expect(enableBrain).not.toHaveBeenCalled();
  expect(await handlers.get("desktop:brain-status")!(authorized)).toEqual(status);

  await expect(handlers.get("desktop:brain-enable")!(authorized, "code")).rejects.toThrow("claim failed");
  expect(loadConfig(dir)).toEqual(original);
  expect(await readFile(join(dir, "session"), "utf8")).toBe("session-value");
  expect(startNode).toHaveBeenCalledTimes(1);
  fail = false;

  await handlers.get("desktop:brain-enable")!(authorized, "code");
  expect(loadConfig(dir).token).toBe("user.local");
  expect(enableBrain).toHaveBeenLastCalledWith(dir, expect.objectContaining({ code: "code", electron: true, server: original.server }));
  await handlers.get("desktop:brain-disable")!(authorized, true);
  expect(disableBrain).toHaveBeenCalledWith(dir, true);
  expect(startNode).toHaveBeenCalledTimes(3);
  expect(stopNode).toHaveBeenCalledTimes(3);
});
