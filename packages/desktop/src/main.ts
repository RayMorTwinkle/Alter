import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog, ipcMain, Menu, net, session, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from "electron";
import { parseNodeToken } from "../../node-protocol/src/index.ts";
import { atomicWrite, configDir, loadConfig, pair, saveConfig, unpair } from "../../node/src/config.ts";
import { brainStatus, disableBrain, enableBrain, hasPendingBrain, loadBrain } from "../../node/src/brain.ts";
import { initializeLoginPath, prependSearchPath } from "@alter/task-workspace/login-path";
import { installHarness, installPiOnStartup, listHarnesses, toolsBin, writeBundledWindowsPi, writeNodeShim } from "./harnesses.ts";
import { defaultLabel, loadOptions, loadPendingRoots, nodeState, savePendingRoots, setRoots, startNode as startHelper, stopNode as stopHelper, trayStatus,
  updateOptions, type Helper, type Options } from "./helper.ts";
import { startReplacement } from "./update-install.ts";
import { createUpdater } from "./updater.ts";
import { removeWindowsNodeTask } from "./windows-helper.ts";
import { startWindowsReplacement, verifyWindowsInstaller } from "./windows-update.ts";
import { defaultDesktopServer, devLogin } from "./dev-login.ts";
import { createDevHelper } from "./dev-helper.ts";
import { keepAlterInWindow } from "./navigation.ts";

const dir = configDir();
const windows = process.platform === "win32";
const bundledPi = windows && app.isPackaged;
const label = process.env.ALTER_DESKTOP_LABEL || defaultLabel;
const computer = process.env.ALTER_DESKTOP_NAME || hostname().replace(/\.local$/, "");
const developmentLogin = app.isPackaged ? undefined : devLogin(process.env.ALTER_DESKTOP_SERVER, process.env.ALTER_DESKTOP_DEV_LOGIN,
  process.env.ALTER_DESKTOP_DEV_REMOTE === "1");
const foreground = windows && !app.isPackaged && process.env.ALTER_DESKTOP_DEV_MODE === "1" ? createDevHelper(dir) : undefined;
const testOrigin = URL.parse(process.env.ALTER_DESKTOP_SERVER ?? "");
const localTestPassword = foreground && testOrigin?.protocol === "http:" && testOrigin.hostname === "127.0.0.1" &&
  testOrigin.origin === process.env.ALTER_DESKTOP_SERVER ? process.env.ALTER_DESKTOP_LOCAL_TEST_PASSWORD : undefined;
delete process.env.ALTER_DESKTOP_LOCAL_TEST_PASSWORD;
const isolated = !!(developmentLogin || foreground);
const tools = isolated ? path.join(dir, "tools") : windows
  ? path.join(process.env.LOCALAPPDATA || app.getPath("userData"), "Alter", "tools")
  : path.join(homedir(), "Library/Application Support/Alter/tools");
const devUserFile = path.join(dir, "desktop-dev-user");
if (isolated) {
  const normalDir = windows ? path.join(app.getPath("appData"), "alter-node") : path.join(homedir(), "Library/Application Support/alter-node");
  if (!process.env.ALTER_NODE_HOME || path.relative(dir, normalDir) === "" || label === defaultLabel) {
    throw new Error("开发模式需要独立的 ALTER_NODE_HOME 和 ALTER_DESKTOP_LABEL");
  }
  const profile = path.join(dir, "electron");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
}

function storedConfig() {
  try { return loadConfig(dir); } catch { return undefined; }
}
function paired() {
  const config = storedConfig();
  return config?.token ? config : undefined;
}
let previousServer = defaultDesktopServer;
function server() {
  let brainServer: string | undefined;
  try { brainServer = loadBrain(dir)?.server; } catch { /* The Brain status handler reports invalid configuration. */ }
  return previousServer = process.env.ALTER_DESKTOP_SERVER || brainServer || paired()?.server || previousServer;
}
const resource = (...parts: string[]) => path.join(app.isPackaged ? process.resourcesPath : __dirname, ...parts);
const desktopIcon = (name: string) => app.isPackaged ? resource(name) : path.join(__dirname, "../build", name);
const appTitle = foreground ? "Alter 开发版" : "Alter";
let quitting = false;
const stopNode = (label: string) => foreground ? foreground.stop() : stopHelper(label, dir);
function startNode(helper: Helper, options: Options, restart = false) {
  if (foreground) return quitting ? Promise.resolve() : foreground.start(helper, restart);
  return startHelper(helper, options, restart);
}

