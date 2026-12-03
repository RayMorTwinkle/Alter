import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
