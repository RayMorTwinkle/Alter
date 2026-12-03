import "./fixtures/mock-home.ts";
import { mkdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, it } from "vitest";
import { saveTaskReport } from "../src/report.ts";
import { defaultWorkspaceRoot } from "../src/workspace.ts";

const reports = join(defaultWorkspaceRoot, "reports");

it("creates the default reports directory on demand and writes a private report", async ({ onTestFinished }) => {
  onTestFinished(() => rm(reports, { recursive: true, force: true }));
  await expect(stat(reports)).rejects.toMatchObject({ code: "ENOENT" });
  const file = (await saveTaskReport("完整报告"))!;
  expect(dirname(file)).toBe(reports);
  expect(await readFile(file, "utf8")).toBe("完整报告");
  if (process.platform !== "win32") {
    expect((await stat(reports)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  }
});

it("writes to a private temporary directory when the reports directory is unavailable", async ({ onTestFinished }) => {
  await mkdir(defaultWorkspaceRoot, { recursive: true });
  await writeFile(reports, "blocks directory creation", { flag: "wx" });
  const file = (await saveTaskReport("备用报告"))!;
  const directory = dirname(file);
  expect(basename(directory)).toMatch(/^alter-task-report-/);
  onTestFinished(async () => { await rm(file); await rmdir(directory); });
  expect(await readFile(file, "utf8")).toBe("备用报告");
  if (process.platform !== "win32") {
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  }
});