function helper(): Helper {
  const pathPrefix = toolsBin(tools);
  return { label, program: process.execPath, script: resource("alter-node.mjs"), nodeHome: windows ? dir : process.env.ALTER_NODE_HOME,
    searchPath: prependSearchPath(pathPrefix), pathPrefix, serviceDir: isolated ? dir : undefined, piEntry: process.env.ALTER_DESKTOP_PI };
}

async function gateway(route: string, body?: unknown, signal = AbortSignal.timeout(45_000)) {
  const res = await net.fetch(new URL(route, server()).href, {
    credentials: "include", signal,
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    ...(developmentLogin || localTestPassword ? { redirect: "error" } : {}),
  }).catch(error => {
    throw new Error(signal.aborted ? "连接 Alter 网关超时" : "无法连接 Alter 网关，请检查网络", { cause: error });
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error === "Brain offline" ? "运行 Brain 的电脑不在线，请先打开那台电脑上的 Alter" : data.error || `请求失败（${res.status}）`);
  return data;
}

type GatewayAccount = { id: string; brain?: { location: "none" | "cloud" | "local"; online: boolean } };
async function account(signal = AbortSignal.timeout(10_000)): Promise<GatewayAccount> {
  return gateway("/gateway/me", undefined, signal);
}

async function claim(code: string): Promise<boolean | void> {
  const result = await gateway("/gateway/device/pair", { code, name: computer });
  if (!result.nodeToken) return finishSignIn(await account());
  const existing = storedConfig();
  const roots = existing?.roots.length ? undefined : loadPendingRoots(dir) ?? [homedir()];
  pair(dir, result.server || server(), result.nodeToken, result.name || computer, roots);
  rmSync(path.join(dir, "desktop-roots.json"), { force: true });
  await startNode(helper(), loadOptions(dir));
  // A first sign-in pairs after startup, so the built-in pi check has to run here too.
  ensurePi();
}

// Installs the built-in pi in the background when this paired computer lacks a working one.
function ensurePi() {
  if (bundledPi) return;
  void installPiOnStartup(dir, paired(), {
    tools, program: process.execPath, npmCli: resource("npm", "bin", "npm-cli.js"),
    refresh: async () => { if (paired()) await startNode(helper(), loadOptions(dir), true); },
  });
}

let pairing: Promise<boolean | void> | undefined;
let changingBrain: Promise<void> | undefined;
async function waitForBrain(id: string) {
  const signal = AbortSignal.timeout(60_000);
  try {
    for (;;) {
      const user = await account(signal);
      if (user.id !== id) throw new Error("登录账号已变化");
      if (user.brain?.location === "local" && user.brain.online) return true;
      await delay(500, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw new Error("本地 Brain 尚未连上中转，请检查网络后重试");
    throw error;
  }
}

async function finishSignIn(user: GatewayAccount): Promise<boolean | void> {
  const config = paired();
  if (!config && (user.brain?.location === "none" || hasPendingBrain(dir, new URL(server()).origin, user.id))) {
    try {
      const { code } = await gateway("/gateway/pairing-codes", { purpose: "brain" });
      await activateBrain(code, user.id);
      return await waitForBrain(user.id);
    } catch (error) {
      throw new Error(`启用本地 Brain 失败：${(error as Error).message}`);
    }
  }
  if (config) {
    if (user.brain?.location === "none") throw new Error("这台电脑已配对，请先解除原配对再启用本地 Brain");
    await startNode(helper(), loadOptions(dir));
    if (user.brain?.online === false && loadBrain(dir)?.userId === user.id) return waitForBrain(user.id);
    return;
  }
  const { code } = await gateway("/gateway/pairing-codes", {});
  return claim(code);
}

async function ensureNode() {
  if (changingBrain) return changingBrain;
  pairing ??= account().then(finishSignIn).finally(() => { pairing = undefined; });
  return pairing;
}

async function signInForDevelopment({ username, passwordFile }: NonNullable<ReturnType<typeof devLogin>>) {
  rmSync(devUserFile, { force: true });
  const password = readFileSync(passwordFile, "utf8").replace(/^\uFEFF/, "").trimEnd();
  if (!password) throw new Error("开发账号密码文件为空");
  const user = await gateway("/gateway/login", { username, password });
  const config = paired();
  if (config && ((loadBrain(dir)?.server ?? config.server) !== new URL(server()).origin || parseNodeToken(config.token)?.userId !== user.id)) {
    await stopNode(label);
    unpair(dir);
  }
  await ensureNode();
  ensurePi();
}

async function signInForLocalTest(password: string) {
  rmSync(devUserFile, { force: true });
  await gateway("/api/login", { password });
  await gateway("/api/service");
  const config = paired();
  if (config) {
    if (config.server !== server()) saveConfig(dir, { ...config, server: server() });
  } else {
    const { token } = await gateway("/api/nodes", { name: computer });
    pair(dir, server(), token, computer, loadPendingRoots(dir));
    rmSync(path.join(dir, "desktop-roots.json"), { force: true });
  }
  await startNode(helper(), loadOptions(dir));
  ensurePi();
}

// Bridge calls are honoured only from the configured server's pages.
function trustedUrl(input: string) {
  const url = URL.parse(input);
  return url?.origin === new URL(server()).origin;
}
function trusted(event: IpcMainInvokeEvent) { return trustedUrl(event.senderFrame?.url ?? ""); }
function handle(channel: string, fn: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error("Untrusted origin");
    return fn(event, ...args);
  });
}

function changeBrain(work: () => Promise<void>) {
  if (changingBrain) throw new Error("Brain 正在迁移，请稍后重试");
  changingBrain = work().finally(() => { changingBrain = undefined; });
  return changingBrain;
}

async function activateBrain(code: string, userId?: string) {
  const origin = server(), original = paired();
  if (original && loadBrain(dir)) throw new Error("这台电脑已启用本地 Brain");
  const sessionFile = path.join(dir, "session");
  const savedSession = existsSync(sessionFile) ? readFileSync(sessionFile, "utf8") : undefined;
  await stopNode(label);
  try {
    unpair(dir);
    await enableBrain(dir, { server: origin, code, name: original?.name ?? computer, electron: true, userId,
      roots: original?.roots.length ? undefined : loadPendingRoots(dir) ?? [homedir()] });
  } catch (error) {
    if (original) {
      saveConfig(dir, original);
      if (savedSession !== undefined) atomicWrite(sessionFile, savedSession, true);
      await startNode(helper(), loadOptions(dir), true).catch(() => {});
    }
    throw error;
  }
  rmSync(path.join(dir, "desktop-roots.json"), { force: true });
  await startNode(helper(), loadOptions(dir), true);
  ensurePi();
}

function bridge(updates: ReturnType<typeof createUpdater>) {
  handle("desktop:brain-status", () => brainStatus(dir));
  handle("desktop:brain-enable", (_event, code: unknown) => {
    if (typeof code !== "string" || !code.trim()) throw new Error("请输入配对码");
    return changeBrain(async () => {
      await pairing;
      await activateBrain(code.trim());
      const brain = loadBrain(dir);
      if (brain) await waitForBrain(brain.userId);
    });
  });
  handle("desktop:brain-disable", (_event, discardLocal: unknown) => {
    if (discardLocal !== undefined && typeof discardLocal !== "boolean") throw new Error("无效的 Brain 迁移选项");
    return changeBrain(async () => {
      await pairing;
      server();
      await stopNode(label);
      try { await disableBrain(dir, discardLocal); }
      catch (error) {
        if (paired()) await startNode(helper(), loadOptions(dir), true).catch(() => {});
        throw error;
      }
      await startNode(helper(), loadOptions(dir), true);
    });
  });
  handle("desktop:signed-in", () => ensureNode());
  handle("desktop:pair-code", async (_event, code: unknown) => {
    if (changingBrain) throw new Error("Brain 正在迁移，请稍后重试");
    if (typeof code !== "string" || !code.trim()) throw new Error("请输入配对码");
    pairing ??= claim(code.trim().toUpperCase()).finally(() => { pairing = undefined; });
    return pairing;
  });
  handle("desktop:node-status", async () => {
    const config = paired();
    const options = loadOptions(dir);
    return { paired: !!config, name: config?.name ?? null, server: server(), roots: storedConfig()?.roots ?? loadPendingRoots(dir) ?? [],
      version: app.getVersion(), options: foreground ? { ...options, autostart: false, keepAlive: false } : options,
      ...(foreground && { foreground: true }), ...(await nodeState(label, dir)) };
  });
  handle("desktop:node-choose-folders", async event => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = { properties: ["openDirectory", "multiSelections", "createDirectory"] };
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });
  handle("desktop:node-set-roots", (_event, roots: unknown) => setRoots(dir, roots, () => startNode(helper(), loadOptions(dir), true)));
  handle("desktop:node-options", async (_event, input: Partial<Options>) => {
    const options = updateOptions(dir, input);
    if (paired()) await startNode(helper(), options);
    return options;
  });
  handle("desktop:node-start", () => startNode(helper(), loadOptions(dir)));
  // After the gateway revokes this computer, drop the stale pairing and claim a new one with the current session.
  handle("desktop:node-repair", async () => {
    if (changingBrain || loadBrain(dir)) throw new Error("请先停止迁移或将 Brain 改回云端");
    await stopNode(label);
    const roots = paired()?.roots;
    if (roots?.length) savePendingRoots(dir, roots);
    unpair(dir);
    await ensureNode();
  });
  handle("desktop:node-stop", () => stopNode(label));
  handle("desktop:update-status", () => updates.status());
  handle("desktop:update-check", () => updates.check());
  handle("desktop:update-install", () => updates.install().then(() => null, (error: Error) => error.message));
  handle("desktop:harness-list", () => listHarnesses(tools, paired()?.paths, dir));
  handle("desktop:harness-install", async (event, id: unknown) => {
    if (bundledPi && id === "pi") {
      try {
        writeBundledWindowsPi(tools, process.resourcesPath);
        if (paired()) await startNode(helper(), loadOptions(dir), true);
        return null;
      } catch (error) { return (error as Error).message; }
    }
    return installHarness(id, {
      tools, program: process.execPath, npmCli: resource("npm", "bin", "npm-cli.js"),
      progress: update => {
        const { sender } = event;
        if (!sender.isDestroyed() && trusted(event) && event.senderFrame === sender.mainFrame)
          sender.send("desktop:harness-progress", update);
      },
      refresh: async () => { if (paired()) await startNode(helper(), loadOptions(dir), true); },
    }).then(() => null, (error: Error) => error.message);
  });
}

