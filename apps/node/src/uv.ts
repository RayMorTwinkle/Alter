import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync, accessSync, constants, existsSync, statSync, createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

// Asset digests from https://api.github.com/repos/astral-sh/uv/releases/tags/0.9.26
const version = "0.9.26";
const digests: Record<string, string> = {
  "uv-aarch64-apple-darwin.tar.gz": "fcf0a9ea6599c6ae28a4c854ac6da76f2c889354d7c36ce136ef071f7ab9721f",
  "uv-aarch64-pc-windows-msvc.zip": "79e1398ec98681b1b0494ed3485b0f4565e98a7db109a3f205d0fcdc6a1992f7",
  "uv-aarch64-unknown-linux-gnu.tar.gz": "f71040c59798f79c44c08a7a1c1af7de95a8d334ea924b47b67ad6b9632be270",
  "uv-x86_64-apple-darwin.tar.gz": "171eb8c518313e157c5b4cec7b4f743bc6bab1bd23e09b646679a02d096a047f",
  "uv-x86_64-pc-windows-msvc.zip": "eb02fd95d8e0eed462b4a67ecdd320d865b38c560bffcda9a0b87ec944bdf036",
  "uv-x86_64-unknown-linux-gnu.tar.gz": "30ccbf0a66dc8727a02b0e245c583ee970bdafecf3a443c1686e1b30ec4939e8",
};
const windows = process.platform === "win32";
const name = windows ? "uv.exe" : "uv";
const cache = (dir: string) => path.join(dir, "tools", "uv", version);
const mirrorFlag = (dir: string) => path.join(dir, "uv-mirror");
export const uvMirror = (dir: string) => existsSync(mirrorFlag(dir));
export function setUvMirror(dir: string, enabled: boolean) {
  if (enabled) writeFileSync(mirrorFlag(dir), "", { flag: "a" });
  else rmSync(mirrorFlag(dir), { force: true });
}

function commonDirs(env: NodeJS.ProcessEnv) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return [...(windows ? [path.join(local, "Programs", "uv"), path.join(local, "Microsoft", "WinGet", "Links"),
    path.join(home, "scoop", "shims")] : ["/opt/homebrew/bin", "/usr/local/bin"]),
    path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin")];
}

export function findUv(dir: string, env: NodeJS.ProcessEnv, common = commonDirs(env)) {
  const dirs = [...(env.PATH ?? env.Path ?? "").split(path.delimiter), ...common, cache(dir)];
  for (const file of [env.ALTER_UV_BUNDLED_PATH, env.ALTER_UV_PATH, ...dirs.filter(Boolean).map(d => path.join(d, name))]) {
    if (!file || !path.isAbsolute(file)) continue;
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* Missing or inaccessible candidate. */ }
  }
}

export async function downloadUvBinary(dir: string) {
  const cpu = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : "";
  const os = windows ? "pc-windows-msvc" : process.platform === "darwin" ? "apple-darwin" : process.platform === "linux" ? "unknown-linux-gnu" : "";
  const folder = `uv-${cpu}-${os}`, archive = folder + (windows ? ".zip" : ".tar.gz");
  const expected = digests[archive];
  if (!expected) throw new Error("此平台请手动安装 uv 并设置 ALTER_UV_PATH");
  const prefix = uvMirror(dir) ? "https://gh-proxy.com/" : "";
  const url = prefix + "https://github.com/astral-sh/uv/releases/download/" + version + "/" + archive;
  const dest = path.resolve(cache(dir));
  await mkdir(dest, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(path.join(dest, ".download-"));
  try {
    const signal = AbortSignal.timeout(300_000);
    const reply = await fetch(url, { signal });
    if (!reply.ok || !reply.body) throw new Error("下载 uv 失败（HTTP " + reply.status + "）");
    const file = path.join(stage, archive), hash = createHash("sha256");
    let size = 0;
    await pipeline(async function* () {
      for await (const chunk of reply.body!) {
        if ((size += chunk.length) > 64 * 1024 * 1024) throw new Error("uv 下载超出大小限制");
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(file, { mode: 0o600 }), { signal });
    if (hash.digest("hex") !== expected) throw new Error("uv SHA-256 校验失败");
    const tar = windows ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
    const entry = windows ? name : folder + "/" + name;
    await promisify(execFile)(tar, ["-xf", file, entry], { cwd: stage, windowsHide: true, signal });
    const target = path.join(dest, name);
    await chmod(path.join(stage, entry), 0o700);
    await rename(path.join(stage, entry), target);
    return target;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
