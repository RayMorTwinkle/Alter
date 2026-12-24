import "../../../packages/task-workspace/test/fixtures/mock-home.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import type { TaskEnd, TaskStart } from "@alter/node-protocol";
import { defaultWorkspaceRoot, snapshotWorkspace } from "@alter/task-workspace";
import { directory, loadConfig } from "../src/config.ts";
import { Tasks } from "../src/tasks.ts";
import { until, workspace } from "./helpers.ts";

vi.mock("../src/config.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../src/config.ts")>(), loadConfig: vi.fn(),
}));

function setup(onTestFinished: (fn: () => Promise<void>) => void) {
  const f = workspace();
  const root = directory(f.root);
  const second = path.join(f.base, "second root");
  mkdirSync(second);
  vi.mocked(loadConfig).mockReturnValue({ nodeId: "node", name: "node", server: "", token: "", roots: [root, directory(second)] });
  const ends = new Map<string, TaskEnd>();
  const runner = new Tasks(f.dir, f.harnesses, message => {
    if (message.type === "task.end") ends.set(message.taskId, message);
  });
  onTestFinished(async () => {
    await runner.shutdown();
    rmSync(f.base, { recursive: true, force: true });
  });
  const start = (taskId: string, brief: string, rest: Partial<TaskStart> = {}) =>
    runner.start({ type: "task.start", taskId, harness: "codex", permission: "restricted", brief, ...rest });
  return { ...f, root, second, runner, start, end: (id: string) => until(() => ends.get(id)) };
}

test("allocates unique default workspaces and reports files changed in the actual cwd", async ({ onTestFinished }) => {
  const f = setup(onTestFinished);
  const parent = path.join(f.root, "AlterWorkspace");
  f.start("first", "整理 / 资料");
  f.start("second", "整理 / 资料");
  const [first, second] = await Promise.all([f.end("first"), f.end("second")]);
  for (const run of [first, second]) {
    expect(run.status).toBe("completed");
    expect(path.dirname(run.cwd!)).toBe(parent);
    expect(path.basename(run.cwd!)).toMatch(/^\d{4}-\d{2}-\d{2}-整理-资料-/);
    expect(run.report.artifacts).toEqual([path.join(run.cwd!, "trace.jsonl")]);
  }
  expect(first.cwd).not.toBe(second.cwd);
  expect(existsSync(path.join(f.second, "AlterWorkspace"))).toBe(false);
  writeFileSync(path.join(first.cwd!, "unchanged.txt"), "keep");
  f.start("continue", "resume", { cwd: first.cwd, resume: first.nativeSessionId });
  expect(await f.end("continue")).toMatchObject({ cwd: first.cwd, report: { artifacts: [path.join(first.cwd!, "trace.jsonl")] } });
});

test("validates an explicit cwd and rejects a default workspace that resolves outside the first allowed root", async ({ onTestFinished }) => {
  const f = setup(onTestFinished);
  symlinkSync(f.bin, path.join(f.root, "AlterWorkspace"), process.platform === "win32" ? "junction" : "dir");
  f.start("escape-root", "run");
  expect(await f.end("escape-root")).toMatchObject({ status: "failed", report: { summary: expect.stringContaining("roots") } });
  f.start("explicit", "run", { cwd: f.second });
  expect(await f.end("explicit")).toMatchObject({ status: "completed",
    cwd: directory(f.second), report: { artifacts: [path.join(directory(f.second), "trace.jsonl")] } });
  expect(existsSync(path.join(f.bin, "trace.jsonl"))).toBe(false);
});

test("saves a long report in the node's reports directory outside the task cwd", async ({ onTestFinished }) => {
  const f = setup(onTestFinished);
  const brief = "报告".repeat(2100);
  f.start("long", brief, { cwd: f.second });
  const { report } = await f.end("long");
  expect(report.summary).toBe("正文 " + brief);
  const file = report.fullReportPath!;
  expect(path.dirname(file)).toBe(path.join(defaultWorkspaceRoot, "reports"));
  expect(readFileSync(file, "utf8")).toBe(report.summary + `\n任务目录产物（新增或修改）\n- ${report.artifacts![0]}`);
  expect(readdirSync(f.second)).toEqual(["trace.jsonl"]);
});

test("recovers a bounded artifact list and saves a long failure report after the daemon exits", async ({ onTestFinished }) => {
  const f = setup(onTestFinished);
  const last = "最后的输出".repeat(900);
  f.runner.box.append("lost", { type: "task.event", kind: "text", text: last });
  f.runner.box.saveWorkspace("lost", f.root, await snapshotWorkspace(f.root));
  const nested = path.join(f.root, "a".repeat(80));
  mkdirSync(nested);
  const files = Array.from({ length: 55 }, (_, i) => path.join(nested, String(i).padStart(3, "0")));
  for (const file of files) writeFileSync(file, "");
  const recovered = new Tasks(f.dir, [], () => {});
  await recovered.ready;
  const entries = recovered.box.journals.get("lost")!;
  expect(entries).toHaveLength(2);
  const end = entries.find(entry => entry.type === "task.end")!;
  expect(entries.at(-1)).toBe(end);
  expect(end).toMatchObject({ type: "task.end", status: "failed", cwd: f.root,
    report: { artifacts: files.slice(0, 50), artifactOmitted: 5 } });
  expect(path.dirname(end.report.fullReportPath!)).toBe(path.join(defaultWorkspaceRoot, "reports"));
  expect(readFileSync(end.report.fullReportPath!, "utf8")).toContain(last);
  recovered.box.ack("lost", entries.length);
  expect(recovered.box.loadWorkspace("lost")).toBeUndefined();
});
