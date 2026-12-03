import { lstat, mkdir, mkdtemp, opendir, realpath, stat } from "node:fs/promises";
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
const maxSnapshotFiles = 20_000;
export const maxReportedArtifacts = 50;
const ignoredDirectories = new Set([
  ".git", "node_modules", ".pnpm-store", ".venv", "venv", "__pycache__",
  ".next", ".turbo", ".cache", "target", ".gradle",
]);

export async function snapshotWorkspace(cwd: string): Promise<WorkspaceSnapshot> {
  try {
    if (!(await lstat(cwd)).isDirectory() || await realpath(cwd) !== cwd) return null;
    const files: [string, string][] = [];
    const pending = [cwd];
    while (pending.length) {
      const dir = pending.pop()!;
      for await (const entry of await opendir(dir)) {
        if (!entry.isDirectory() && !entry.isFile()) continue;
        if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
        const path = join(dir, entry.name);
        const info = await lstat(path, { bigint: true }).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (info?.isDirectory() && !ignoredDirectories.has(entry.name)) pending.push(path);
        if (info?.isFile()) {
          if (files.length === maxSnapshotFiles) return null;
          // File contents stay on disk. ctime and inode also catch replacements and preserved mtimes.
          files.push([relative(cwd, path), `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`]);
        }
      }
    }
    return Object.fromEntries(files);
  } catch { return null; }
}

export type WorkspaceChanges = { artifacts?: string[]; artifactOmitted?: number; artifactScanFailed?: true };
export async function workspaceChanges(cwd: string, before: WorkspaceSnapshot): Promise<WorkspaceChanges> {
  const after = before && await snapshotWorkspace(cwd);
  if (!before || !after) return { artifactScanFailed: true };
  const changed = Object.keys(after).filter(file => before[file] !== after[file]).sort();
  if (!changed.length) return {};
  const artifacts = changed.slice(0, maxReportedArtifacts).map(file => join(cwd, file));
  const artifactOmitted = changed.length - artifacts.length;
  return { artifacts, ...(artifactOmitted && { artifactOmitted }) };
}