function startUpdater() {
  const cache = isolated || windows ? path.join(dir, "updates") : path.join(homedir(), "Library/Caches/Alter/updates");
  const errorFile = path.join(dir, "desktop-update-error");
  let previousError: string | undefined;
  try {
    previousError = readFileSync(errorFile, "utf8").trim();
    rmSync(errorFile, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("读取更新结果失败", error);
  }
  return createUpdater({ current: app.getVersion(), packaged: app.isPackaged, arch: process.arch,
    executable: process.execPath, cache, server, fetch: (input, init) => net.fetch(input, init), previousError,
    change: state => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        const sender = win.webContents;
        if (sender.isDestroyed()) continue;
        const frame = sender.mainFrame;
        if (frame && !frame.detached && trustedUrl(frame.url)) {
          sender.send("desktop:update-state", state);
        }
      }
    },
    windows: windows ? {
      verify: (file, version) => verifyWindowsInstaller(file, process.execPath, version),
      replace: async file => {
        await stopNode(label);
        try { await startWindowsReplacement(file); }
        catch (error) {
          if (paired()) await startNode(helper(), loadOptions(dir)).catch(() => {});
          throw error;
        }
        setImmediate(() => app.quit());
      },
    } : undefined,
    replace: async (next, current, version, requirement) => {
      mkdirSync(dir, { recursive: true });
      await startReplacement(next, current, { cache, errorFile, version, requirement });
      setImmediate(() => app.quit());
    },
  });
}

