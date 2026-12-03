import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { createWorkspace, snapshotWorkspace, workspaceChanges } from "../src/workspace.ts";

it("detects nested additions and replacements while skipping deleted files and symlink targets", async ({ onTestFinished }) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "alter-workspace-")));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const cwd = await createWorkspace(join(temp, "work"), "2026-12-03", "整理 / 文件");
  const dir = join(cwd, "nested");
  await mkdir(dir);
  const keep = join(dir, "keep");
  const changed = join(dir, "changed");
  const deleted = join(dir, "deleted");
  const added = join(dir, "added");
  await Promise.all([writeFile(keep, "keep"), writeFile(changed, "one"), writeFile(deleted, "gone")]);
  const outside = join(temp, "outside");
  await mkdir(outside);
  await symlink(outside, join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
  const before = await snapshotWorkspace(cwd);
  await rm(changed);
  await Promise.all([writeFile(changed, "two"), writeFile(added, "new"), rm(deleted), writeFile(join(outside, "outside"), "outside")]);
  expect(await workspaceChanges(cwd, before)).toEqual({ artifacts: [added, changed] });
  await rm(cwd, { recursive: true });
  expect(await workspaceChanges(cwd, before)).toEqual({ artifactScanFailed: true });
});

it("skips dependency, build, and cache directories at any depth", async ({ onTestFinished }) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "alter-workspace-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const dirs = [".git", "node_modules", ".pnpm-store", ".venv", "venv", "__pycache__",
    ".next", ".turbo", ".cache", "target", ".gradle"];
  for (const parent of [cwd, join(cwd, "project")]) {
    for (const dir of dirs) {
      const ignored = join(parent, dir);
      await mkdir(ignored, { recursive: true });
      await writeFile(join(ignored, "ignored.txt"), "");
    }
  }
  const dotGitFile = join(cwd, "worktree", ".git");
  await mkdir(join(cwd, "worktree"));
  await writeFile(dotGitFile, "gitdir: elsewhere");
  expect(Object.keys(await snapshotWorkspace(cwd) ?? {})).toEqual([relative(cwd, dotGitFile)]);
});

it("filters Git-ignored changes from a subdirectory before applying the artifact limit", async ({ onTestFinished }) => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "alter-workspace-")));
  onTestFinished(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  const cwd = join(repo, "project");
  const ignored = join(cwd, "ignored");
  const tracked = join(ignored, "tracked.txt");
  await mkdir(ignored, { recursive: true });
  await writeFile(join(repo, ".gitignore"), "/project/ignored/\n");
  await writeFile(join(cwd, ".gitignore"), "*.sqlite\n!keep.sqlite\n");
  await writeFile(tracked, "before");
  git("add", "-f", "--", "project/ignored/tracked.txt");
  const before = await snapshotWorkspace(cwd);
  const output = join(cwd, "keep.sqlite");
  await Promise.all([writeFile(tracked, "updated"), writeFile(output, "kept"), writeFile(join(cwd, "runtime.sqlite"), "ignored"),
    ...Array.from({ length: 51 }, (_, i) => writeFile(join(ignored, `log ${i}.txt`), "ignored"))]);
  expect(await workspaceChanges(cwd, before)).toEqual({ artifacts: [tracked, output] });

  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},project/submodule`);
  const submodule = join(cwd, "submodule");
  const nestedOutput = join(submodule, "result.txt");
  await mkdir(submodule);
  await writeFile(nestedOutput, "kept");
  expect(await workspaceChanges(cwd, before)).toEqual({ artifacts: [tracked, output, nestedOutput] });
});

it("discards the whole snapshot when an additional file exceeds the 20,000-file limit", async ({ onTestFinished }) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "alter-workspace-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  for (let i = 0; i < 20_000; i++) writeFileSync(join(cwd, String(i)), "");
  const before = await snapshotWorkspace(cwd);
  expect(Object.keys(before ?? {})).toHaveLength(20_000);
  await writeFile(join(cwd, "extra"), "");
  expect(await snapshotWorkspace(cwd)).toBeNull();
  expect(await workspaceChanges(cwd, before)).toEqual({ artifactScanFailed: true });
}, 30_000);
