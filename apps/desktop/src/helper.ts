import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { atomicWrite, directories, loadConfig, lock, readNodeStatus, saveConfig, type NodeConnectionStatus } from "@alter/node/config";
import { startWindowsNode, stopWindowsNode, windowsNodeState } from "./windows-helper.ts";

const run = promisify(execFile);
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Same label as `alter-node install-service`, so installing the app replaces a CLI-managed node on this account.
export const defaultLabel = "org.alter.node";

export type Options = { autostart: boolean; keepAlive: boolean; onboarded: boolean };
export type Helper = { bundledUv?: string; uvPath?: string; label: string; program: string; script: string; nodeHome?: string; searchPath: string; pathPrefix?: string; npmCli?: string; serviceDir?: string;
  piEntry?: string; runtimeEnv?: { ALTER_RUNTIME?: string; ALTER_DEV_BRAIN_RUNTIME?: string } };
export type NodeState = Pick<NodeConnectionStatus, "upgrade" | "failure"> & { loaded: boolean; pid: number | null; state: string | null };

export function loadOptions(dir: string): Options {
  const defaults = { autostart: true, keepAlive: true, onboarded: false };
  try { return { ...defaults, ...JSON.parse(readFileSync(path.join(dir, "desktop.json"), "utf8")) }; }
  catch { return defaults; }
}

export function saveOptions(dir: string, options: Options) {
  mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, "desktop.json"), JSON.stringify(options, null, 2));
}

export function updateOptions(dir: string, input: Partial<Options>) {
  const { autostart, keepAlive, onboarded } = { ...loadOptions(dir), ...input };
  if (typeof autostart !== "boolean" || typeof keepAlive !== "boolean" || typeof onboarded !== "boolean") {
    throw new Error("Invalid options");
  }
  const options = { autostart, keepAlive, onboarded };
  saveOptions(dir, options);
  return options;
}

export function loadPendingRoots(dir: string): string[] | undefined {
  try { return JSON.parse(readFileSync(path.join(dir, "desktop-roots.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export function savePendingRoots(dir: string, roots: string[]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWrite(path.join(dir, "desktop-roots.json"), JSON.stringify(roots));
}

export async function setRoots(dir: string, input: unknown, restart: () => Promise<void>) {
  if (!Array.isArray(input) || !input.length || [...input].some(root => typeof root !== "string" || !path.isAbsolute(root))) {
    throw new Error("请提供至少一个绝对目录路径");
  }
  const roots = directories(input);
  const release = lock(dir, "config");
  try {
    if (!existsSync(path.join(dir, "config.json"))) {
      savePendingRoots(dir, roots);
      return roots;
    }
    saveConfig(dir, { ...loadConfig(dir), roots });
  } finally { release(); }
  await restart();
  return roots;
}

export function trayStatus(paired: boolean, { pid, state, upgrade, failure }: NodeState) {
  if (!paired) return "未配对";
  if (failure?.code === "PAIRING_REJECTED") return "配对已失效，请重新配对";
  if (failure?.code === "BRAIN_OFFLINE") {
    const where = failure.brain?.name ?? (failure.brain?.location === "cloud" ? "云端" : failure.brain?.location === "local" ? "本地电脑" : undefined);
    return where ? `Brain 离线（${where}）` : "Brain 离线";
  }
  if (failure) return failure.message;
  if (state && (upgrade || state.startsWith("协议版本不兼容"))) return state;
  if (!pid) return state === "配对被拒绝" ? "配对已失效" : "节点已停止";
  return state === "在线" ? "本机在线" : "正在连接";
}

// The app binary runs as plain Node for the helper, so users need no separate Node install.
// KeepAlive restarts a crashed or killed node; a clean exit (stopping from the app) stays stopped.
const logFile = (helper: Helper) => path.join(helper.serviceDir ?? path.join(homedir(), "Library/Logs/Alter"), "node.log");

export function launchAgent(helper: Helper, options: Options) {
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1", PATH: helper.searchPath };
  if (helper.bundledUv) env.ALTER_UV_BUNDLED_PATH = helper.bundledUv;
  if (helper.uvPath) env.ALTER_UV_PATH = helper.uvPath;
  if (helper.nodeHome) env.ALTER_NODE_HOME = helper.nodeHome;
  if (helper.pathPrefix) env.ALTER_NODE_PATH_PREFIX = helper.pathPrefix;
  if (helper.npmCli) env.ALTER_NODE_NPM_CLI = helper.npmCli;
  if (helper.runtimeEnv?.ALTER_RUNTIME === "development" && helper.runtimeEnv.ALTER_DEV_BRAIN_RUNTIME) {
    env.ALTER_RUNTIME = "development";
    env.ALTER_DEV_BRAIN_RUNTIME = helper.runtimeEnv.ALTER_DEV_BRAIN_RUNTIME;
  }
  const log = logFile(helper);
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(helper.label)}</string>
  <key>ProgramArguments</key><array><string>${xml(helper.program)}</string><string>${xml(helper.script)}</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
  <key>RunAtLoad</key>${options.autostart ? "<true/>" : "<false/>"}
  ${options.keepAlive ? "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>" : ""}
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

const domain = () => "gui/" + process.getuid!();

// Rewritten on every launch, so moving or updating the app keeps the agent pointing at the current binary.
export async function startNode(helper: Helper, options: Options, restart = false) {
  if (process.platform === "win32") return startWindowsNode(helper, options, restart);
  const file = path.join(helper.serviceDir ?? path.join(homedir(), "Library/LaunchAgents"), helper.label + ".plist");
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.dirname(logFile(helper)), { recursive: true });
  const next = launchAgent(helper, options);
  const changed = !existsSync(file) || readFileSync(file, "utf8") !== next;
  if (changed) {
    atomicWrite(file, next);
    await run("/bin/launchctl", ["bootout", `${domain()}/${helper.label}`]).catch(() => {});
  }
  const { loaded } = await nodeState(helper.label, "");
  if (!loaded) await run("/bin/launchctl", ["bootstrap", domain(), file]);
  await run("/bin/launchctl", ["kickstart", ...(restart && loaded ? ["-k"] : []), `${domain()}/${helper.label}`]);
}

export async function stopNode(label: string, dir = "") {
  if (process.platform === "win32") return stopWindowsNode(label, dir);
  await run("/bin/launchctl", ["bootout", `${domain()}/${label}`]).catch(() => {});
  // bootout returns before the job is gone; wait so the status shown next is accurate.
  for (let i = 0; i < 30 && (await nodeState(label, "")).loaded; i++) await new Promise(r => setTimeout(r, 100));
}

export async function nodeState(label: string, dir: string): Promise<NodeState> {
  if (process.platform === "win32") return windowsNodeState(dir);
  let printed = "", loaded = true;
  try { printed = (await run("/bin/launchctl", ["print", `${domain()}/${label}`])).stdout; }
  catch { loaded = false; }
  const pid = Number(/^\s*pid = (\d+)/m.exec(printed)?.[1]) || null;
  // When stopped, status.json holds the helper's final state.
  const stored = dir ? readNodeStatus(dir) : undefined;
  const status = !pid || stored?.pid === pid ? stored : undefined;
  return { loaded, pid, state: status?.state ?? null, ...(status?.upgrade && { upgrade: status.upgrade }),
    ...(status?.failure && { failure: status.failure }) };
}
