import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { validSkillPath } from "./skills.ts";

export const mainSkillFile = "SKILL.md";
export const skillFileLimit = 256 * 1024;

export class SkillError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export async function fileStat(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function requireDirectory(path: string, create = false) {
  if (create) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  }
  const stat = await fileStat(path);
  if (stat && !stat.isDirectory()) throw new SkillError(400, "Expected a real skills directory");
  return !!stat;
}

export async function skillPath(root: string, path: string, createParents = false) {
  if (!validSkillPath(path)) throw new SkillError(400, "Invalid skill file path");
  const parts = path.split("/");
  const file = parts.pop()!;
  if (!await requireDirectory(root)) return;
  for (const part of parts) {
    const next = join(root, part);
    if (!await requireDirectory(next, createParents)) return;
    if (createParents && !(await readdir(root)).includes(part)) throw new SkillError(400, "Skill directory path does not match its name");
    root = next;
  }
  return join(root, file);
}

export const binarySkillText = (text: string) => /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text);

export async function readSkillText(path: string, limit?: number) {
  const stat = await fileStat(path);
  if (!stat?.isFile() || stat.nlink !== 1n) throw new SkillError(404, "Skill file not found");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n) throw new SkillError(404, "Skill file not found");
    let bytes: Buffer;
    if (limit !== undefined) {
      if (opened.size > BigInt(limit)) throw new SkillError(415, "Skill file exceeds 256 KB");
      bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > limit) throw new SkillError(415, "Skill file exceeds 256 KB");
      bytes = bytes.subarray(0, length);
    } else bytes = await handle.readFile();
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (binarySkillText(text)) throw new Error("Binary content");
      return text;
    } catch { throw new SkillError(415, "Skill file must be UTF-8 text"); }
  } finally { await handle.close(); }
}

export async function writeSkillText(path: string, content: string) {
  const temp = join(dirname(path), "." + randomUUID());
  try {
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

export async function scanSkill(folder: string) {
  const files: string[] = [], directories: string[] = [], stamps: string[] = [];
  let updatedAt = 0;
  async function visit(path: string) {
    const filename = join(folder, path);
    const stat = await fileStat(filename);
    if (!stat) return;
    updatedAt = Math.max(updatedAt, Number(stat.mtimeMs));
    stamps.push(JSON.stringify([path, String(stat.ino), String(stat.mode), String(stat.nlink), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]));
    if (stat.isDirectory()) {
      if (path) directories.push(path);
      const entries = await readdir(filename).catch(error => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
        throw error;
      });
      for (const entry of entries.sort()) {
        const child = path ? path + "/" + entry : entry;
        if (validSkillPath(child)) await visit(child);
      }
    } else if (stat.isFile() && stat.nlink === 1n && path) files.push(path);
  }
  await visit("");
  return { files, directories, stamp: stamps.join("\n"), updatedAt };
}

export type SkillTree = Awaited<ReturnType<typeof scanSkill>>;

export async function copySkillTree(from: string, to: string, tree: SkillTree, include = (_path: string) => true) {
  await mkdir(to, { mode: 0o700 });
  for (const directory of tree.directories) if (include(directory)) await mkdir(join(to, directory), { mode: 0o700 });
  for (const file of tree.files) if (include(file)) {
    const source = await skillPath(from, file);
    const stat = source && await fileStat(source);
    if (!stat || !stat.isFile() || stat.nlink !== 1n) throw new SkillError(409, "Skill changed while copying; retry");
    await copyFile(source!, join(to, file), constants.COPYFILE_FICLONE);
  }
}

// A bind mount pins the export root. Publish complete generations inside it.
export function nodeSkillExport(root: string) {
  const versions = join(root, ".versions");
  let published: { key: string; id: string } | undefined;
  return async (key: string, copy: (version: string) => Promise<unknown>) => {
    const current = join(root, "current");
    if (published?.key === key && await readlink(current).then(link => resolve(root, link), () => "") === resolve(versions, published.id) &&
        (await fileStat(join(versions, published.id)))?.isDirectory()) return;
    await requireDirectory(root, true);
    await requireDirectory(versions, true);
    const id = randomUUID();
    const version = join(versions, id);
    const next = join(root, "." + id);
    await mkdir(version, { mode: 0o700 });
    try {
      await copy(version);
      if (process.platform === "win32") {
        // Windows cannot rename over a directory junction. Keep the prior target for rollback.
        await symlink(resolve(version), next, "junction");
        const previous = await readlink(current).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (previous) await rm(current);
        try { await rename(next, current); }
        catch (error) {
          if (previous) await symlink(resolve(root, previous), current, "junction");
          throw error;
        }
      } else {
        await symlink(".versions/" + id, next, "dir");
        await rename(next, current);
      }
    } catch (error) {
      await rm(next, { force: true });
      await rm(version, { recursive: true, force: true });
      throw error;
    }
    published = { key, id };
    for (const entry of await readdir(versions)) {
      if (entry !== id) await rm(join(versions, entry), { recursive: true, force: true });
    }
  };
}
