import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { context } from "@alter/core";
import { expect, it } from "vitest";
import { say, toolCall } from "../../../packages/core/test/fixtures/gateway.ts";
import { openAdapters } from "../src/adapters.ts";
import { cleanup, setup } from "./web-fixture.ts";

it("runs local CLI calls in the task workspace and reports only files changed in each run", async () => {
  const wakes: string[] = [];
  const web = await setup(({ messages, model }, res) => {
    const last = messages.at(-1)!;
    if (model === "offline/task") {
      if (last.role === "tool") return toolCall(res, "finish", { summary: "已写入", refs: [] });
      return toolCall(res, "cli-fixture_run", { args: last.content.includes("批量生成") ? ["many"] : [] });
    }
    const call = last.role === "user" && last.content.match(/\nCALL (\{.*\})$/);
    if (call) return toolCall(res, "dispatch_task", JSON.parse(call[1]!));
    if (last.content?.includes("系统消息 · 任务报告")) wakes.push(last.content);
    return say(res, "收到");
  }, false, undefined, () => Date.parse("2026-12-03T00:00:00Z"));
  const adapters = openAdapters(web.app, web.dir, { names: () => [], get: () => undefined, patch: () => {} });
  cleanup.push(() => adapters.close());
  await adapters.create({ id: "fixture", name: "Workspace fixture", kind: "cli", config: {
    command: process.execPath, args: ["-e", `
      const fs = require("node:fs");
      if (process.argv.includes("many")) {
        for (let i = 0; i < 53; i++) fs.writeFileSync("result-" + String(i).padStart(2, "0") + ".txt", "");
      } else fs.appendFileSync("产物.txt", "done ");
    `, "--"],
    cwd: web.dir, help: "Write a fixture file",
  } });
  await web.login();
  const root = await realpath(web.dir);
  const oldRoot = join(root, "first workspace"), newRoot = join(root, "second workspace");
  const setRoot = async (workspaceRoot: string) => {
    const res = await fetch(web.base + "/api/settings", { method: "PATCH",
      headers: { cookie: web.sessionCookie(), "content-type": "application/json" }, body: JSON.stringify({ workspaceRoot, approvalModel: "off" }) });
    expect(res.status).toBe(200);
  };
  async function dispatch(brief: string, options: { continue_from?: string; cwd?: string } = {}) {
    const before = (await web.state()).ledger.length;
    const args = options.continue_from ? options : { context: "fresh", permission: "restricted", ...options };
    expect((await web.post("/api/messages", { text: "CALL " + JSON.stringify({ brief, ...args }) })).status).toBe(202);
    await expect.poll(async () => (await web.state()).pending.map(p => p.tool)).toEqual(["cli-fixture_run"]);
    const [approval] = (await web.state()).pending;
    expect((await web.post("/api/permissions/" + approval!.id, { decision: "once" })).status).toBe(204);
    await expect.poll(async () => (await web.state()).ledger.length).toBe(before + 1);
    await web.app.main.waitForIdle(context);
    const { ledger, tasks } = await web.state();
    const result = ledger.at(-1)!;
    const task = tasks.find(t => t.taskId === result.taskId)!;
    return { task, result };
  }
  await setRoot(oldRoot);
  const first = await dispatch("整理 / 文件");
  const cwd = first.task.cwd!;
  expect(dirname(cwd)).toBe(oldRoot);
  expect(basename(cwd)).toMatch(/^2026-12-03-整理-文件-/);
  const artifact = join(cwd, "产物.txt");
  expect(first.result.refs).toEqual([{ kind: "file", ref: artifact }]);
  expect(wakes.some(wake => wake.includes(artifact))).toBe(true);
  await writeFile(join(cwd, "unchanged.txt"), "keep");
  await setRoot(newRoot);
  const resumed = await dispatch("续写", { continue_from: first.task.taskId });
  expect(resumed.task.cwd).toBe(cwd);
  expect(resumed.result.refs).toEqual([{ kind: "file", ref: artifact }]);
  expect(await readFile(artifact, "utf8")).toBe("done done ");
  expect(dirname((await dispatch("新任务")).task.cwd!)).toBe(newRoot);
  const explicit = join(root, "existing project");
  await mkdir(explicit);
  expect((await dispatch("已有项目", { cwd: explicit })).task.cwd).toBe(explicit);
  await expect(readFile(join(root, "产物.txt"), "utf8")).rejects.toThrow("ENOENT");
  const many = await dispatch("批量生成");
  const paths = Array.from({ length: 50 }, (_, i) => join(many.task.cwd!, `result-${String(i).padStart(2, "0")}.txt`));
  expect(many.result.refs).toEqual(paths.map(ref => ({ kind: "file", ref })));
  expect(many.result.summary.split("\n").slice(2)).toEqual([...paths.map(p => "- " + p), "另有 3 个文件。"]);
});
