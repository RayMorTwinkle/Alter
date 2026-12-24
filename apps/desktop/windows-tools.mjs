import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sevenZip from "7zip-bin";
import { downloadUvBinary } from "@alter/node/uv";

// Keep the complete PortableGit distribution, including licenses and Unix utilities.
const source = "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe";
const digest = "61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391";
export async function prepareWindowsTools(dist, release = false) {
  if (process.arch !== "x64") throw new Error("Windows 运行环境需要 x64");
  mkdirSync(dist, { recursive: true });
  const uv = join(dist, "uv.exe");
  if (release || !existsSync(uv)) copyFileSync(await downloadUvBinary(dist), uv);
  execFileSync(uv, ["--version"], { windowsHide: true });
  const git = join(dist, "portable-git"), marker = join(git, ".version");
  if (!release && existsSync(marker) && readFileSync(marker, "utf8") === digest && existsSync(join(git, "usr/bin/bash.exe"))) return;
  const file = join(dist, "git.7z.exe");
  const hash = data => createHash("sha256").update(data).digest("hex");
  if (!existsSync(file) || hash(readFileSync(file)) !== digest) {
    const response = await fetch(source, { signal: AbortSignal.timeout(300000) });
    if (!response.ok) throw new Error("PortableGit 下载失败 HTTP " + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (hash(bytes) !== digest) throw new Error("PortableGit SHA-256 校验失败");
    writeFileSync(file, bytes);
  }
  const stage = mkdtempSync(join(dist, "portable-git-"));
  try {
    execFileSync(sevenZip.path7za, ["x", "-y", file, "-o" + stage], { windowsHide: true, stdio: "ignore" });
    writeFileSync(join(stage, ".version"), digest);
    rmSync(git, { recursive: true, force: true });
    renameSync(stage, git);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
