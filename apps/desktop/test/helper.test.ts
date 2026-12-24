import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, lock, pair } from "../../node/src/config.ts";
import { windowsTaskXml } from "../src/windows-helper.ts";
import { launchAgent, loadOptions, loadPendingRoots, nodeState, setRoots, startNode, trayStatus, updateOptions } from "../src/helper.ts";

const launchctl = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: launchctl }) };
});

const helper = { label: "org.alter.node", program: "/Applications/Alter.app/Contents/MacOS/Alter",
  script: "/Applications/Alter.app/Contents/Resources/alter-node.mjs", searchPath: "/usr/bin:/bin" };
const defaults = { autostart: true, keepAlive: true, onboarded: false };

describe("launchAgent", () => {
  it("runs the app binary as Node and restarts only after an unclean exit", () => {
    const pathPrefix = "/Users/me/Library/Application Support/Alter/tools/bin";
    const plist = launchAgent({ ...helper, pathPrefix, searchPath: `${pathPrefix}:/usr/bin:/bin` }, defaults);
    expect(plist).toContain("<key>ELECTRON_RUN_AS_NODE</key><string>1</string>");
    expect(plist).toContain(`<string>${helper.program}</string><string>${helper.script}</string><string>run</string>`);
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
    expect(plist).toContain(`<key>PATH</key><string>${pathPrefix}:/usr/bin:/bin</string>`);
    expect(plist).toContain(`<key>ALTER_NODE_PATH_PREFIX</key><string>${pathPrefix}</string>`);
  });

  it("omits keepalive and login start when switched off, and escapes paths", () => {
    const plist = launchAgent({ ...helper, script: "/tmp/a&b<c>.mjs", nodeHome: "/tmp/home" }, { ...defaults, autostart: false, keepAlive: false });
    expect(plist).toContain("<key>RunAtLoad</key><false/>");
    expect(plist).not.toContain("KeepAlive");
    expect(plist).toContain("/tmp/a&amp;b&lt;c&gt;.mjs");
    expect(plist).toContain("<key>ALTER_NODE_HOME</key><string>/tmp/home</string>");
  });

  it("sets both runtime variables on the LaunchAgent only in development", () => {
    const runtimeEnv = { ALTER_RUNTIME: "development", ALTER_DEV_BRAIN_RUNTIME: "/tmp/brain&runtime" };
    const plist = launchAgent({ ...helper, runtimeEnv }, defaults);
    expect(plist).toContain("<key>ALTER_RUNTIME</key><string>development</string>");
    expect(plist).toContain("<key>ALTER_DEV_BRAIN_RUNTIME</key><string>/tmp/brain&amp;runtime</string>");
    const regular = launchAgent({ ...helper, runtimeEnv: { ...runtimeEnv, ALTER_RUNTIME: "container" } }, defaults);
    expect(regular).not.toContain("<key>ALTER_RUNTIME</key>");
    expect(regular).not.toContain("<key>ALTER_DEV_BRAIN_RUNTIME</key>");
  });
});

it("defaults onboarding to false, merges legacy options and rejects a non-boolean update", ({ onTestFinished }) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alter-desktop-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  expect(loadOptions(dir)).toEqual(defaults);
  writeFileSync(path.join(dir, "desktop.json"), JSON.stringify({ autostart: false, keepAlive: true }));
  expect(loadOptions(dir)).toEqual({ ...defaults, autostart: false });
  expect(updateOptions(dir, { onboarded: true })).toEqual({ ...defaults, autostart: false, onboarded: true });
  expect(() => updateOptions(dir, { onboarded: "true" } as never)).toThrow("Invalid options");
  expect(loadOptions(dir)).toEqual({ ...defaults, autostart: false, onboarded: true });
});

it("canonicalizes and persists roots, restarting only when paired", async ({ onTestFinished }) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alter-desktop-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "workspace"), alias = path.join(dir, "alias"), other = path.join(dir, "other");
  const file = path.join(dir, "file");
  mkdirSync(workspace);
  mkdirSync(other);
  symlinkSync(workspace, alias, "junction");
  writeFileSync(file, "not a directory");
  const restart = vi.fn(async () => {});
  const roots = [realpathSync.native(workspace), realpathSync.native(other)];
  expect(await setRoots(dir, [workspace, alias, other], restart)).toEqual(roots);
  expect(loadPendingRoots(dir)).toEqual(roots);
  expect(restart).not.toHaveBeenCalled();
  const config = pair(dir, "http://localhost:4300", "admin.fixture", "Laptop", loadPendingRoots(dir));

  for (const input of [null, [], [2], ["workspace"], [workspace, path.join(dir, "missing")], [file]]) {
    await expect(setRoots(dir, input, restart)).rejects.toThrow();
  }
  expect(loadConfig(dir)).toEqual(config);
  expect(restart).not.toHaveBeenCalled();

  restart.mockImplementationOnce(async () => { expect(loadConfig(dir).roots).toEqual([roots[1]]); });
  expect(await setRoots(dir, [other, other], restart)).toEqual([roots[1]]);
  expect(loadConfig(dir)).toEqual({ ...config, roots: [roots[1]] });
  expect(restart).toHaveBeenCalledOnce();
});

