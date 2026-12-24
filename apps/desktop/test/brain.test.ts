import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindowConstructorOptions, MenuItemConstructorOptions } from "electron";
import { expect, it, vi, type TestContext } from "vitest";
import { loadConfig, pair, unpair } from "../../node/src/config.ts";

async function fixture(onTestFinished: TestContext["onTestFinished"], isPackaged = false) {
  const dir = await mkdtemp(join(tmpdir(), "alter-desktop-brain-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv("ALTER_NODE_HOME", dir);
  vi.stubEnv("ALTER_DESKTOP_SERVER", "https://gateway.example");
  vi.stubEnv("ALTER_DESKTOP_UPDATES", "off");
  onTestFinished(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  if (isPackaged) {
    const resourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: dir });
    onTestFinished(() => {
      if (resourcesPath) Object.defineProperty(process, "resourcesPath", resourcesPath);
      else Reflect.deleteProperty(process, "resourcesPath");
    });
  }
  const app = Object.assign(new EventEmitter(), { whenReady: async () => {}, isPackaged, getVersion: () => "1", setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: () => true, getPath: () => dir });
  onTestFinished(() => { app.emit("will-quit"); });
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => any>();
  const loadURL = vi.fn(async (_url: string) => {});
  const windowOptions = vi.fn<(options: BrowserWindowConstructorOptions) => void>();
  const trayIcon = vi.fn<(path: string) => void>();
  const setContextMenu = vi.fn<(menu: MenuItemConstructorOptions[]) => void>();
  const setApplicationMenu = vi.fn();
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}, { status: 401 }));
  vi.doMock("electron", () => ({
    app,
    BrowserWindow: class {
      constructor(options: BrowserWindowConstructorOptions) { windowOptions(options); }
      webContents = { setWindowOpenHandler() {}, on() {} };
      on() {}
      isDestroyed() { return false; }
      loadURL = loadURL;
    },
    dialog: {}, ipcMain: { handle: (name: string, handler: () => void) => handlers.set(name, handler) },
    Menu: { setApplicationMenu, buildFromTemplate: (items: MenuItemConstructorOptions[]) => items },
    Notification: { isSupported: () => false },
    net: { fetch }, session: { defaultSession: { cookies: new EventEmitter(), setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } }, shell: {},
    Tray: class {
      constructor(icon: string) { trayIcon(icon); }
      on() {} isDestroyed() { return false; } setToolTip() {} setContextMenu = setContextMenu;
      destroy() {}
    },
  }));
  vi.doMock("@alter/task-workspace/login-path", () => ({ initializeLoginPath: async () => {}, prependSearchPath: (path: string) => path }));
  vi.doMock("../src/harnesses.ts", () => ({ installHarness() {}, installPiOnStartup() {}, listHarnesses() {},
    toolsBin: (tools: string) => tools, writeNodeShim() {} }));
  vi.doMock("../src/updater.ts", () => ({ createUpdater: () => ({}) }));
  const startNode = vi.fn(async () => {}), stopNode = vi.fn(async () => {});
  vi.doMock("../src/helper.ts", () => ({
    defaultLabel: "test", loadOptions: () => ({}), loadPendingRoots: () => undefined, nodeState: async () => ({}),
    savePendingRoots() {}, setRoots() {}, startNode, stopNode, trayStatus: () => "", updateOptions() {},
  }));
  const enableBrain = vi.fn(async (_dir: string, _options: unknown) => {
    if (existsSync(join(dir, "config.json"))) expect(loadConfig(dir).token).toBe("");
    pair(dir, "http://127.0.0.1:12345", "user.local", "test");
  });
  const disableBrain = vi.fn(async () => { unpair(dir); });
  const status = { enabled: false, running: false, relay: "offline", error: undefined as string | undefined };
  const loadBrain = vi.fn<() => { server: string; userId: string } | undefined>(() => undefined);
  const pendingBrainServer = vi.fn<() => string | undefined>(() => undefined);
  vi.doMock("../../node/src/brain.ts", () => ({ brainStatus: () => status, loadBrain, hasPendingBrain: () => false, pendingBrainServer, enableBrain, disableBrain }));
  async function open() {
    await import("../src/main.ts");
    await expect.poll(() => loadURL.mock.calls.length).toBe(1);
  }
  const senderFrame = { url: "https://gateway.example/app" };
  const cookies = { get: vi.fn(async () => [{ name: "alter_gw_4300" }]), remove: vi.fn(async () => {}) };
  const authorized = { senderFrame, sender: { mainFrame: senderFrame, isDestroyed: () => false, loadURL, session: { cookies } } };
  const invoke = (name: string, ...args: unknown[]) => handlers.get("desktop:" + name)!(authorized, ...args);
  return { dir, open, handlers, invoke, fetch, loadURL, enableBrain, disableBrain, loadBrain, pendingBrainServer, startNode, stopNode, status, authorized,
    app, windowOptions, trayIcon, setContextMenu, setApplicationMenu };
}

