import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { app, BrowserWindow, ipcMain, Menu, net, session, shell, type IpcMainInvokeEvent } from "electron";
import { atomicWrite, configDir, loadConfig, pair } from "../../node/src/config.ts";
import { initializeLoginPath, prependSearchPath } from "@alter/task-workspace/login-path";
import { installHarness, listHarnesses, writeNodeShim } from "./harnesses.ts";
import { defaultLabel, loadOptions, nodeState, saveOptions, startNode, stopNode, type Helper, type Options } from "./helper.ts";
import { startReplacement } from "./update-install.ts";
import { createUpdater } from "./updater.ts";

const dir = configDir();
const tools = path.join(homedir(), "Library/Application Support/Alter/tools");
const label = process.env.ALTER_DESKTOP_LABEL || defaultLabel;
const computer = hostname().replace(/\.local$/, "");

function paired() {
  try { return existsSync(path.join(dir, "config.json")) ? loadConfig(dir) : undefined; } catch { return undefined; }
}
const server = () => process.env.ALTER_DESKTOP_SERVER || paired()?.server || "https://alter.raymor.top";
const resource = (...parts: string[]) => path.join(app.isPackaged ? process.resourcesPath : __dirname, ...parts);

function helper(): Helper {
  const pathPrefix = path.join(tools, "bin");
  return { label, program: process.execPath, script: resource("alter-node.mjs"), nodeHome: process.env.ALTER_NODE_HOME,
    searchPath: prependSearchPath(pathPrefix), pathPrefix };
}

async function gateway(route: string, body: unknown) {
  const res = await net.fetch(server() + route, {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

// Both sign-in paths end here: the gateway issues a node token for this computer and sets the web session cookie.
async function claim(code: string) {
  const result = await gateway("/gateway/device/pair", { code, name: computer });
  const existing = paired();
  pair(dir, result.server || server(), result.nodeToken, result.name || computer, existing?.roots.length ? undefined : [homedir()]);
  await startNode(helper(), loadOptions(dir));
}

let pairing: Promise<void> | undefined;
async function ensureNode() {
  if (paired()) return startNode(helper(), loadOptions(dir));
  pairing ??= gateway("/gateway/pairing-codes", {}).then(({ code }) => claim(code)).finally(() => { pairing = undefined; });
  return pairing;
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

function bridge(updates: ReturnType<typeof createUpdater>) {
  handle("desktop:signed-in", () => ensureNode());
  handle("desktop:pair-code", async (_event, code: unknown) => {
    if (typeof code !== "string" || !code.trim()) throw new Error("请输入配对码");
    await claim(code.trim().toUpperCase());
  });
  handle("desktop:node-status", async () => {
    const config = paired();
    return { paired: !!config, name: config?.name ?? null, server: server(), roots: config?.roots ?? [],
      options: loadOptions(dir), ...(await nodeState(label, dir)) };
  });
  handle("desktop:node-options", async (_event, input: Partial<Options>) => {
    const options = { ...loadOptions(dir), ...input };
    if (typeof options.autostart !== "boolean" || typeof options.keepAlive !== "boolean") throw new Error("Invalid options");
    saveOptions(dir, options);
    if (paired()) await startNode(helper(), options);
    return options;
  });
  handle("desktop:node-start", () => startNode(helper(), loadOptions(dir)));
  // After the gateway revokes this computer, drop the stale pairing and claim a new one with the current session.
  handle("desktop:node-repair", async () => {
    await stopNode(label);
    rmSync(path.join(dir, "config.json"), { force: true });
    await ensureNode();
  });
  handle("desktop:node-stop", () => stopNode(label));
  handle("desktop:update-status", () => updates.status());
  handle("desktop:update-check", () => updates.check());
  handle("desktop:update-install", () => updates.install().then(() => null, (error: Error) => error.message));
  handle("desktop:harness-list", () => listHarnesses(tools, paired()?.paths));
  handle("desktop:harness-install", (event, id: unknown) => installHarness(id, {
    tools, program: process.execPath, npmCli: resource("npm", "bin", "npm-cli.js"),
    progress: update => {
      const { sender } = event;
      if (!sender.isDestroyed() && trusted(event) && event.senderFrame === sender.mainFrame)
        sender.send("desktop:harness-progress", update);
    },
    refresh: async () => { if (paired()) await startNode(helper(), loadOptions(dir), true); },
  }).then(() => null, (error: Error) => error.message));
}

function startUpdater() {
  const cache = path.join(homedir(), "Library/Caches/Alter/updates");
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

function open() {
  const win = new BrowserWindow({
    width: 1200, height: 820, minWidth: 720, minHeight: 520, title: "Alter",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true },
  });
  const origin = new URL(server()).origin;
  win.webContents.setWindowOpenHandler(({ url }) => { void shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (event, url) => {
    if (URL.parse(url)?.origin !== origin) { event.preventDefault(); void shell.openExternal(url); }
  });
  void win.loadURL(server());
}

app.whenReady().then(async () => {
  // Finder-launched apps get a minimal PATH; the helper needs the login shell's to find codex, claude and friends.
  await initializeLoginPath();
  try { writeNodeShim(tools, process.execPath); }
  catch (error) { console.error("写入 App 的 Node 启动脚本失败", error); }
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  const updates = startUpdater();
  bridge(updates);
  await startPairedNode().catch(error => console.error("启动节点或记录 App 版本失败", error));
  if (process.platform === "darwin") Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: "appMenu" }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" },
  ]));
  open();
  if (process.env.ALTER_DESKTOP_UPDATES !== "off") {
    setTimeout(() => {
      void updates.check();
      setInterval(() => { void updates.check(); }, 6 * 60 * 60_000).unref();
    }, 10_000).unref();
  }
  app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) open(); });
});

// Closing the window leaves the node running under launchd; quitting the app does too.
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
