import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import type { TaskEnd, TaskStart } from "@alter/node-protocol";
import { snapshotWorkspace } from "@alter/task-workspace";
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

test("recovers and batches a large artifact list after the daemon exits", async ({ onTestFinished }) => {
  const f = setup(onTestFinished);
  f.runner.box.append("lost", { type: "task.event", kind: "status", text: "started" });
  f.runner.box.saveWorkspace("lost", f.root, await snapshotWorkspace(f.root));
  const nested = path.join(f.root, "a".repeat(80));
  mkdirSync(nested);
  const files = Array.from({ length: 700 }, (_, i) => path.join(nested, "b".repeat(90) + String(i).padStart(3, "0")));
  for (const file of files) writeFileSync(file, "");
  const recovered = new Tasks(f.dir, [], () => {});
  await recovered.ready;
  const entries = recovered.box.journals.get("lost")!;
  const batches = entries.flatMap(entry => entry.type === "task.event" && entry.artifacts ? [entry.artifacts] : []);
  expect(batches.length).toBeGreaterThan(1);
  expect(batches.flat()).toEqual(files);
  expect(entries.at(-1)).toMatchObject({ type: "task.end", status: "failed", cwd: f.root });
  recovered.box.ack("lost", entries.length);
  expect(recovered.box.loadWorkspace("lost")).toBeUndefined();
});
