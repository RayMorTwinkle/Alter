import { execFile, spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { AlterPlugin } from "./capabilities.ts";
import { defineTool, reply, type ConversationId } from "./runtime.ts";
import { withStrictToolArguments } from "./tool-validation.ts";
import { configFailure, configPaths, configWriteFailure, type openSettings } from "./settings.ts";
import { Reviews } from "./broker.ts";
import { withCommandEnvironment, type CommandAction, type CommandDeclaration } from "./commands.ts";
import { lockedSkill, validSkillName, validSkillPath } from "./skills.ts";
import type { openSkills } from "./skill-store.ts";

const outputLimit = 16_384;
const defaultTimeout = 120;
const maxTimeout = 300;
const commandFrom = (args: unknown) => args && typeof args === "object" && "command" in args && typeof args.command === "string" ? args.command : "";
const configEditGuide = "读取可以用管道；修改请用单独一条带引号的 heredoc 或 cp config/.history/<id>.yaml config/user.yaml";

type ReadCommand = { paths: string[]; filesOnly?: boolean };
type Scope = { effect: "read"; commands: ReadCommand[]; usesCommand: boolean } |
  { effect: "write"; file: string; skill?: string; directory?: boolean; config?: { content: string } | { historyId: string } };

const safePath = (path: string) => path !== "" && !path.startsWith("/") && !path.startsWith("-") &&
  !path.includes("..") && !/[\\:\x00-\x1f\x7f]/.test(path);

function readCommand(command: string, pipedInput: boolean): ReadCommand | undefined {
  // Unquoted shell words are literal. Quoting allows spaces and glob patterns as data.
  const words = command.match(/'[^']*'|"[^"]*"|[^ \t]+/g) ?? [];
  if (!/^(?:[^ \t'"]+|'[^']*'|"[^"]*")(?:[ \t]+(?:[^ \t'"]+|'[^']*'|"[^"]*"))*[ \t]*$/.test(command) ||
      /[\x00-\x08\x0a-\x1f\x7f$`\\(){}]/.test(command)) return;
  const [cmd, ...args] = words.map(word => /^['"]/.test(word) ? word.slice(1, -1) : word);
  if (words.some(word => !/^['"]/.test(word) && /[?*\[\]~#!;&|<>]/.test(word))) return;
  if (cmd === "pwd" && !args.length) return { paths: [] };
  const paths: string[] = [];
  if (cmd === "find") {
    while (args[0] && safePath(args[0])) paths.push(args.shift()!);
    if (!paths.length) return;
    while (args.length) {
      const predicate = args.shift();
      if (predicate === "-print") continue;
      const value = args.shift();
      if (!value || !(predicate === "-name" || predicate === "-iname" ||
          predicate === "-type" && /^[bcdflps]$/.test(value) ||
          (predicate === "-maxdepth" || predicate === "-mindepth") && /^\d+$/.test(value))) return;
    }
    return { paths };
  }

  const shortFlags: Record<string, RegExp> = {
    cat: /^-[benstuv]+$/, ls: /^-[1aAdFhlortS]+$/, head: /^-(?:n\d+|c\d+|\d+)$/,
    tail: /^-(?:n\d+|c\d+|\d+)$/, grep: /^-(?:[EFGivnclwoqx]+|[ABC]\d+)$/,
    wc: /^-[clmw]+$/, diff: /^-[uqibwB]+$/, stat: /^-[L]$/,
  };
  if (!cmd || !Object.hasOwn(shortFlags, cmd)) return;
  while (args[0]?.startsWith("-")) {
    const flag = args.shift()!;
    if (flag === "--") break;
    if ((cmd === "head" || cmd === "tail") && (flag === "-n" || flag === "-c") || cmd === "grep" && /^-[ABC]$/.test(flag)) {
      if (!/^\d+$/.test(args.shift() ?? "")) return;
    } else if (!shortFlags[cmd]!.test(flag)) return;
  }
  if (cmd === "grep" && !args.shift()) return;
  if (!args.every(safePath) || (!args.length && cmd !== "ls" && !pipedInput) || (cmd === "diff" && args.length !== 2)) return;
  return { paths: args, filesOnly: cmd === "diff" };
}

function readChain(command: string, names: ReadonlyMap<string, CommandDeclaration>): Scope | undefined {
  if (/[\r\n]/.test(command)) return;
  const commands: ReadCommand[] = [];
  let start = 0, pipedInput = false, usesCommand = false;
  function part(line: string) {
    const text = line.trimStart();
    // Validate only literal shell words here. The executable and Broker handle the operation and its effect.
    const client = /^([a-z][a-z0-9-]*)(?:[ \t]+(?:[\w\p{L}\p{N}./:@%+=,-]+|'[^']*'|"[^"$`\\]*"))*[ \t]*$/u.exec(text);
    if (client && names.has(client[1]!)) {
      usesCommand = true;
      return { paths: [] };
    }
    return readCommand(text, pipedInput);
  }
  for (const match of command.matchAll(/'[^']*'|"[^"]*"|&&|\||;/g)) {
    const separator = match[0];
    if (separator.startsWith("'") || separator.startsWith('"')) continue;
    const segment = part(command.slice(start, match.index));
    if (!segment) return;
    commands.push(segment);
    start = match.index + separator.length;
    pipedInput = separator === "|";
  }
  const last = part(command.slice(start));
  if (!last) return;
  commands.push(last);
  return { effect: "read", commands, usesCommand };
}

function scopedCommand(command: string, names: ReadonlyMap<string, CommandDeclaration>): Scope | undefined {
  const printf = /^printf '%s(\\n)?' '([^'\x00]*)' > config\/user\.yaml$/.exec(command);
  if (printf) return { effect: "write", file: configPaths.userPath, config: { content: printf[2]! + (printf[1] ? "\n" : "") } };
  const copy = /^cp (?:-- )?config\/\.history\/([a-zA-Z0-9-]+)\.yaml config\/user\.yaml$/.exec(command);
  if (copy) return { effect: "write", file: configPaths.userPath, config: { historyId: copy[1]! } };
  const heredoc = /^cat > (config\/user\.yaml|skills\/[a-z0-9-]+\/[a-zA-Z0-9_./-]+) <<'([A-Za-z_][A-Za-z_0-9]*)'\n([\s\S]*)$/.exec(command);
  if (heredoc) {
    const file = heredoc[1]!, delimiter = heredoc[2]!;
    const lines = heredoc[3]!.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.pop() === delimiter && !lines.includes(delimiter)) {
      if (file === configPaths.userPath) return { effect: "write", file, config: { content: lines.length ? lines.join("\n") + "\n" : "" } };
      return skillWrite(file, false);
    }
    return;
  }
  const directory = /^(?:mkdir -p|rm -r) (skills\/[a-z0-9-]+)$/.exec(command);
  if (directory) return skillWrite(directory[1]!, true);
  const remove = /^rm (skills\/[a-z0-9-]+\/[a-zA-Z0-9_./-]+)$/.exec(command);
  if (remove) return skillWrite(remove[1]!, false);
  return readChain(command, names);
}

