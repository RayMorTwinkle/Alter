import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brainOfflineCode, connectionErrorCode, hubUnreachableCode, isExistingBrowser, isExtensionToken, isPlaywrightBackend,
  pairingRejectedCode, parseBrainClose, parseNodeToken, protocolMismatchCode, brainOfflineCloseCode,
  type BrainConnection, type BrowserConfig, type HarnessId, type Hello, type ProtocolUpgrade } from "@alter/node-protocol";

export type Platform = Hello["platform"];
export type Config = { nodeId: string; name: string; server: string; token: string; roots: string[]; models?: Partial<Record<HarnessId, string>>;
  paths?: Partial<Record<HarnessId, string>>; skillsDir?: string; browser?: BrowserConfig };
const failureCodes = [brainOfflineCode, hubUnreachableCode, pairingRejectedCode, protocolMismatchCode, connectionErrorCode] as const;
export type NodeFailure = { code: typeof failureCodes[number]; message: string; detailCode?: number | string; brain?: BrainConnection };
export type NodeConnectionStatus = { state: string; pid: number; upgrade?: ProtocolUpgrade; failure?: NodeFailure };

const cloudRoot = "/work";

export function configDir(platform = process.platform, home = homedir(), appData = process.env.APPDATA) {
  // Lets one computer run a second node (or a smoke test) without touching the real pairing.
  if (process.env.ALTER_NODE_HOME) return path.resolve(process.env.ALTER_NODE_HOME);
  if (platform === "win32") return path.win32.join(appData || path.win32.join(home, "AppData", "Roaming"), "alter-node");
  if (platform === "darwin") return path.posix.join(home, "Library/Application Support/alter-node");
  if (platform === "linux") return path.posix.join(home, ".config/alter-node");
  throw new Error("不支持此操作系统");
}

export function windowsUserSid() {
  const system = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const output = execFileSync(path.join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = output.match(/S-1-\d+(?:-\d+)+/i)?.[0];
  if (!sid) throw new Error("无法取得当前用户 SID");
  return sid;
}

export function restrictWindowsFile(file: string) {
  const system = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
  execFileSync(path.join(system, "icacls.exe"), [file, "/inheritance:r", "/grant:r", "*" + windowsUserSid() + ":F"], { windowsHide: true });
}

export function atomicWrite(file: string, value: string, privateConfig = false) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, "", { flag: "wx", mode: 0o600 });
    if (privateConfig && process.platform === "win32") restrictWindowsFile(tmp);
    writeFileSync(tmp, value, { flush: true });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

// SQLite releases the write lock even when the owner is killed.
export function lock(dir: string, name: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, name + ".lock"));
  try { db.exec("BEGIN IMMEDIATE"); }
  catch (err) { db.close(); throw err; }
  return () => db.close();
}

function validBrowser(value: unknown) {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { backend, browser, extensionToken } = value as Record<string, unknown>;
  return (backend === "ego" && (browser === undefined || isExistingBrowser(browser)) ||
    isPlaywrightBackend(backend) && isExistingBrowser(browser) || backend === "off" && browser === undefined) &&
    (extensionToken === undefined || isExtensionToken(extensionToken));
}

export class Unpaired extends Error {}

export function loadConfig(dir: string, env = process.env): Config {
  const file = path.join(dir, "config.json");
  if (!existsSync(file)) throw new Unpaired("请先运行 alter-node pair");
  const text = readFileSync(file, "utf8");
  try {
    const c = JSON.parse(text);
    if (typeof c?.nodeId === "string" && typeof c.name === "string" && typeof c.server === "string" &&
      typeof c.token === "string" && (parseNodeToken(c.token) || (!c.token && !c.server)) && Array.isArray(c.roots) &&
      [c.models, c.paths].every(map => map === undefined || (map !== null && typeof map === "object" && !Array.isArray(map) &&
        Object.values(map).every(value => typeof value === "string" && value.trim()))) &&
      validBrowser(c.browser) &&
      (c.skillsDir === undefined || typeof c.skillsDir === "string" && !!c.skillsDir.trim()) &&
      c.roots.every((r: unknown) => typeof r === "string" && path.isAbsolute(r))) {
      delete c.adapters;
      return env.ALTER_NODE_CLOUD === "1" ? { ...c, roots: [cloudRoot] } : c;
    }
  } catch { /* JSON parser errors can quote a fragment of the token. */ }
  throw new Error("config.json 格式无效");
}

export function saveConfig(dir: string, config: Config) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "config.json");
  atomicWrite(file, JSON.stringify(config, null, 2) + "\n", true);
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

