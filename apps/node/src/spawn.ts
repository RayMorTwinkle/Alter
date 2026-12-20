/// <reference path="./cross-spawn.d.ts" />
import { constants, accessSync, closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { execFile, type ChildProcess, type ChildProcessWithoutNullStreams, type StdioOptions } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import crossSpawn from "cross-spawn";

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

export function resolveCommand(name: string, env = process.env, platform = process.platform) {
  for (const file of commandCandidates(name, env, platform)) {
    try {
      accessSync(file, platform === "win32" ? constants.F_OK : constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* next PATH entry */ }
  }
}

function isElectronNodeShim(file: string) {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return false;
      // Match the launcher written by the desktop app, including through symlinks.
      const prefix = Buffer.alloc(512);
      return /^#![^\n]*\n\s*ELECTRON_RUN_AS_NODE=1\s+exec\s/.test(prefix.toString("utf8", 0, readSync(fd, prefix)));
    } finally { closeSync(fd); }
  } catch { return false; }
}

export function systemNodeEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, nodeBin?: string): NodeJS.ProcessEnv {
  const { ELECTRON_RUN_AS_NODE: _, ...child } = env;
  const api = platform === "win32" ? path.win32 : path.posix;
  const pathKey = platform === "win32" && env.PATH === undefined && env.Path !== undefined ? "Path" : "PATH";
  const entries = (env[pathKey] ?? env.Path ?? "").split(api.delimiter).filter(entry => {
    if (platform === "win32") return api.isAbsolute(entry.replace(/^"(.*)"$/, "$1"));
    return api.isAbsolute(entry) && !isElectronNodeShim(api.join(entry, "node"));
  });
  child[pathKey] = nodeBin ? [nodeBin, ...entries.filter(entry => entry !== nodeBin)].join(api.delimiter) : entries.join(api.delimiter);
  return child;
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
    const pid = child.pid;
    try { process.kill(-pid, "SIGKILL"); }
    catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code !== "ESRCH" && code !== "EPERM") throw err;
      // The group signal can fail while the child is still alive.
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(pid, "SIGKILL"); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
    }
  }
}

export function parseHarnessVersion(output: string) {
  return stripVTControlCharacters(output).match(/\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)/i)?.[1];
}

export type ProbeExec = (file: string, args: string[], options: {
  env: NodeJS.ProcessEnv; signal: AbortSignal; cwd?: string; discardOutput?: boolean;
}) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const probeExec: ProbeExec = (file, args, { env, signal, cwd, discardOutput }) => {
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

export async function boundedProbe<T>(ms: number, parent: AbortSignal | undefined, probe: (signal: AbortSignal) => Promise<T>) {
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
