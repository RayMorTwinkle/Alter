/// <reference path="./cross-spawn.d.ts" />
import { constants, accessSync, statSync } from "node:fs";
import { access } from "node:fs/promises";
import { execFile, type ChildProcess, type ChildProcessWithoutNullStreams, type StdioOptions } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import type { Harness, HarnessId } from "@alter/node-protocol";
import crossSpawn from "cross-spawn";
import { harnessReadiness, isFile, type ProbeExec } from "./harness-readiness.ts";

export function* commandCandidates(name: string, env = process.env, platform = process.platform) {
  const win = platform === "win32", api = win ? path.win32 : path.posix;
  const extensions = win && !api.extname(name) ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")
    .filter(ext => /^\.(?:com|exe|bat|cmd)$/i.test(ext)) : [""];
  for (const entry of (env.PATH || env.Path || "").split(api.delimiter)) {
    const dir = win ? entry.replace(/^"(.*)"$/, "$1") : entry;
    if (!api.isAbsolute(dir)) continue;
    for (const ext of extensions) yield api.join(dir, name + ext);
  }
}

export function resolveCommand(name: string, env = process.env) {
  for (const file of commandCandidates(name, env)) {
    try {
      accessSync(file, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* next PATH entry */ }
  }
}

export function spawnTree(command: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv, stdio: StdioOptions): ChildProcess;
export function spawnTree(command: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams;
export function spawnTree(command: string, args: string[], cwd?: string, env = process.env, stdio: StdioOptions = "pipe"): ChildProcess {
  return crossSpawn(command, args, { cwd, env, stdio, windowsHide: true, detached: process.platform !== "win32" });
}

export async function killTree(child: ChildProcess, interrupt?: Promise<unknown>) {
  if (interrupt) {
    const ack = interrupt.catch(() => {});
    // POSIX groups survive a leader exit. Windows taskkill still needs the live parent.
    if (process.platform !== "win32") await Promise.race([ack, sleep(250, undefined, { ref: false })]);
  }
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      const taskkill = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      try { await promisify(execFile)(taskkill, ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }); }
      catch (err) { if (child.exitCode === null && child.signalCode === null) throw err; }
    }
  } else {
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
  }
}

export function parseHarnessVersion(output: string) {
  return stripVTControlCharacters(output).match(/\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)/i)?.[1];
}

const probeExec: ProbeExec = (file, args, { env, signal, cwd, discardOutput }) => {
  signal.throwIfAborted();
  const child = spawnTree(file, args, cwd, env, discardOutput ? "ignore" : ["ignore", "pipe", "pipe"]);
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "";
    const abort = () => { void killTree(child).catch(() => {}); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    const cleanup = () => signal.removeEventListener("abort", abort);
    child.stdout?.setEncoding("utf8").on("data", (s: string) => {
      if (stdout.length + s.length > 256 * 1024) {
        reject(new Error("探测输出过大"));
        void killTree(child).catch(() => {});
      } else stdout += s;
    });
    child.stderr?.setEncoding("utf8").on("data", s => { stderr = (stderr + s).slice(-2048); });
    child.on("error", err => { cleanup(); reject(err); });
    child.on("close", code => { cleanup(); resolve({ code, stdout, stderr }); });
  });
};

