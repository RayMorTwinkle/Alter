import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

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

async function excludeGitIgnored(cwd: string, files: string[]) {
  const paths = files.map(file => "./" + file.split(sep).join("/"));
  const input = paths.join("\0") + "\0";
  const options = { cwd, env: { ...process.env, LC_ALL: "C" }, maxBuffer: Math.max(1024 * 1024, Buffer.byteLength(input)) };
  let ignored: Set<string>;
  try {
    const check = exec("git", ["check-ignore", "-z", "--stdin"], options);
    // Git can exit before reading stdin, e.g. in a directory outside a repository.
    check.child.stdin?.on("error", () => {}).end(input);
    ignored = new Set((await check).stdout.split("\0"));
  } catch (error) {
    const { code, stderr } = error as { code?: string | number; stderr?: string };
    if (code === 1 || code === "ENOENT" || code === 128 &&
      (stderr?.includes("not a git repository") || stderr?.includes("must be run in a work tree"))) return files;
    // check-ignore rejects a whole batch if a path is inside a submodule.
    if (code !== 128 || !stderr?.includes("is in submodule")) throw error;
    const { stdout } = await exec("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], options);
    ignored = new Set(stdout.split("\0").map(file => "./" + file));
  }
  return files.filter((_, index) => !ignored.has(paths[index]!));
}

export async function workspaceChanges(cwd: string, before: WorkspaceSnapshot): Promise<WorkspaceChanges> {
  const after = before && await snapshotWorkspace(cwd);
  if (!before || !after) return { artifactScanFailed: true };
  let changed = Object.keys(after).filter(file => before[file] !== after[file]);
  if (!changed.length) return {};
  try { changed = await excludeGitIgnored(cwd, changed); }
  catch { return { artifactScanFailed: true }; }
  if (!changed.length) return {};
  const artifacts = changed.sort().slice(0, maxReportedArtifacts).map(file => join(cwd, file));
  const artifactOmitted = changed.length - artifacts.length;
  return { artifacts, ...(artifactOmitted && { artifactOmitted }) };
}