function skillWrite(file: string, directory: boolean): Scope | undefined {
  const [, name] = file.split("/");
  if (validSkillName(name) && validSkillPath(file) && !file.includes("..")) {
    return { effect: "write", file, skill: name, directory };
  }
}

function regularPath(dir: string, path: string, leaf: "file" | "directory" | "any", allowMissing: boolean) {
  const parts = path.split("/").filter(part => part && part !== ".");
  try {
    for (const [index, part] of parts.entries()) {
      dir = join(dir, part);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) return allowMissing;
      if (index < parts.length - 1) {
        if (!stat.isDirectory()) return false;
      } else return (leaf !== "file" && stat.isDirectory()) || (leaf !== "directory" && stat.isFile() && stat.nlink === 1);
    }
    return leaf !== "file";
  } catch { return false; }
}

function runShell(command: string, cwd: string, skillsDir: string, timeZone: string, timeoutSec: number, abort?: AbortSignal,
  bin?: string, commandEnv?: Record<string, string>) {
  abort?.throwIfAborted();
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean; signal: string | null }>((resolve, reject) => {
    // Login-shell syntax without loading host or instance profile scripts.
    const windows = process.platform === "win32";
    const shell = windows ? process.env.ALTER_BASH_PATH! : "/bin/bash";
    const paths = windows ? [dirname(shell)] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/opt/homebrew/bin"];
    const child = spawn(shell, ["--noprofile", "--norc", windows ? "-c" : "-lc", command], {
      cwd, env: { PATH: [bin, process.env.ALTER_PYTHON_PATH, ...paths].filter(Boolean).join(delimiter), HOME: cwd,
        ...(windows && { SystemRoot: process.env.SystemRoot, USERPROFILE: cwd }),
        LANG: process.env.LANG ?? "C.UTF-8", TZ: timeZone, ALTER_SKILLS_DIR: skillsDir, ...commandEnv },
      detached: !windows, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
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
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (windows) {
        execFile(join(process.env.SystemRoot!, "System32/taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"],
          { windowsHide: true }, error => { if (error && child.exitCode === null) child.kill(); });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
      }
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
      // Background children may have closed their output while keeping the shell environment.
      if (!windows && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* Process group already exited. */ }
      }
      if (abort?.aborted) reject(abort.reason);
      else resolve({ exitCode: timedOut ? null : exitCode, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), truncated, timedOut });
    });
  });
}

