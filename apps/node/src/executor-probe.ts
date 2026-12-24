import { constants } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Harness } from "@alter/node-protocol";
import type { DetectContext, ExecutorPlugin } from "./executor-plugin.ts";
import { boundedProbe, commandCandidates, probeHarnessVersion, resolveCommand, systemNodeEnv, type ProbeExec } from "./spawn.ts";

type Readiness = { state: "ready" | "needs_setup" } & Pick<Harness, "reason" | "models">;
export const ready = { state: "ready" } as const;
export const setup = (reason: string): Readiness => ({ state: "needs_setup", reason });

export async function isFile(file: string) {
  try { return (await stat(file)).isFile(); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

type ReadinessContext = Omit<DetectContext, "signal"> & { signal: AbortSignal; executable: string; home: string };
type DesktopPaths = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, signal: AbortSignal) => Promise<string[]>;

async function packageNodeMinimum(executable: string) {
  const file = await realpath(executable).catch(() => undefined);
  if (!file) return;
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    try {
      const manifest = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { engines?: { node?: unknown } } | null;
      const range = manifest?.engines?.node;
      return typeof range === "string" ? range.trim().match(/^>=\s*(\d+\.\d+\.\d+)$/)?.[1] : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
  }
}

function compareVersions(a: string, b: string) {
  const [aMajor = 0, aMinor = 0, aPatch = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0, bPatch = 0] = b.split(".").map(Number);
  return aMajor - bMajor || aMinor - bMinor || aPatch - bPatch;
}

const pathBudget = 5000;
async function nodeVersion(deadline: number, file: string, env: NodeJS.ProcessEnv, signal: AbortSignal, exec: ProbeExec) {
  try {
    const { code, stdout } = await boundedProbe(Math.max(1, Math.min(3000, deadline - Date.now())), signal, signal => exec(file, ["--version"], { env, signal }));
    if (code === 0) return stdout.trim().match(/^v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?$/)?.[1];
  } catch { signal.throwIfAborted(); }
}

async function cliSystemNode(deadline: number, executable: string, name: string, home: string, { env, platform, exec }: DetectContext,
  signal: AbortSignal): Promise<{ nodeBin?: string; nodeIssue?: string }> {
  const node = resolveCommand("node", env, platform);
  if (platform !== "darwin" && platform !== "linux") return node ? {} : { nodeIssue: "需要安装 Node.js" };
  const minimum = await packageNodeMinimum(executable);
  if (node && !minimum) return {};
  const current = node && await nodeVersion(deadline, node, env, signal, exec);
  const satisfies = (version: string) => !version.includes("-") && (!minimum || compareVersions(version, minimum) >= 0);
  if (current && satisfies(current)) return {};

  const fnm = path.join(home, ".local", "share", "fnm");
  const fnmVersions = path.join(fnm, "node-versions"), nvmVersions = path.join(home, ".nvm", "versions", "node");
  const [fnmDirs, nvmDirs] = await Promise.all([readdir(fnmVersions).catch(() => []), readdir(nvmVersions).catch(() => [])]);
  const bins = [path.join(fnm, "aliases", "default", "bin"),
    ...fnmDirs.map(dir => path.join(fnmVersions, dir, "installation", "bin")),
    ...nvmDirs.map(dir => path.join(nvmVersions, dir, "bin")), path.join(home, ".volta", "bin")];
  const candidates = await Promise.all(bins.map(async bin => {
    const file = resolveCommand("node", systemNodeEnv({ PATH: bin }, platform), platform);
    return { bin, version: file && await nodeVersion(deadline, file, env, signal, exec) };
  }));
  let best: { bin: string; version: string } | undefined;
  for (const { bin, version } of candidates) {
    if (version && satisfies(version) && (!best || compareVersions(version, best.version) > 0)) best = { bin, version };
  }
  if (best) return { nodeBin: best.bin };
  if (!minimum) return { nodeIssue: "需要安装 Node.js" };
  const status = current ? `当前 ${current}` : node ? "无法读取当前版本" : "未找到 Node.js";
  return { nodeIssue: `${name} 需要 Node.js ${minimum.replace(/\.0$/, "")} 以上（${status}）` };
}

export function cliProbe(command: string, readiness: (context: ReadinessContext) => Promise<Readiness>, options: {
  desktop?: DesktopPaths; setupError?: (failure: string) => string;
} = {}): ExecutorPlugin["detect"] {
  return async context => {
    const { id, env, platform, signal, configuredPath, desktop, exec, lookupEnv = env, systemNodeName } = context;
    const home = (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
    let stage = "路径";
    const detected: Awaited<ReturnType<ExecutorPlugin["detect"]>> = { available: false, state: "missing" };
    try {
      // Reserve time for collecting successful probes before the outer abort.
      const versionDeadline = Date.now() + pathBudget - 300;
      const found = await boundedProbe(pathBudget, signal, async signal => {
        let executable: string | undefined;
        if (configuredPath) {
          if (!await isFile(configuredPath)) return;
          executable = configuredPath;
        } else {
          for (const file of commandCandidates(command, lookupEnv, platform)) {
            signal.throwIfAborted();
            if (!await isFile(file)) continue;
            try { await access(file, platform === "win32" ? constants.F_OK : constants.X_OK); }
            catch (error) {
              if (["EACCES", "EPERM", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
              throw error;
            }
            executable = file;
            break;
          }
        }
        const runtime = executable && systemNodeName ? await cliSystemNode(versionDeadline, executable, systemNodeName, home, context, signal) : {};
        if (executable && !runtime.nodeIssue) return { executable, nodeBin: runtime.nodeBin };
        const candidates = desktop ? await desktop(id, env, platform, signal) : await options.desktop?.(env, platform, signal);
        const configured = configuredPath && await realpath(configuredPath);
        for (const file of candidates ?? []) {
          signal.throwIfAborted();
          if (!await isFile(file)) continue;
          if (configured && await realpath(file) !== configured) continue;
          return { executable: configuredPath ?? file };
        }
        if (executable) return { executable, nodeIssue: runtime.nodeIssue };
      });
      if (!found) {
        const reason = configuredPath ? "指定的路径不存在：" + configuredPath : "未安装 " + command;
        return { ...detected, state: "missing", reason, detail: reason };
      }
      const { executable, nodeBin, nodeIssue } = found;
      detected.executable = executable;
      if (nodeIssue) return { ...detected, state: "needs_setup", reason: nodeIssue, detail: nodeIssue };
      if (nodeBin) detected.nodeBin = nodeBin;
      const childEnv = nodeBin ? systemNodeEnv(env, platform, nodeBin) : env;
      stage = "版本";
      detected.version = await probeHarnessVersion(executable, childEnv, signal, exec);
      stage = "配置";
      const status = await boundedProbe(3000, signal, signal => readiness({ ...context, env: childEnv, executable, home, signal }));
      return { ...detected, ...status, available: status.state === "ready",
        ...(status.reason && status.state !== "ready" && { detail: status.reason }) };
    } catch (error) {
      const failure = error instanceof Error && error.name === "TimeoutError" ? "探测超时" : "探测失败";
      const reason = stage === "配置" && options.setupError ? options.setupError(failure) : command + " " + stage + failure;
      return { ...detected, state: "needs_setup", reason, detail: reason };
    }
  };
}