it.skipIf(process.platform !== "win32")("uses the Alter icon for both the Windows window and tray and removes the default menu", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  await f.open();
  const icon = f.windowOptions.mock.calls[0]?.[0].icon;
  expect(icon).toEqual(expect.stringMatching(/[\\/]build[\\/]icon\.ico$/));
  expect(f.trayIcon).toHaveBeenCalledWith(icon);
  expect(f.app.setAppUserModelId).toHaveBeenCalledWith("top.raymor.alter");
  expect(f.setApplicationMenu).toHaveBeenCalledWith(null);
  expect(f.setContextMenu).toHaveBeenCalledWith(expect.arrayContaining([
    expect.objectContaining({ label: "打开 Alter" }),
    expect.objectContaining({ label: "本机设置…" }),
    expect.objectContaining({ label: "退出 Alter", role: "quit" }),
  ]));
});

it("reports unavailable notifications when Electron lacks support", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  await f.open();
  expect(await f.invoke("notification-status")).toBe("unavailable");
});

it.for([false, true])("gates the runtime override for setup and the helper with isPackaged=%s", async (isPackaged, { onTestFinished }) => {
  const f = await fixture(onTestFinished, isPackaged);
  const runtime = join(f.dir, "runtime");
  vi.stubEnv("ALTER_RUNTIME", "development");
  vi.stubEnv("ALTER_DEV_BRAIN_RUNTIME", runtime);
  await f.open();
  await f.invoke("brain-enable", "code");
  const runtimeEnv = isPackaged ? {} : { ALTER_RUNTIME: "development", ALTER_DEV_BRAIN_RUNTIME: runtime };
  expect(f.enableBrain).toHaveBeenCalledWith(f.dir, expect.objectContaining({ runtimeEnv }));
  expect(f.startNode).toHaveBeenCalledWith(expect.objectContaining({ runtimeEnv }), expect.anything(), true);
});

it("validates, persists and navigates to a new hub after signing out and unpairing", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  vi.stubEnv("ALTER_DESKTOP_SERVER", undefined);
  pair(f.dir, "https://gateway.example", "user.paired");
  await f.open();
  expect(f.invoke("hub")).toEqual({ server: "https://gateway.example", official: false });
  expect(() => f.invoke("set-hub", "http://remote.example")).toThrow(/HTTPS/);
  expect(() => f.invoke("set-hub", "https://alter.raymor.top")).toThrow(/解除原服务器的节点配对/);
  f.loadBrain.mockReturnValueOnce({ server: "https://gateway.example", userId: "user" }).mockReturnValueOnce({
    server: "https://gateway.example", userId: "user",
  }).mockReturnValueOnce({ server: "https://gateway.example", userId: "user" });
  expect(() => f.invoke("set-hub", "https://alter.raymor.top")).toThrow(/停用原服务器的本地 Brain/);
  f.loadBrain.mockReset().mockReturnValue(undefined);
  await f.invoke("sign-out");
  expect(loadConfig(f.dir).token).toBe("");
  expect(f.authorized.sender.session.cookies.remove).toHaveBeenCalledWith("https://gateway.example", "alter_gw_4300");
  expect(f.invoke("set-hub", "https://ALTER.raymor.top:443/app")).toEqual({ server: "https://alter.raymor.top", official: true });
  expect(JSON.parse(await readFile(join(f.dir, "desktop-hub.json"), "utf8"))).toEqual({ server: "https://alter.raymor.top" });
  await expect.poll(() => f.loadURL.mock.calls.at(-1)?.[0]).toBe("https://alter.raymor.top/app");
});

it("keeps the legacy custom hub selected after disabling its local Brain", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  vi.stubEnv("ALTER_DESKTOP_SERVER", undefined);
  f.loadBrain.mockReturnValue({ server: "https://gateway.example", userId: "user" });
  pair(f.dir, "http://127.0.0.1:12345", "user.local");
  f.disableBrain.mockImplementation(async () => { unpair(f.dir); f.loadBrain.mockReturnValue(undefined); });
  await f.open();
  await f.invoke("brain-disable", true);
  expect(f.invoke("hub")).toEqual({ server: "https://gateway.example", official: false });
  expect(JSON.parse(await readFile(join(f.dir, "desktop-hub.json"), "utf8"))).toEqual({ server: "https://gateway.example" });
});

it("surfaces the Brain protocol error during desktop sign-in", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  f.fetch.mockImplementation(async input => new URL(input).pathname.endsWith("/me")
    ? Response.json({ id: "user", brain: { location: "none", online: false } })
    : Response.json({ code: "BRAIN-CODE" }));
  f.status.error = "协议版本不兼容。请升级 Alter 桌面端 / 节点";
  await f.open();
  await expect(f.invoke("signed-in")).rejects.toThrow(f.status.error);
});