async function boundedProbe<T>(ms: number, parent: AbortSignal | undefined, probe: (signal: AbortSignal) => Promise<T>) {
  const deadline = AbortSignal.timeout(ms);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([probe(signal), aborted.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

export function probeHarnessVersion(file: string, env = process.env, signal?: AbortSignal, exec = probeExec) {
  return boundedProbe(5000, signal, async signal => {
    const { code, stdout, stderr } = await exec(file, ["--version"], { env, signal });
    const version = parseHarnessVersion(stdout) ?? parseHarnessVersion(stderr);
    if (code !== 0 || !version) throw new Error("无法读取版本");
    return version;
  });
}

export async function detectGh(env = process.env, signal?: AbortSignal) {
  const executable = resolveCommand("gh", env);
  if (!executable) return;
  try { return await probeHarnessVersion(executable, env, signal); }
  catch { return; }
}

export type Detected = Harness & { executable?: string };
export const harnessCommands = { "claude-code": "claude", codex: "codex", opencode: "opencode", dsh: "dsh", pi: "pi" } satisfies Record<HarnessId, string>;

// Windows installers record where they put the app; the DeepSeek Harness desktop installer lets
// users pick any folder, so the uninstall entry is the only reliable pointer.
async function windowsInstallDirs(displayName: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const reg = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
  const run = async (args: string[]) => {
    signal.throwIfAborted();
    try { return (await promisify(execFile)(reg, args, { env, signal, windowsHide: true })).stdout; }
    catch (error) {
      if ((error as { code?: string | number }).code === 1) return ""; // Registry key not present.
      throw error;
    }
  };
  const dirs: string[] = [];
  for (const hive of ["HKCU", "HKLM"]) {
    const found = await run(["query", hive + "\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "/s", "/f", displayName, "/d", "/e"]);
    for (const key of found.split(/\r?\n/).filter(line => /^HKEY_/.test(line))) {
      const values = await run(["query", key.trim()]);
      const value = (name: string) => values.match(new RegExp("^\\s*" + name + "\\s+REG_\\w+\\s+(.+)$", "m"))?.[1]?.trim();
      const location = value("InstallLocation")?.replace(/^"(.*)"$/, "$1");
      const icon = value("DisplayIcon")?.replace(/,\d+$/, "").replace(/^"(.*)"$/, "$1");
      const dir = location || (icon && path.win32.dirname(icon));
      if (dir) dirs.push(dir);
    }
  }
  return dirs;
}

// Desktop apps that bundle a CLI outside PATH. Most people install DeepSeek Harness as the desktop
// app, and the npm build of dsh is unreliable on Windows.
export async function desktopCandidates(id: HarnessId, env = process.env, platform = process.platform, signal = AbortSignal.timeout(5000)) {
  if (id !== "dsh") return [];
  if (platform === "win32") {
    const defaults = [env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs", "DeepSeek Harness"),
      env.ProgramFiles && path.win32.join(env.ProgramFiles, "DeepSeek Harness")].filter(Boolean) as string[];
    return [...await windowsInstallDirs("DeepSeek Harness", env, signal), ...defaults]
      .map(dir => path.win32.join(dir, "resources", "runtime", "cli", "bin", "dsh.cmd"));
  }
  if (platform === "darwin") {
    return ["/Applications", env.HOME && path.posix.join(env.HOME, "Applications")].filter(Boolean)
      .map(dir => path.posix.join(dir!, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"));
  }
  return [];
}

export async function detectHarnesses(env = process.env, signal?: AbortSignal,
  paths: Partial<Record<HarnessId, string>> = {}, options: {
    desktop?: typeof desktopCandidates; exec?: ProbeExec; platform?: NodeJS.Platform;
    piModels?: (signal: AbortSignal) => Promise<string[]>; piModel?: string;
  } = {}): Promise<Detected[]> {
  const { desktop = desktopCandidates, exec = probeExec, platform = process.platform, piModels, piModel } = options;
  const commands = Object.entries(harnessCommands) as [HarnessId, string][];
  return Promise.all(commands.map(async ([id, command]) => {
    const configured = paths[id];
    let stage = "路径";
    const detected: Detected = { id, available: false };
    try {
      const executable = await boundedProbe(5000, signal, async signal => {
        if (configured) return await isFile(configured) ? configured : undefined;
        for (const file of commandCandidates(command, env, platform)) {
          signal.throwIfAborted();
          if (!await isFile(file)) continue;
          try { await access(file, platform === "win32" ? constants.F_OK : constants.X_OK); }
          catch (error) {
            if (["EACCES", "EPERM", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
            throw error;
          }
          return file;
        }
        for (const file of await desktop(id, env, platform, signal)) {
          signal.throwIfAborted();
          if (await isFile(file)) return file;
        }
      });
      if (!executable) {
        const reason = configured ? "指定的路径不存在：" + configured : "未安装 " + command;
        return { ...detected, state: "missing", reason, detail: reason };
      }
      detected.executable = executable;
      stage = "版本";
      detected.version = await probeHarnessVersion(executable, env, signal, exec);
      detected.sessions = true;
      stage = "配置";
      const status = await boundedProbe(3000, signal, signal => harnessReadiness(id, executable, { env, platform, exec, signal, piModels, piModel }));
      return { ...detected, ...status, available: status.state === "ready",
        ...(status.reason && status.state !== "ready" && { detail: status.reason }) };
    } catch (error) {
      const timeout = error instanceof Error && error.name === "TimeoutError";
      const failure = timeout ? "探测超时" : "探测失败";
      const reason = id === "pi" && stage === "配置" ? "没有可用模型（网关模型列表" + failure + "）" : command + " " + stage + failure;
      return { ...detected, state: "needs_setup", reason, detail: reason };
    }
  }));
}
