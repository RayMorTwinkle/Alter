import { lstat, mkdir, mkdtemp, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const defaultWorkspaceRoot = join(homedir(), "AlterWorkspace");
export function isWorkspaceRoot(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") &&
    (isAbsolute(value) || value === "~" || value.startsWith("~/"));
}

export function workspacePath(value: string) {
  if (!isWorkspaceRoot(value)) throw new Error("Workspace path must be absolute or start with ~/");
  return resolve(value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value);
}

export async function existingWorkspace(path: string) {
  const absolute = await realpath(workspacePath(path));
  if (!(await stat(absolute)).isDirectory()) throw new Error("Workspace path must be a directory");
  return absolute;
}

export async function createWorkspace(root: string, date: string, brief: string, checkRoot?: (path: string) => void) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const parent = await existingWorkspace(root);
  checkRoot?.(parent);
  const short = (brief.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join("-");
  const name = Array.from(short).slice(0, 24).join("").replace(/-$/, "") || "task";
  return mkdtemp(join(parent, `${date}-${name}-`));
}

export type WorkspaceSnapshot = Record<string, string> | null;

export async function snapshotWorkspace(cwd: string): Promise<WorkspaceSnapshot> {
  try {
    if (!(await lstat(cwd)).isDirectory() || await realpath(cwd) !== cwd) return null;
    const files: [string, string][] = [];
    const pending = [cwd];
    for (const dir of pending) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isFile()) continue;
        const path = join(dir, entry.name);
        const info = await lstat(path, { bigint: true }).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (info?.isDirectory()) pending.push(path);
        // File contents stay on disk. ctime and inode also catch replacements and preserved mtimes.
        else if (info?.isFile()) files.push([relative(cwd, path), `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`]);
      }
    }
    return Object.fromEntries(files);
  } catch { return null; }
}

export type WorkspaceChanges = { artifacts?: string[]; artifactScanFailed?: true };
export async function workspaceChanges(cwd: string, before: WorkspaceSnapshot): Promise<WorkspaceChanges> {
  const after = before && await snapshotWorkspace(cwd);
  if (!before || !after) return { artifactScanFailed: true };
  const artifacts = Object.keys(after).filter(file => before[file] !== after[file]).sort().map(file => join(cwd, file));
  return artifacts.length ? { artifacts } : {};
}
