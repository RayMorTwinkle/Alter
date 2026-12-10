import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import type { Harness } from "@alter/node-protocol";
import type { DetectContext, ExecutorPlugin } from "./executor-plugin.ts";
import { boundedProbe, commandCandidates, probeHarnessVersion } from "./spawn.ts";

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

export function cliProbe(command: string, readiness: (context: ReadinessContext) => Promise<Readiness>, options: {
  desktop?: DesktopPaths; setupError?: (failure: string) => string;
} = {}): ExecutorPlugin["detect"] {
  return async context => {
    const { id, env, platform, signal, configuredPath, desktop, exec } = context;
    let stage = "路径";
    const detected: Awaited<ReturnType<ExecutorPlugin["detect"]>> = { available: false };
    try {
      const executable = await boundedProbe(5000, signal, async signal => {
        if (configuredPath) return await isFile(configuredPath) ? configuredPath : undefined;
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
        const candidates = desktop ? await desktop(id, env, platform, signal) : await options.desktop?.(env, platform, signal);
        for (const file of candidates ?? []) {
          signal.throwIfAborted();
          if (await isFile(file)) return file;
        }
      });
      if (!executable) {
        const reason = configuredPath ? "指定的路径不存在：" + configuredPath : "未安装 " + command;
        return { ...detected, state: "missing", reason, detail: reason };
      }
      detected.executable = executable;
      stage = "版本";
      detected.version = await probeHarnessVersion(executable, env, signal, exec);
      stage = "配置";
      const home = (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
      const status = await boundedProbe(3000, signal, signal => readiness({ ...context, executable, home, signal }));
      return { ...detected, ...status, available: status.state === "ready",
        ...(status.reason && status.state !== "ready" && { detail: status.reason }) };
    } catch (error) {
      const failure = error instanceof Error && error.name === "TimeoutError" ? "探测超时" : "探测失败";
      const reason = stage === "配置" && options.setupError ? options.setupError(failure) : command + " " + stage + failure;
      return { ...detected, state: "needs_setup", reason, detail: reason };
    }
  };
}
