import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { HttpError } from "../../server/src/static.ts";

async function releaseFile(dir: string, name: string) {
  const path = join(dir, name);
  // Open and stat the same file so a concurrent publish cannot change the advertised size.
  try {
    const before = process.platform === "win32" ? await lstat(path, { bigint: true }) : undefined;
    if (before && !before.isFile()) throw new HttpError(404, "Desktop release not found");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (before) {
      const same = await file.stat({ bigint: true }).then(after => before.dev === after.dev && before.ino === after.ino, () => false);
      if (!same) {
        await file.close();
        throw new HttpError(404, "Desktop release not found");
      }
    }
    return file;
  }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw new HttpError(404, "Desktop release not found");
    }
    throw error;
  }
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start <= end) return { start, end };
}

export async function serveDesktop(req: IncomingMessage, res: ServerResponse, path: string, dir: string) {
  const download = /^\/download\/(dmg|pkg|exe)$/.exec(path);
  const windows = path === "/latest-win-x64.json" || download?.[1] === "exe";
  if (path === "/latest.json" || windows || download) {
    if (req.method !== "GET" && !(download && req.method === "HEAD")) throw new HttpError(405, "Method not allowed");
    const file = await releaseFile(dir, windows ? "latest-win-x64.json" : "latest.json");
    try {
      if (!(await file.stat()).isFile()) throw new HttpError(404, "Desktop release not found");
      const manifest = await file.readFile();
      if (!download) return res.writeHead(200, { "Content-Type": "application/json" }).end(manifest);
      const url: unknown = JSON.parse(manifest.toString())?.files?.[windows ? "x64" : "arm64"]?.[download[1]!]?.url;
      if (typeof url !== "string" || !url.trim()) throw new HttpError(404, "Desktop download not found");
      const base = "http://localhost";
      const target = URL.parse(url, base);
      if (!target || !["http:", "https:"].includes(target.protocol)) throw new HttpError(404, "Desktop download not found");
      const location = URL.canParse(url) || target.origin !== base || target.pathname.startsWith("//")
        ? target.href : target.pathname + target.search + target.hash;
      return res.writeHead(302, { Location: location }).end();
    } finally { await file.close(); }
  }

  if (!path.startsWith("/files/")) throw new HttpError(404, "Unknown endpoint");
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed");
  const name = path.slice("/files/".length);
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") throw new HttpError(400, "Invalid desktop release filename");
  const file = await releaseFile(dir, name);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new HttpError(404, "Desktop release not found");
    const { size } = stat;
    const header = req.headers.range;
    const range = header !== undefined ? byteRange(header, size) : undefined;
    res.setHeader("Accept-Ranges", "bytes");
    if (header !== undefined && !range) {
      return res.writeHead(416, { "Content-Range": `bytes */${size}`, "Content-Length": 0 }).end();
    }
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", range ? range.end - range.start + 1 : size);
    if (range) res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    res.writeHead(range ? 206 : 200);
    if (req.method === "HEAD" || !size) return res.end();
    await pipeline(file.createReadStream(range), res);
  } finally { await file.close(); }
}