export function readNodeStatus(dir: string): NodeConnectionStatus | undefined {
  try {
    const { state, pid, upgrade, failure } = JSON.parse(readFileSync(path.join(dir, "status.json"), "utf8"));
    if (typeof state === "string" && typeof pid === "number") {
      const result: NodeConnectionStatus = { state, pid, ...(upgrade === "node" || upgrade === "server" ? { upgrade } : {}) };
      if (failureCodes.includes(failure?.code) && typeof failure.message === "string") {
        const { code, message, detailCode, brain } = failure;
        result.failure = { code, message, ...(typeof detailCode === "number" || typeof detailCode === "string" ? { detailCode } : {}),
          ...(code === brainOfflineCode && brain && { brain: parseBrainClose(brainOfflineCloseCode, JSON.stringify(brain))?.brain }) };
      }
      return result;
    }
  } catch { /* The helper may not have written a status yet. */ }
}

export function directory(input: string) {
  const resolved = realpathSync.native(input);
  if (!statSync(resolved).isDirectory()) throw new Error("需要目录");
  return resolved;
}

export function directories(roots: string[]) {
  return [...new Set(roots.map(directory))];
}

function windowsPath(p: string) {
  return p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "").toLowerCase();
}

export function inside(root: string, cwd: string, platform = process.platform) {
  const api = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") { root = windowsPath(root); cwd = windowsPath(cwd); }
  const rel = api.relative(root, cwd);
  return !api.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + api.sep);
}

export function taskDirectory(roots: string[], requested = roots[0]) {
  if (!requested || !path.isAbsolute(requested)) throw new Error("任务需要已授权的绝对工作目录");
  const cwd = directory(requested);
  if (!roots.some(root => inside(root, cwd))) throw new Error("工作目录超出 roots");
  return cwd;
}

export function sessionLocation(roots: string[], cwd: unknown) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("会话需要有效的绝对工作目录");
  let resolved: string;
  try { resolved = directory(cwd); }
  catch { return { cwd, inRoots: false }; }
  return { cwd: resolved, inRoots: roots.some(root => inside(root, resolved)) };
}

export function sessionQueryDirectory(roots: string[]) {
  for (const root of roots) {
    try { return taskDirectory(roots, root); } catch { /* Skip unavailable roots. */ }
  }
  return homedir();
}

export function serverOrigin(server: string) {
  const url = URL.parse(server);
  if (!url || !["https:", "http:", "wss:", "ws:"].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") throw new Error("server 需要网关的 origin");
  url.protocol = ["wss:", "https:"].includes(url.protocol) ? "https:" : "http:";
  return url.origin;
}

export function loadRunConfig(dir: string, env = process.env): Config {
  const { ALTER_NODE_SERVER: server, ALTER_NODE_TOKEN: token } = env;
  const cloud = env.ALTER_NODE_CLOUD === "1";
  const file = path.join(dir, "config.json");
  const config = !existsSync(file) && server && token
    ? savePairing(dir, server, token, cloud ? "云端节点" : undefined, undefined, undefined, { cloud })
    : loadConfig(dir, env);
  if (!config.token) throw new Unpaired("请先运行 alter-node pair");
  return cloud ? { ...config, roots: [cloudRoot] } : config;
}

export function pair(dir: string, server: string, token: string, name?: string, roots?: string[], sessionToken?: string) {
  return savePairing(dir, server, token, name, roots, sessionToken);
}

function savePairing(dir: string, server: string, token: string, name?: string, roots?: string[], sessionToken?: string, bootstrap?: { cloud: boolean }) {
  const release = lock(dir, "config");
  try {
    const file = path.join(dir, "config.json");
    const old = existsSync(file) ? loadConfig(dir) : undefined;
    if (bootstrap && old) return old;
    if (!parseNodeToken(token) || /[^\x21-\x7e]/.test(token)) throw new Error("token 格式无效");
    const origin = serverOrigin(server);
    if (old?.token && (old.server !== origin || parseNodeToken(old.token)?.userId !== parseNodeToken(token)?.userId))
      throw new Error("此目录已与其他网关或用户配对");
    const config = { models: old?.models, paths: old?.paths, skillsDir: old?.skillsDir, browser: old?.browser, server: origin, token, nodeId: old?.nodeId ?? randomUUID(), name: name || old?.name || hostname(),
      roots: bootstrap?.cloud ? [cloudRoot] : roots ? directories(roots) : old?.roots ?? [] };
    saveConfig(dir, config);
    if (sessionToken !== undefined) {
      try { atomicWrite(path.join(dir, "session"), sessionToken, true); }
      catch (error) {
        if (old) saveConfig(dir, old);
        else rmSync(file);
        throw error;
      }
    }
    return config;
  } finally { release(); }
}

export function unpair(dir: string) {
  const release = lock(dir, "config");
  try {
    const file = path.join(dir, "config.json");
    if (existsSync(file)) saveConfig(dir, { ...loadConfig(dir), server: "", token: "" });
    rmSync(path.join(dir, "session"), { force: true });
    rmSync(path.join(dir, "status.json"), { force: true });
  } finally { release(); }
}
