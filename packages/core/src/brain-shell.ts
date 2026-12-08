import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { AlterPlugin } from "./capabilities.ts";
import { defineTool, reply } from "./runtime.ts";
import { withStrictToolArguments } from "./tool-validation.ts";
import { configPaths } from "./settings.ts";

const outputLimit = 16_384;
const defaultTimeout = 60;
const maxTimeout = 300;
const commandFrom = (args: unknown) => args && typeof args === "object" && "command" in args && typeof args.command === "string" ? args.command : "";

function scopedCommand(command: string): { effect: "read" | "write"; file?: string } | undefined {
  if (/^(?:pwd|ls(?: -(?:l|a|al|la))?)$/.test(command)) return { effect: "read" };
  const read = /^cat (config\/(?:system|user)\.yaml)$/.exec(command);
  if (read) return { effect: "read", file: read[1]! };
  if (/^printf '%s(?:\\n)?' '[^'\x00]*' > config\/user\.yaml$/.test(command)) return { effect: "write", file: configPaths.userPath };
  const heredoc = /^cat > config\/user\.yaml <<'([A-Za-z_][A-Za-z_0-9]*)'\n([\s\S]*)$/.exec(command);
  if (heredoc) {
    const lines = heredoc[2]!.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.pop() === heredoc[1] && !lines.includes(heredoc[1]!)) return { effect: "write", file: configPaths.userPath };
  }
}

function regularConfigPath(dir: string, file: string, write: boolean) {
  try {
    const folder = lstatSync(join(dir, "config"));
    const target = lstatSync(join(dir, file), { throwIfNoEntry: false });
    return folder.isDirectory() && (target ? target.isFile() && target.nlink === 1 : write);
  } catch { return false; }
}

function runShell(command: string, cwd: string, skillsDir: string, timeZone: string, timeoutSec: number, abort?: AbortSignal) {
  abort?.throwIfAborted();
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean; signal: string | null }>((resolve, reject) => {
    // Login-shell syntax without loading host or instance profile scripts.
    const child = spawn("/bin/bash", ["--noprofile", "--norc", "-lc", command], {
      cwd, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin", HOME: cwd,
        LANG: process.env.LANG ?? "C.UTF-8", TZ: timeZone, ALTER_SKILLS_DIR: skillsDir },
      detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let kept = 0, truncated = false, timedOut = false;
    function collect(chunks: Buffer[], chunk: Buffer) {
      const take = Math.min(chunk.length, outputLimit - kept);
      if (take) chunks.push(Buffer.from(chunk.subarray(0, take)));
      kept += take;
      if (take < chunk.length) truncated = true;
    }
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    function stop() {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutSec * 1000).unref();
    abort?.addEventListener("abort", stop, { once: true });
    if (abort?.aborted) stop();
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      clearTimeout(timer);
      abort?.removeEventListener("abort", stop);
      if (abort?.aborted) reject(abort.reason);
      else resolve({ exitCode, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), truncated, timedOut });
    });
  });
}

export function createBrainShell(dir: string, skillsDir: string, timeZone: string, settings: {
  fileStamp(): string | null; validateUserFile(): string | null;
}): AlterPlugin {
  const effect = (args: unknown) => scopedCommand(commandFrom(args))?.effect ?? "write";
  return {
    capability: { id: "brain", summary: "Brain 本机命令行（从实例目录读取配置或修改 config/user.yaml）", runsOn: "server", actions: [{
      name: "bash", effect: "write", effectFor: effect,
      reviewScope: args => scopedCommand(commandFrom(args))?.effect === "write"
        ? { tool: "brain_bash", target: configPaths.userPath, purpose: "允许在实例目录以单个字面量重定向写入用户配置。仅此文件可写入。" } : undefined,
    }] },
    tools: [withStrictToolArguments(defineTool({
      name: "brain_bash", description: "在 Brain 实例目录运行 Bash。只读可用 pwd、ls、cat config/user.yaml、cat config/system.yaml。修改用户配置用单个带引号的 heredoc（cat > config/user.yaml <<'EOF'）。其他命令走用户审批。",
      parameters: obj({ command: str({ minLength: 1, maxLength: 32_768 }), timeoutSec: opt(num({ exclusiveMinimum: 0 })) }), replay: "unsafe",
      async execute({ command, timeoutSec }, _api, ctx) {
        const scoped = scopedCommand(command);
        if (scoped?.file && !regularConfigPath(dir, scoped.file, scoped.effect === "write")) return reply("配置文件路径不可用。", true);
        const before = settings.fileStamp();
        const result = await runShell(command, dir, skillsDir, timeZone, Math.min(timeoutSec ?? defaultTimeout, maxTimeout), ctx.abortSignal);
        const configError = before !== settings.fileStamp() ? settings.validateUserFile() : null;
        return { ...reply(JSON.stringify({ ...result, ...(configError && { configError }) }), result.exitCode !== 0 || !!configError),
          details: { untrusted: true } };
      },
    }), args => args.command?.includes("\0") ? "Command contains a NUL byte" : undefined)],
  };
}
