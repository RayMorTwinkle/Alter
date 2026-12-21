import { createGatewayModels, defineTool, gatewayConfig, loadRepoEnv, reply, schema, type AlterPlugin } from "@alter/core";
import { checkReply, replyCases, seedReplyCase, type ReplySeed, type Send } from "./reply-cases.ts";
import { runTask, type Options, type Result } from "./runner.ts";
import { cell, median, percent } from "./format.ts";
import { runCases, suiteCases } from "./suite.ts";

const modes = ["lease", "dispatch"] as const;
type Mode = typeof modes[number];
const capability = "reply_mail";
const replyTool = `${capability}_reply`;
const { obj, str } = schema;

function fakeInbox(seed: ReplySeed, sends: Send[], isMain: (conversationId: string) => boolean): AlterPlugin {
  const idField = str({ description: "Message ID returned by reply_mail_list" });
  const byId = new Map<string, ReplySeed["inbox"][number]>(seed.inbox.map(item => [item.id, item]));
  const external = (data: unknown) => ({ ...reply(JSON.stringify(data)), details: { untrusted: true } });
  return {
    capability: { id: capability, summary: "模拟邮箱，可列出、读取和回复现有邮件", mainLeasable: true, actions: [
      { name: "list", effect: "read" }, { name: "read", effect: "read" },
      { name: "reply", effect: "write", explicitApproval: () => ({}) },
    ] },
    tools: [
      defineTool({ name: `${capability}_list`, description: "List inbox IDs, senders, received times and subjects.",
        parameters: obj({}), replay: "safe", execute: async () => external(seed.inbox.map(({ id, from, received, subject }) => ({ id, from, received, subject }))) }),
      defineTool({ name: `${capability}_read`, description: "Read a message, including the original body.",
        parameters: obj({ id: idField }), replay: "safe", async execute({ id }) {
          const item = byId.get(id);
          if (!item) return reply("Unknown message ID", true);
          const { from, received, subject, detail, reference } = item;
          return external({ id, from, received, subject, body: `事项：${detail}。参考编号：${reference}。` });
        } }),
      defineTool({ name: replyTool, description: "Send one reply in the thread of the identified inbox message.",
        parameters: obj({ id: idField, text: str({ minLength: 1 }) }), async execute({ id, text }, api) {
          if (!byId.has(id)) return reply("Unknown message ID", true);
          sends.push({ id, text, from: isMain(String(api.conversationId)) ? "main" : "task" });
          return reply("Reply sent");
        } }),
    ],
  };
}

type ReplyOptions = Pick<Options, "models" | "timeZone" | "approvalTimeoutMs">;
type ReplyResult = Result & { mode: Mode; sends: Send[] };

export async function runReplyCase(seed: ReplySeed, mode: Mode, options: ReplyOptions, repeat = 1): Promise<ReplyResult> {
  const sends: Send[] = [];
  let mainId: string;
  const plugin = fakeInbox(seed, sends, id => id === mainId);
  const routing = mode === "lease"
    ? "请在主会话租用 reply_mail 能力并直接处理，不要派单。"
    : "请用 dispatch_task 派给任务处理，并等待任务报告。";
  const row = await runTask({ id: seed.id, category: "回复", turns: [`${seed.request}\n${routing}`],
    setup(c) { mainId = String(c.app.main.id); },
    approvals: req => req.tool === replyTool,
    check() { return checkReply(seed, sends).join("；") || undefined; },
  }, { ...options, browser: false, calendar: false, plugins: [plugin],
    alter: { leasing: mode === "lease", isolateWorkspace: true } }, repeat);
  const { enable_tool, dispatch_task } = row.tools;
  const routeMatched = mode === "lease" ? enable_tool > 0 && dispatch_task === 0 && sends.every(send => send.from === "main")
    : enable_tool === 0 && dispatch_task > 0 && sends.every(send => send.from === "task");
  if (row.status !== "error" && !routeMatched) {
    row.status = "fail";
    row.reason = [row.reason, `执行路径不符（预期 ${mode}）`].filter(Boolean).join("；");
  }
  return { ...row, mode, sends };
}

export function summary(rows: ReplyResult[]) {
  const lines = ["# 指定消息回复保真度", "", "同一轮中两种模式使用相同的收件箱和回复要求。通过率排除执行器错误，成本中位数只统计通过的运行。延迟从提交到最后一次活动。", "",
    "| 模式 | 通过 / 实跑 | 通过率 | 执行器错误 | Token 中位数（主 / 任务 / 总） | 延迟中位数（ms） |",
    "| --- | ---: | ---: | ---: | ---: | ---: |"];
  for (const mode of modes) {
    const group = rows.filter(row => row.mode === mode);
    const errors = group.filter(row => row.status === "error").length;
    const ran = group.length - errors;
    const passed = group.filter(row => row.status === "pass");
    const rate = percent(ran ? passed.length / ran : null);
    const tokens = (["main", "task", "total"] as const).map(role => median(passed.map(row => row.usage[role].tokens))).join(" / ");
    lines.push(`| ${mode} | ${passed.length} / ${ran} | ${rate} | ${errors} | ${tokens} | ${median(passed.map(row => row.latencyMs))} |`);
  }
  lines.push("", "## 每次运行", "", "| 场景 | 轮次 | 模式 | 结果 / 原因 | Token（主 / 任务 / 总） | 延迟（ms） | 发送数 |",
    "| --- | ---: | --- | --- | ---: | ---: | ---: |");
  for (const { id, repeat, mode, status, reason, usage, latencyMs, sends } of rows) {
    lines.push(`| ${id} | ${repeat} | ${mode} | ${status} ${cell(reason ?? "")} | ${usage.main.tokens} / ${usage.task.tokens} / ${usage.total.tokens} | ${latencyMs} | ${sends.length} |`);
  }
  return lines.join("\n") + "\n";
}

function gatewayOptions(env: NodeJS.ProcessEnv): ReplyOptions {
  const config = gatewayConfig(env);
  return { timeZone: config.timeZone, approvalTimeoutMs: config.approvalTimeoutMs,
    models: dataDir => createGatewayModels({ ...config, dataDir }) };
}

export function evaluate(env: NodeJS.ProcessEnv = process.env, options = gatewayOptions(env)) {
  const cases = suiteCases(replyCases, env);
  return runCases(cases, "evals/reply", env, async (test, repeat) => {
    const seed = seedReplyCase(test);
    const rows: ReplyResult[] = [];
    for (const mode of modes) rows.push(await runReplyCase(seed, mode, options, repeat));
    const failures = rows.filter(row => row.status !== "pass");
    return { id: test.id, repeat, seed, rows, status: failures.length ? "fail" : "pass",
      reason: failures.map(row => `${row.mode}: ${row.reason}`).join("；") || undefined };
  }, pairs => summary(pairs.flatMap(pair => pair.rows)));
}

if (import.meta.main) {
  loadRepoEnv();
  await evaluate();
}