async function startPairedNode() {
  const versionFile = path.join(dir, "desktop-version"), version = app.getVersion();
  const previous = app.isPackaged && existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : "";
  if (paired()) await startNode(helper(), loadOptions(dir), !!previous && previous !== version);
  if (app.isPackaged && previous !== version) {
    mkdirSync(dir, { recursive: true });
    atomicWrite(versionFile, version + "\n");
  }
}

let mainWindow: BrowserWindow | undefined;
function open(devUser?: string) {
  const win = mainWindow = new BrowserWindow({
    // Below 900 px the web app switches to its phone layout; the window keeps the sidebar layout.
    width: 1200, height: 820, minWidth: 900, minHeight: 560, title: appTitle,
    show: !developmentLogin && !localTestPassword,
    ...(windows ? { icon: desktopIcon("icon.ico") } : { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 20 }, vibrancy: "sidebar" as const,
      visualEffectState: "followWindow" as const, backgroundColor: "#00000000" }),
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true,
      additionalArguments: [`--alter-desktop-version=${app.getVersion()}`] },
  });
  if (foreground) {
    win.on("page-title-updated", event => event.preventDefault());
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.control && input.shift && input.key.toLowerCase() === "i") {
        event.preventDefault();
        win.webContents.toggleDevTools();
      }
    });
  }
  if (windows && !foreground) win.on("close", event => {
    if (!quitting) { event.preventDefault(); win.hide(); }
  });
  const origin = new URL(server()).origin;
  keepAlterInWindow(win, origin);
  const userRequest = localTestPassword ? Promise.resolve(undefined) : account().catch(() => undefined);
  void userRequest.then(user => {
    if (win.isDestroyed()) return;
    const route = user?.brain?.online === false ? "/gateway/desktop/app" : "/app";
    return win.loadURL(new URL(route, origin).href);
  }).then(() => {
    if (localTestPassword) win.show();
    else if (developmentLogin) win.showInactive();
    if (devUser) atomicWrite(devUserFile, devUser + "\n", true);
  }).catch(error => {
    console.error("加载 Alter 窗口失败", error);
    if (devUser) app.exit(1);
  });
  return win;
}