it("checks IPC origin, restores failed migrations, and restarts the helper", async ({ onTestFinished }) => {
  const { dir, open, handlers, enableBrain, disableBrain, startNode, stopNode, status, authorized } = await fixture(onTestFinished);
  const original = pair(dir, "https://gateway.example", "user.original", "test", [dir], "session-value");

  await open();
  expect(startNode).toHaveBeenCalledTimes(1);
  startNode.mockClear();
  const hostile = { senderFrame: { url: "https://other.example/app" } };
  expect(() => handlers.get("desktop:brain-enable")!(hostile, "code")).toThrow("Untrusted origin");
  expect(enableBrain).not.toHaveBeenCalled();
  expect(await handlers.get("desktop:brain-status")!(authorized)).toEqual(status);

  enableBrain.mockRejectedValueOnce(new Error("claim failed"));
  await expect(handlers.get("desktop:brain-enable")!(authorized, "code")).rejects.toThrow("claim failed");
  expect(loadConfig(dir)).toEqual(original);
  expect(await readFile(join(dir, "session"), "utf8")).toBe("session-value");
  expect(startNode).toHaveBeenCalledTimes(1);

  await handlers.get("desktop:brain-enable")!(authorized, "code");
  expect(loadConfig(dir).token).toBe("user.local");
  expect(enableBrain).toHaveBeenLastCalledWith(dir, expect.objectContaining({ code: "code", electron: true, server: original.server }));
  await handlers.get("desktop:brain-disable")!(authorized, true);
  expect(disableBrain).toHaveBeenCalledWith(dir, true);
  expect(startNode).toHaveBeenCalledTimes(3);
  expect(stopNode).toHaveBeenCalledTimes(3);
});

for (const channel of ["signed-in", "pair-code"]) {
  it(`enables an unconfigured Brain after ${channel} and waits until it is online`, async ({ onTestFinished }) => {
    const f = await fixture(onTestFinished);
    let signedIn = channel === "signed-in";
    f.fetch.mockImplementation(async (input, init) => {
      switch (new URL(input).pathname) {
        case "/gateway/me":
          if (!signedIn) return Response.json({}, { status: 401 });
          return Response.json({ id: "user", brain: f.startNode.mock.calls.length
            ? { location: "local", online: true } : { location: "none", online: false } });
        case "/gateway/device/pair":
          expect(init?.body).toEqual(expect.stringContaining("DEVICE-CODE"));
          signedIn = true;
          return Response.json({ user: { id: "user" }, server: "https://gateway.example" });
        case "/gateway/pairing-codes":
          expect(init?.body).toBe('{"purpose":"brain"}');
          return Response.json({ code: "BRAIN-CODE" });
        default: throw new Error("Unexpected request " + input);
      }
    });
    await f.open();
    expect(f.loadURL).toHaveBeenCalledWith("https://gateway.example" + (signedIn ? "/gateway/desktop/app" : "/app"));
    await expect(f.invoke(channel, " device-code ")).resolves.toBe(true);
    expect(f.enableBrain).toHaveBeenCalledOnce();
    expect(f.enableBrain).toHaveBeenCalledWith(f.dir, expect.objectContaining({ code: "BRAIN-CODE", electron: true, server: "https://gateway.example" }));
    expect(loadConfig(f.dir)).toMatchObject({ server: "http://127.0.0.1:12345", token: "user.local" });
    expect(f.startNode).toHaveBeenCalledOnce();
  });
}

it("reports an automatic setup failure in Chinese and allows signed-in IPC to retry", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  f.fetch.mockImplementation(async input => new URL(input).pathname.endsWith("/me")
    ? Response.json({ id: "user", brain: f.startNode.mock.calls.length
      ? { location: "local", online: true } : { location: "none", online: false } })
    : Response.json({ code: "BRAIN-CODE" }));
  f.enableBrain.mockRejectedValueOnce(new Error("服务器还没有准备 Brain 运行包"));
  await f.open();
  await expect(f.invoke("signed-in")).rejects.toThrow("启用本地 Brain 失败：服务器还没有准备 Brain 运行包");
  expect(f.startNode).not.toHaveBeenCalled();
  await expect(f.invoke("signed-in")).resolves.toBe(true);
  expect(f.enableBrain).toHaveBeenCalledTimes(2);
});

it("pairs as a regular node when another Mac already runs the Brain", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  f.fetch.mockImplementation(async (input, init) => {
    switch (new URL(input).pathname) {
      case "/gateway/me":
        return Response.json({ id: "user", brain: { location: "local", online: true } });
      case "/gateway/pairing-codes":
        expect(init?.body).toBe("{}");
        return Response.json({ code: "NODE-CODE" });
      case "/gateway/device/pair":
        expect(init?.body).toEqual(expect.stringContaining("NODE-CODE"));
        return Response.json({ user: { id: "user" }, nodeToken: "user.remote", server: "https://gateway.example" });
      default: throw new Error("Unexpected request " + input);
    }
  });
  await f.open();
  await f.invoke("signed-in");
  expect(f.enableBrain).not.toHaveBeenCalled();
  expect(loadConfig(f.dir)).toMatchObject({ server: "https://gateway.example", token: "user.remote" });
  expect(f.startNode).toHaveBeenCalledOnce();
});
