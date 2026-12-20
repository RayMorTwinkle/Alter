import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { browserFileMaxBytes } from "@alter/node-protocol";
import { inside } from "./config.ts";

const outputFolder = "browser-output";
const uploadPrefix = ".upload-";
const staleUploadAgeMs = 60 * 60_000;
const unavailable = "文件不存在或不在此电脑的浏览器输出目录。";

export const browserWorkspace = (dir: string) => path.resolve(dir, "workspace");

export async function browserOutputDirectory(dir: string, create = false) {
  const workspace = browserWorkspace(dir);
  const output = path.join(workspace, outputFolder);
  const canonical = path.join(await realpath(dir), "workspace");
  for (const [folder, expected] of [[workspace, canonical], [output, path.join(canonical, outputFolder)]] as const) {
    if (create) await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (await realpath(folder) !== expected) throw new Error("浏览器输出目录不能是符号链接。");
  }
  return output;
}

async function openRegular(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("请选择普通文件。");
    return { handle, size: stat.size };
  } catch (error) { await handle.close(); throw error; }
}

export async function readBrowserOutput(dir: string, file: string, signal: AbortSignal) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error(unavailable);
  const output = await browserOutputDirectory(dir).catch(() => { throw new Error(unavailable); });
  const canonical = await realpath(output);
  const resolved = await realpath(file).catch(() => { throw new Error(unavailable); });
  if (!inside(canonical, resolved)) throw new Error(unavailable);
  const { handle, size } = await openRegular(resolved);
  try {
    if (size > browserFileMaxBytes) throw new Error("浏览器文件超过 25 MB。");
    const content = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < content.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error("文件在读取时发生变化，请重试。");
    return content.subarray(0, size).toString("base64");
  } finally { await handle.close(); }
}

export async function cleanStaleBrowserUploads(output: string) {
  const cutoff = Date.now() - staleUploadAgeMs;
  const entries = await readdir(output, { withFileTypes: true }).catch(() => []);
  await Promise.allSettled(entries.filter(entry => entry.isDirectory() && /^\.upload-[a-z\d]{6}$/i.test(entry.name)).map(async entry => {
    const folder = path.join(output, entry.name);
    const stat = await lstat(folder);
    if (stat.isDirectory() && stat.mtimeMs < cutoff) await rm(folder, { recursive: true, force: true });
  }));
}

export async function prepareBrowserUploads(dir: string, roots: string[], paths: string[], signal: AbortSignal) {
  const output = await browserOutputDirectory(dir);
  const canonical = await realpath(output);
  const allowed = [...new Set([...roots, browserWorkspace(dir), output])];
  const permitted = await Promise.all(allowed.map(root => realpath(root).catch(() => undefined)));
  let staging: string | undefined;
  const files = [];
  try {
    for (const file of paths) {
      signal.throwIfAborted();
      const absolute = path.resolve(output, file);
      const resolved = await realpath(absolute).catch(() => undefined);
      if (!resolved || !permitted.some(root => root && inside(root, resolved)))
        throw new Error(`无法读取浏览器上传文件 ${absolute}。允许的目录：${allowed.join("、")}。`);
      const { handle } = await openRegular(resolved);
      try {
        if (inside(canonical, resolved)) files.push(resolved);
        else {
          // Playwright only allows its working directory and output directory.
          staging ??= await mkdtemp(path.join(output, uploadPrefix));
          const folder = path.join(staging, String(files.length));
          await mkdir(folder, { mode: 0o700 });
          const copy = path.join(folder, path.basename(absolute));
          await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(copy, { flags: "wx", mode: 0o600 }), { signal });
          files.push(copy);
        }
      } finally { await handle.close(); }
    }
    return { files, staging };
  } catch (error) {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