it.each([
  [false, null, null, "未配对"], [true, null, "已停止", "节点已停止"], [true, null, "配对被拒绝", "配对已失效"],
  [true, 123, "在线", "本机在线"], [true, 123, "正在连接", "正在连接"], [true, 123, "等待重连", "正在连接"],
  [true, 123, null, "正在连接"], [true, null, "在线", "节点已停止"],
] as const)("maps the tray status for paired=%s, pid=%s and state=%s", (paired, pid, state, label) => {
  expect(trayStatus(paired, { loaded: pid !== null, pid, state })).toBe(label);
});

it("returns the Brain outage reason to the desktop bridge and shows its location in the tray", async ({ onTestFinished }) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alter-desktop-"));
  onTestFinished(() => { launchctl.mockReset(); rmSync(dir, { recursive: true, force: true }); });
  const failure = { code: "BRAIN_OFFLINE", message: "Brain 离线", brain: { location: "local", online: false, name: "工作 Mac", lastSeenAt: 1760000000000 } };
  writeFileSync(path.join(dir, "status.json"), JSON.stringify({ pid: 123, state: failure.message, failure }));
  if (process.platform === "win32") onTestFinished(lock(dir, "run"));
  else launchctl.mockResolvedValueOnce({ stdout: "pid = 123" });
  const status = await nodeState(helper.label, dir);
  expect(status).toMatchObject({ pid: 123, failure });
  expect(trayStatus(true, status)).toBe("Brain 离线（工作 Mac）");
});

it.skipIf(process.platform === "win32")("returns the stopped helper's upgrade status to the desktop bridge", async ({ onTestFinished }) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alter-desktop-"));
  onTestFinished(() => { launchctl.mockReset(); rmSync(dir, { recursive: true, force: true }); });
  const state = "Alter 服务器版本较新，请升级节点";
  writeFileSync(path.join(dir, "status.json"), JSON.stringify({ pid: 123, state, upgrade: "node" }));
  launchctl.mockResolvedValueOnce({ stdout: "last exit code = 0" });
  const stopped = await nodeState(helper.label, dir);
  expect(stopped).toEqual({ loaded: true, pid: null, state, upgrade: "node" });
  expect(trayStatus(true, stopped)).toBe(state);
  launchctl.mockResolvedValueOnce({ stdout: "pid = 456" });
  expect(await nodeState(helper.label, dir)).toEqual({ loaded: true, pid: 456, state: null });
});

it.skipIf(process.platform === "win32")("uses kickstart -k to refresh an already loaded helper", async ({ onTestFinished }) => {
  const home = mkdtempSync(path.join(tmpdir(), "alter-desktop-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  vi.stubEnv("HOME", home);
  let loaded = false;
  launchctl.mockImplementation(async (_program, [verb]) => {
    if (verb === "print" && !loaded) throw new Error("Service not loaded");
    if (verb === "bootstrap") loaded = true;
    return { stdout: "pid = 123", stderr: "" };
  });

  const options = { ...defaults, autostart: false, keepAlive: false };
  await startNode(helper, options);
  await startNode(helper, options, true);
  const target = `gui/${process.getuid!()}/${helper.label}`;
  expect(launchctl.mock.calls.filter(([, args]) => args[0] === "kickstart")).toEqual([
    ["/bin/launchctl", ["kickstart", target]], ["/bin/launchctl", ["kickstart", "-k", target]],
  ]);
});

it("passes the bundled toolchain to Windows tasks without freezing the user PATH", () => {
  const win = { ...helper, program: "C:/Program Files/Alter/Alter.exe", script: "C:/Alter/alter-node.mjs",
    nodeHome: "D:/用户/O'Brien", pathPrefix: "D:/工具", npmCli: "C:/Alter/npm/bin/npm-cli.js", bundledUv: "C:/Alter/uv.exe", piEntry: "C:/Alter/pi.js" };
  const xml = windowsTaskXml("S-1-5-21", "powershell.exe", win, defaults);
  const command = Buffer.from(/-EncodedCommand ([^<]+)/.exec(xml)![1]!, "base64").toString("utf16le");
  expect(command).toContain("D:/用户/O''Brien");
  for (const [key, value] of Object.entries({ ALTER_UV_BUNDLED_PATH: win.bundledUv, ALTER_NODE_NPM_CLI: win.npmCli,
    ALTER_NODE_PATH_PREFIX: win.pathPrefix, ALTER_DESKTOP_PI: win.piEntry })) expect(command).toContain("$env:" + key + " = '" + value + "'");
  expect(command).not.toContain("$env:PATH =");
  expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
});
