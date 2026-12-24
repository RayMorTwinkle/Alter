import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { downloadUvBinary, findUv } from "./uv.ts";

export const pythonRoot = (dir: string) => path.join(dir, "python");
export const pythonVenv = (dir: string) => path.join(pythonRoot(dir), "venv");
export const pythonMirrorFile = (dir: string) => path.join(pythonRoot(dir), "mirror.txt");
export const pythonExecutable = (dir: string) => path.join(pythonVenv(dir), process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python3");

export type PythonStatus = { installed: boolean; installing: boolean; error: boolean; executable: string | null; detail: string };
type PythonOperation = { promise: Promise<PythonStatus>; phase: "下载 uv" | "安装 Python" };
const operations = new Map<string, PythonOperation>();
const failures = new Map<string, string>();

export function pythonMirror(dir: string) {
  try { return readFileSync(pythonMirrorFile(dir), "utf8").trim(); } catch { return ""; }
}

function probe(file: string) {
  try {
    execFileSync(file, ["-c", "print(1)"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return true;
  } catch { return false; }
}

export function pythonStatus(dir: string): PythonStatus {
  const operation = operations.get(dir);
  if (operation) return { installed: false, installing: true, error: false, executable: null, detail: `正在${operation.phase}，请稍候。` };
  const failure = failures.get(dir);
  if (failure) return { installed: false, installing: false, error: true, executable: null, detail: failure };
  const executable = pythonExecutable(dir);
  if (existsSync(executable) && probe(executable)) return { installed: true, installing: false, error: false, executable, detail: "Alter 管理的 Python 3.12 已安装" };
  return { installed: false, installing: false, error: false, executable: null, detail: "尚未安装。点击“安装 Python”后，Alter 会用 uv 下载到本机工具目录，不会调用系统 Python。" };
}

function guardDirectory(dir: string) {
  const guard = path.join(dir, "python-guard");
  mkdirSync(guard, { recursive: true, mode: 0o700 });
  const script = "#!/bin/sh\necho 'Alter 管理的 Python 尚未安装。请在设置 → 本机 → 运行环境中点击“安装 Python”，然后重试。' >&2\nexit 127\n";
  for (const name of process.platform === "win32" ? ["python.cmd", "python3.cmd"] : ["python", "python3"]) {
    const file = path.join(guard, name);
    if (!existsSync(file)) writeFileSync(file, process.platform === "win32" ? "@echo Alter 管理的 Python 尚未安装。请在设置中点击安装 Python。\r\n@exit /b 127\r\n" : script, { mode: 0o700 });
  }
  return guard;
}

function hasCommandLineTools() {
  try { execFileSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore", timeout: 3000 }); return true; }
  catch { return false; }
}

function filteredWindowsPath(env: NodeJS.ProcessEnv) {
  return (env.PATH ?? env.Path)?.split(path.delimiter).filter(entry => !/[/\\]WindowsApps(?:[/\\]|$)/i.test(entry)).join(path.delimiter);
}

export function shouldGuardSystemPython(platform: NodeJS.Platform, xcodeTools = false, windowsPython = false) {
  return platform === "darwin" ? !xcodeTools : platform === "win32" && !windowsPython;
}

function hasWindowsPython(env: NodeJS.ProcessEnv) {
  return (filteredWindowsPath(env) ?? "").split(path.delimiter).filter(entry => path.isAbsolute(entry)).some(entry => ["python.exe", "python3.exe"].some(name => existsSync(path.join(entry, name))));
}

export function pythonEnv(dir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const status = pythonStatus(dir);
  if (status.installed) {
    const bin = path.dirname(status.executable!);
    return { ...env, ALTER_PYTHON_PATH: bin, PATH: [bin, env.PATH ?? env.Path].filter(Boolean).join(path.delimiter) };
  }
  return systemPythonEnv(dir, env);
}

// A long-lived Brain must see installs and removals without inheriting the host PATH.
export function brainPythonPath(dir: string, env: NodeJS.ProcessEnv) {
  const fallback = systemPythonEnv(dir, env).ALTER_PYTHON_PATH;
  return [path.dirname(pythonExecutable(dir)), fallback].filter(Boolean).join(path.delimiter);
}

function systemPythonEnv(dir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform === "win32") {
    const real = hasWindowsPython(env), filtered = filteredWindowsPath(env);
    if (real) return { ...env, PATH: filtered };
    const guard = guardDirectory(dir);
    return { ...env, ALTER_PYTHON_PATH: guard, PATH: [guard, filtered].filter(Boolean).join(path.delimiter) };
  }
  if (!shouldGuardSystemPython(process.platform, process.platform === "darwin" && hasCommandLineTools())) return env;
  const guard = guardDirectory(dir);
  return { ...env, ALTER_PYTHON_PATH: guard, PATH: [guard, env.PATH].filter(Boolean).join(path.delimiter) };
}

function runUv(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => { child.kill(); reject(new Error("uv 安装超时（10 分钟）")); }, 10 * 60_000).unref();
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", chunk => { output = (output + chunk).slice(-2000); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(output.trim() || `uv 退出（${signal ?? code}）`)); });
  });
}