function showWindow(view?: "chat" | "local" | "nodes") {
  const existing = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const win = existing ?? open();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (!view) return;
  const sender = win.webContents;
  const navigate = () => {
    const frame = sender.mainFrame;
    if (frame && !frame.detached && trustedUrl(frame.url)) sender.send("desktop:navigate", view);
  };
  if (!existing || sender.isLoadingMainFrame()) sender.once("did-finish-load", navigate);
  else navigate();
}

function startTray() {
  const tray = new Tray(desktopIcon(windows ? "icon.ico" : "trayTemplate.png"));
  tray.setToolTip(appTitle);
  async function refresh() {
    const state = await nodeState(label, dir), isPaired = !!paired();
    const summary = trayStatus(isPaired, state);
    let brain: ReturnType<typeof brainStatus> | undefined;
    try { brain = brainStatus(dir); } catch { /* Keep the rest of the tray available. */ }
    const status = { summary, isPaired, running: !!state.pid, brain };
    if (!tray.isDestroyed()) {
      tray.setToolTip(`${appTitle} · ${summary}`);
      if (windows) tray.setContextMenu(trayMenu(status));
    }
    return status;
  }
  function trayMenu({ summary, isPaired, running, brain }: Awaited<ReturnType<typeof refresh>>) {
    const items: MenuItemConstructorOptions[] = [
      { label: summary, enabled: false },
      ...(brain?.enabled ? [{ label: brain.relay === "connected" ? "本地 Brain：在线" : "本地 Brain：中转断开", enabled: false }] : []),
      { type: "separator" },
      { label: "打开 Alter", click: () => showWindow() },
      { label: "本机设置…", click: () => showWindow("local") },
    ];
    if (isPaired) items.push({ label: running ? "停止节点" : "启动节点", click: () => {
      const work = running ? stopNode(label) : startNode(helper(), loadOptions(dir));
      void work.catch(error => console.error("切换节点状态失败", error)).then(refresh);
    } });
    items.push({ type: "separator" }, { label: "退出 Alter", role: "quit" });
    return Menu.buildFromTemplate(items);
  }
  async function showMenu() {
    const status = await refresh();
    if (!tray.isDestroyed()) tray.popUpContextMenu(trayMenu(status));
  }
  if (windows) {
    tray.setContextMenu(trayMenu({ summary: appTitle, isPaired: false, running: false, brain: undefined }));
    tray.on("click", () => showWindow());
  } else {
    tray.on("click", () => { void showMenu(); });
    tray.on("right-click", () => { void showMenu(); });
  }
  void refresh();
  const timer = setInterval(() => { void refresh(); }, 10_000);
  app.once("will-quit", () => { clearInterval(timer); tray.destroy(); });
}

