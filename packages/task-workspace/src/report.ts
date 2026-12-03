import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultWorkspaceRoot, maxReportedArtifacts, type WorkspaceChanges } from "./workspace.ts";

export const maxTaskReportLength = 4000;

// Some models double-escape newlines inside tool arguments. Only unescape text that has no real newline.
export const unescapeNewlines = (text: string) => text.includes("\n") || !text.includes("\\n") ? text : text.replaceAll("\\n", "\n");

export function formatTaskReport(summary: string, { artifacts, artifactOmitted, artifactScanFailed }: WorkspaceChanges) {
  const listed = artifacts?.slice(0, maxReportedArtifacts) ?? [];
  const omitted = (artifactOmitted ?? 0) + (artifacts?.length ?? 0) - listed.length;
  const lines = [summary];
  if (listed.length) lines.push("任务目录产物（新增或修改）", ...listed.map(path => "- " + (/\p{Cc}/u.test(path) ? JSON.stringify(path) : path)));
  if (omitted) lines.push(`另有 ${omitted} 个文件。`);
  if (artifactScanFailed) lines.push("未能完整盘点任务目录产物。");
  return { summary: lines.join("\n"), listed };
}

export async function saveTaskReport(summary: string) {
  async function save(path: string) {
    await writeFile(path, summary, { flag: "wx", mode: 0o600 });
    return path;
  }
  try {
    const directory = join(defaultWorkspaceRoot, "reports");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return await save(join(directory, `alter-report-${randomUUID()}.txt`));
  } catch { /* Use a private temp directory if the reports directory is unavailable. */ }
  try {
    const fallback = await mkdtemp(resolve(tmpdir(), "alter-task-report-"));
    return await save(join(fallback, "report.txt"));
  } catch { return undefined; }
}
