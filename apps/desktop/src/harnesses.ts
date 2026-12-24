import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { prependSearchPath } from "@alter/task-workspace/login-path";
import { inside, type Config } from "@alter/node/config";
import { probeHarnessVersion, resolveCommand } from "@alter/node/spawn";
import { executors } from "@alter/node/executors";

type HarnessId = string;
export type HarnessInfo = { id: HarnessId; name: string; installed: boolean; version: string | null; path: string | null;
  managed: boolean; installable: boolean };
export type HarnessProgress = { id: string; line: string };

const displayName = (id: HarnessId) => id === "pi" ? "内置 pi" : executors.get(id)?.name ?? id;

// The app installs only its built-in pi, pinned to the version the adapter is tested with.
// Other agents are used when the user already has them.
export const harnessPackages: Partial<Record<HarnessId, string>> = { pi: "@earendil-works/pi-coding-agent@1.8.0" };
export const toolsBin = (tools: string) => process.platform === "win32" ? tools : path.join(tools, "bin");

function nodeShim(program: string) {
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '${program.replaceAll("'", "'\\''")}' "$@"\n`;
}

export function writeNodeShim(tools: string, program: string) {
  const bin = toolsBin(tools);
  mkdirSync(bin, { recursive: true });
  const windows = process.platform === "win32";
  const file = path.join(bin, windows ? "node.cmd" : "node"), tmp = file + "." + randomUUID();
  try {
    if (windows) process.env.ALTER_DESKTOP_ELECTRON = program;
    writeFileSync(tmp, windows ? windowsNodeCommand() : nodeShim(program), { flag: "wx", mode: 0o700 });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

function windowsNodeCommand(pi = false) {
  // Use Unicode environment values rather than writing install paths into the CMD file.
  return ["@echo off", "setlocal DisableDelayedExpansion", 'set "ELECTRON_RUN_AS_NODE=1"',
    pi ? '"%ALTER_DESKTOP_ELECTRON%" "%ALTER_DESKTOP_PI%" %*' : '"%ALTER_DESKTOP_ELECTRON%" %*', ""].join("\r\n");
}

export function writeBundledWindowsPi(tools: string, resources: string) {
  const pkg = path.join(resources, "pi", "node_modules", "@earendil-works", "pi-coding-agent");
  const { bin } = JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8"));
  const entry = path.resolve(pkg, typeof bin === "string" ? bin : bin.pi);
  if (!inside(pkg, entry) || !existsSync(entry)) throw new Error("找不到内置 pi 的程序入口");
  const file = path.join(toolsBin(tools), "pi.cmd"), tmp = file + "." + randomUUID();
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    writeFileSync(tmp, windowsNodeCommand(true), { flag: "wx" });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
  process.env.ALTER_DESKTOP_PI = entry;
}

function harnessEnvironment(tools: string, nodeHome?: string) {
  const nodePath = nodeHome ? prependSearchPath(path.join(nodeHome, "tools", "bin")) : process.env.PATH;
  return { ...process.env, PATH: prependSearchPath(toolsBin(tools), nodePath) };
}

export async function listHarnesses(tools: string, paths?: Config["paths"], nodeHome?: string): Promise<HarnessInfo[]> {
  const env = harnessEnvironment(tools, nodeHome);
  return (await executors.detect(env, undefined, paths)).map(({ id, executable, version }) => ({
    id, name: displayName(id), installed: !!executable, version: version ?? null, path: executable ?? null,
    managed: !!executable && inside(tools, executable), installable: Object.hasOwn(harnessPackages, id),
  }));
}

type InstallOptions = { tools: string; program: string; npmCli: string; progress: (p: HarnessProgress) => void;
  refresh: () => Promise<void> };

function runNpm(id: HarnessId, pkg: string, { tools, program, npmCli, progress }: InstallOptions, env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(program, [npmCli, "install", "-g", "--prefix", tools, "--no-progress", "--no-color", pkg], {
      cwd: tools, env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let errorCode: string | undefined;
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input, crlfDelay: Infinity }).on("line", line => {
        errorCode = /^npm (?:error|ERR!) code (\S+)/.exec(line)?.[1] ?? errorCode;
        progress({ id, line });
      });
    }
    child.on("error", (error: NodeJS.ErrnoException) => reject(new Error(`无法启动内置 npm（${error.code ?? "进程错误"}）`)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`安装 ${displayName(id)} 失败（${errorCode ?? signal ?? `退出码 ${code}`}），请查看安装输出`));
    });
  });
}

// npm writes a shared prefix, so different installs queue and a repeat request for any queued ID is rejected.
const installing = new Set<HarnessId>();
let installQueue = Promise.resolve();

export async function installHarness(input: unknown, options: InstallOptions) {
  const plugin = typeof input === "string" ? executors.get(input) : undefined;
  if (!plugin) throw new Error("未知的代理类型");
  const { id, command } = plugin;
  const pkg = Object.hasOwn(harnessPackages, id) ? harnessPackages[id] : undefined;
  if (!pkg || !command) throw new Error(`${displayName(id)} 需要手动安装`);
  if (installing.has(id)) throw new Error(`${displayName(id)} 已在安装队列中`);

  installing.add(id);
  const install = installQueue.then(async () => {
    const { tools, program, npmCli, refresh } = options;
    if (!existsSync(npmCli)) throw new Error("找不到 App 内置的 npm，请重新安装 Alter");
    try { writeNodeShim(tools, program); }
    catch (error) { throw new Error(`无法写入 App 工具目录（${(error as NodeJS.ErrnoException).code ?? "文件错误"}）`); }

    const bin = toolsBin(tools);
    const env = { ...process.env, PATH: prependSearchPath(bin) };
    await runNpm(id, pkg, options, env);
    const file = resolveCommand(command, { PATH: bin });
    if (!file) throw new Error(`npm 已结束，但 App 工具目录中找不到 ${displayName(id)} 的可执行文件`);
    try { await probeHarnessVersion(file, env); }
    catch { throw new Error(`已安装 ${displayName(id)}，但无法读取版本，请检查安装输出`); }
    try { await refresh(); }
    catch (error) {
      console.error("安装后重启节点失败", error);
      throw new Error(`已安装 ${displayName(id)}，但无法重启本机节点，请重试启动节点`);
    }
  }).finally(() => { installing.delete(id); });
  installQueue = install.catch(() => {});
  return install;
}

export async function installPiOnStartup(nodeHome: string, config: Config | undefined, options: Omit<InstallOptions, "progress">) {
  if (!config || installing.has("pi")) return;
  try {
    const env = harnessEnvironment(options.tools, nodeHome);
    const file = config.paths?.pi ?? resolveCommand("pi", env);
    if (file && await probeHarnessVersion(file, env).catch(() => undefined)) return;
    await installHarness("pi", { ...options, progress: update => console.info(update.line) });
  } catch (error) { console.error("启动时安装内置 pi 失败", error); }
}