export function createBrainShell(dir: string, skillsDir: string, timeZone: string, settings: Pick<ReturnType<typeof openSettings>, "configProposal" | "applyShell" | "guardShell">, skills: Pick<ReturnType<typeof openSkills>, "shell" | "writable" | "readonly">, approvalOwner: () => ConversationId, commands: () => ReadonlyMap<string, CommandDeclaration>): AlterPlugin {
  const scopeOf = (args: unknown) => scopedCommand(commandFrom(args), commands());
  const effect = (args: unknown) => scopeOf(args)?.effect ?? "write";
  return {
    capability: { id: "brain", summary: "Brain 本机命令行（读实例文件，修改用户配置与技能）", runsOn: "server", actions: [{
      name: "bash", effect: "write", effectFor: effect, mainOnly: true,
      explicitApproval(args) {
        const scope = scopeOf(args);
        if (scope?.effect === "read" || scope?.effect === "write" && scope.skill) return;
        if (scope?.effect === "write" && scope.config) {
          const { approval, digest } = settings.configProposal(scope.config);
          return { preview: approval, digest };
        }
        return {};
      },
      reviewScope(args) {
        const scope = scopeOf(args);
        if (scope?.effect !== "write" || !scope.skill || skills.readonly(scope.skill) || !skills.writable) return;
        return { tool: "brain_bash", target: scope.file, purpose: "在实例的 skills/ 下以单一命令维护我的技能文件或目录。" };
      },
    }] },
    tools: [withStrictToolArguments(defineTool({
      name: "brain_bash", description: "主会话的额外能力，用于短期、临时调用命令或修改重要文件；长期或复杂工作用 dispatch_task 派任务。在实例目录运行 Bash，用 <命令> --help 查看能力命令；每次能力写入独立判断审批。pwd、cat、ls、head、tail、grep、find、wc、diff、stat 可读安全的相对路径，并可用 |、&&、; 串接。单个带引号的 heredoc 可修改 config/user.yaml 或 skills/<name>/<file>，也可用 cp config/.history/<id>.yaml config/user.yaml 撤回配置。配置改动逐次展示 diff，等待用户决定后返回 config.status。也可用 mkdir -p、rm、rm -r 维护技能。只读技能、技能 alter 与 skills/.history 受保护。任意脚本（包括 Python、Node.js）和其他普通命令需用户审批；用户选「10 分钟内同意」或「始终同意」后期间不再逐次审批。",
      parameters: obj({ command: str({ minLength: 1, maxLength: 32_768 }), timeoutSec: opt(num({ exclusiveMinimum: 0 })) }), replay: "unsafe",
      async execute({ command, timeoutSec }, api, ctx) {
        const scoped = scopeOf({ command });
        if (scoped?.effect === "read" && scoped.commands.some(part =>
          part.paths.some(path => !regularPath(dir, path, part.filesOnly ? "file" : "any", true)))) {
          return reply("只读路径不可用。", true);
        }
        if (scoped?.effect === "write") {
          if (scoped.skill === lockedSkill || skills.readonly(scoped.skill!)) return reply("这是只读技能，可以复制成新名字再改", true);
          if (scoped.skill && !skills.writable) return reply("我的技能目录不可用。", true);
          if (!regularPath(dir, scoped.file, scoped.directory ? "directory" : "file", true)) {
            return scoped.config ? reply(JSON.stringify(configFailure("conflict", "设置文件的写入路径不可用", "确认目标是普通文件后重新提交")), true)
              : reply("写入路径不可用。", true);
          }
        }
        const shell = (bin?: string, env?: Record<string, string>) =>
          runShell(command, dir, skillsDir, timeZone, Math.min(timeoutSec ?? defaultTimeout, maxTimeout), ctx.abortSignal, bin, env);
        const usesCommands = !scoped || scoped.effect === "read" && scoped.usesCommand;
        const commandActions: CommandAction[] = [];
        const run = () => usesCommands ? withCommandEnvironment(commands().keys(), name => commands().get(name), api, ctx, commandActions, shell) : shell();
        const execute = async () => {
          if (scoped?.effect === "write" && scoped.config) {
            const reviews = await api.snapshot(Reviews, approvalOwner(), ctx);
            ctx.abortSignal?.throwIfAborted();
            try {
              const approval = reviews?.byId["permission-" + api.taskId];
              const receipt = settings.applyShell(scoped.config, approval?.user === "once" ? approval.approvalDigest : undefined);
              return { exitCode: 0, stderr: "", truncated: false, timedOut: false, signal: null,
                config: { ...receipt, path: configPaths.userPath, approvedBy: "user" },
                stdout: receipt.status === "applied" ? "已由用户批准并写入 config/user.yaml，已热加载。"
                  : "用户已批准。config/user.yaml 内容相同，无需写入。" };
            } catch (error) {
              return configWriteFailure(error);
            }
          }
          if (!usesCommands) return run();
          const { result, changed } = await settings.guardShell(run);
          if (!changed) return result;
          const failure = configFailure("reverted", "命令修改了 config/user.yaml，文件已还原", configEditGuide);
          return { ...result, ...failure, stdout: [result.stdout, failure.stdout].filter(Boolean).join("\n") };
        };
        const { result, changedSkills, skillErrors } = scoped?.effect === "read" || scoped?.effect === "write" && !scoped.skill
          ? { result: await execute(), changedSkills: [], skillErrors: {} } : await skills.shell(execute, scoped?.skill);
        const skillErrorsFound = Object.keys(skillErrors).length > 0;
        let stdout = result.stdout;
        if (changedSkills.length) {
          const summary = (skillErrorsFound ? "技能文件已变更，校验未通过：" : "已更新技能：") + changedSkills.join("、") + "。";
          stdout = stdout ? stdout.trimEnd() + "\n" + summary : summary;
        }
        if (!stdout.trim() && result.exitCode === 0) stdout = "命令已完成。";
        return { ...reply(JSON.stringify({ ...result, stdout, changedSkills, skillErrors }),
          result.exitCode !== 0 || skillErrorsFound), details: { untrusted: true, ...(commandActions.length && { commandActions }) } };
      },
    }), args => {
      const command = args.command;
      if (command?.includes("\0")) return "Command contains a NUL byte";
      if (command) {
        const scope = scopeOf(args);
        if (scope?.effect === "read") return;
        const names = (scope ? scope.file : command).replace(/['"\\]/g, "");
        if (!scope && /\bconfig\/+(?:\.\/+)*(?:user\.yaml|\.history)(?=[/\s;&|<>]|$)/i.test(names)) {
          return JSON.stringify(configFailure("invalid", "配置命令格式不受支持，文件未改动", configEditGuide));
        }
        if (/\bskills\/+(?:\.\/+)*(?:\.history|alter|\.readonly\.json)(?=[/\s;&|<>]|$)|\.skill-history-staging/i.test(names)) {
          return "The skill path is protected";
        }
      }
    })],
  };
}