type InstallOptions = {
  common?: string[];
  download?: typeof downloadUvBinary;
  notify?: () => void;
};

export function installPython(dir: string, env: NodeJS.ProcessEnv = process.env, options: InstallOptions = {}) {
  const current = operations.get(dir);
  if (current) return current.promise;
  failures.delete(dir);
  const status = pythonStatus(dir);
  if (status.installed) return Promise.resolve(status);
  const local = findUv(dir, env, options.common);
  const root = pythonRoot(dir), venv = pythonVenv(dir);
  const mirror = env.ALTER_UV_PYTHON_MIRROR?.trim() || pythonMirror(dir);
  const promise = Promise.resolve().then(async () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const uv = local ?? await (options.download ?? downloadUvBinary)(dir);
    if (!local) {
      operation.phase = "安装 Python";
      options.notify?.();
    }
    await runUv(uv, ["venv", "--python", "3.12", venv, "--managed-python", "--no-config"], root, {
      ...env, UV_CACHE_DIR: path.join(root, "cache"), UV_PYTHON_INSTALL_DIR: path.join(root, "interpreters"),
      ...(mirror && { UV_PYTHON_INSTALL_MIRROR: mirror }),
    });
    const executable = pythonExecutable(dir);
    if (!existsSync(executable) || !probe(executable)) throw new Error("uv 已结束，但 Python 无法启动");
    return { installed: true, installing: false, error: false, executable, detail: "Alter 管理的 Python 3.12 已安装" };
  }).catch(error => {
    const detail = error instanceof Error ? error.message : String(error);
    const message = "Python 安装失败。" + detail.replace(/https?:\/\/\S+/gi, "[URL]").slice(0, 450) + "。请检查网络或切换镜像后重试。";
    failures.set(dir, message);
    throw new Error(message);
  }).finally(() => operations.delete(dir));
  const operation: PythonOperation = { promise, phase: local ? "安装 Python" : "下载 uv" };
  operations.set(dir, operation);
  return promise;
}

export function setPythonMirror(dir: string, value: string) {
  const mirror = value.trim();
  if (mirror && !/^https?:\/\/[^\s]+$/i.test(mirror)) throw new Error("Python 镜像必须是 http(s) URL");
  mkdirSync(pythonRoot(dir), { recursive: true, mode: 0o700 });
  if (mirror) writeFileSync(pythonMirrorFile(dir), mirror + "\n", { mode: 0o600 });
  else rmSync(pythonMirrorFile(dir), { force: true });
  return mirror;
}

export function removePython(dir: string) {
  if (operations.has(dir)) throw new Error("正在安装 Python，请稍后重试");
  failures.delete(dir);
  rmSync(pythonRoot(dir), { recursive: true, force: true });
  return pythonStatus(dir);
}
