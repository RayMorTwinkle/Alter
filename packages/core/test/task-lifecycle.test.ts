import { expect, it } from "vitest";
import type { TaskRecord } from "../src/state.ts";
import { headlineFromSummary, settleTask } from "../src/task-lifecycle.ts";

it("uses the first actual result sentence for a fallback headline", () => {
  expect(headlineFromSummary("\n# 巡检结果\n一段标题\n===\n**新目标候选**：无\n「可以做的事」\n- 无\n" +
    "**其他发现**\n> - 已整理 [会议资料](https://example.test) 和 `task_note.md`。第二句")).toBe("已整理 会议资料 和 task_note.md");
  expect(headlineFromSummary("~~~log\n忽略这个代码块\n~~~\n结果：" + "😀".repeat(41))).toBe("😀".repeat(40));
  expect(headlineFromSummary("# 空报告\n**其他发现**\n- 暂无")).toBeUndefined();
  expect(headlineFromSummary("14:00 巡检（面试前 2 小时）\n① 【重要·事实纠错】爱学习不是高途旗下（把握：高）。详情")).toBe("爱学习不是高途旗下");
});

it.each(["queued", "running"] as const)("preserves the first terminal outcome when a %s worker resumes", status => {
  const task: TaskRecord = { status, brief: "work", permission: "restricted", context: "fresh", thinking: "low",
    worker: 2 as TaskRecord["worker"], conversationId: 1 as TaskRecord["conversationId"], createdAt: 25 };
  expect(settleTask(task, "interrupted", 20, "disconnected")).toBe(true);
  expect(settleTask(task, "completed", 40)).toBe(false);
  expect(task).toMatchObject({ status: "interrupted", endedAt: 25, failure: "disconnected" });
});