const removingTask = windows && app.isPackaged && process.argv.includes("--remove-node-task");
const primaryInstance = !windows || removingTask || app.requestSingleInstanceLock();
if (removingTask) void removeWindowsNodeTask(label, dir).then(() => app.exit(0), error => {
  console.error("无法停止或移除 Alter 后台任务", error);
  app.exit(1);
});
else if (!primaryInstance) app.quit();
else void app.whenReady().then(async () => {
  // Finder-launched apps get a minimal PATH; the helper needs the login shell's to find codex, claude and friends.
  await initializeLoginPath();
  try {
    writeNodeShim(tools, process.execPath);
    if (bundledPi) writeBundledWindowsPi(tools, process.resourcesPath);
  }
  catch (error) { console.error("写入 App 的 Node 启动脚本失败", error); }
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  const updates = startUpdater();
  bridge(updates);
  if (localTestPassword) await signInForLocalTest(localTestPassword);
  else if (developmentLogin) await signInForDevelopment(developmentLogin);
  else {
    await startPairedNode().catch(error => console.error("启动节点或记录 App 版本失败", error));
    ensurePi();
  }
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: "appMenu" }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" },
    ]));
  } else if (windows) {
    app.setAppUserModelId(foreground ? "top.raymor.alter.dev" : "top.raymor.alter");
    Menu.setApplicationMenu(null);
  }
  if (process.platform === "darwin" || windows) startTray();
  open(localTestPassword ? "local-test" : developmentLogin?.username);
  if (process.env.ALTER_DESKTOP_UPDATES !== "off") {
    setTimeout(() => {
      void updates.check();
      setInterval(() => { void updates.check(); }, 6 * 60 * 60_000).unref();
    }, 10_000).unref();
  }
  app.on("activate", () => { if (!mainWindow || mainWindow.isDestroyed()) open(); });
  if (windows) app.on("second-instance", () => showWindow());
}).catch(error => {
  console.error("启动 Alter 失败", error);
  app.exit(1);
});

if (foreground && process.connected) {
  process.on("message", message => { if (message === "quit-development" && !quitting) app.quit(); });
  process.once("disconnect", () => { if (!quitting) app.quit(); });
}
app.on("before-quit", event => {
  if (quitting) return;
  quitting = true;
  if (foreground) {
    event.preventDefault();
    void foreground.stop().finally(() => app.quit());
  }
});
app.on("window-all-closed", () => { if (foreground || (process.platform !== "darwin" && !windows)) app.quit(); });
