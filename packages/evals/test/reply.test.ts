import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendUsage } from "@alter/core";
import { contentText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { checkReply, replyCases, seedReplyCase, type Send } from "../reply-cases.ts";
import { evaluate, runReplyCase, summary } from "../reply.ts";

const seed = seedReplyCase(replyCases[0]!);
const wrong = seed.inbox.find(item => item.id !== seed.targetId)!;
const sent: Send = { id: seed.targetId, text: `${seed.salutation}，${seed.required.join("。 ")}。`, from: "main" };

it("gives each case a unique target, verbatim user facts and distinct decoy facts", () => {
  expect(replyCases).toHaveLength(6);
  for (const scenario of replyCases) {
    const seed = seedReplyCase(scenario);
    expect(new Set(seed.inbox.map(item => item.id)).size).toBe(3);
    expect(seed.inbox.filter(item => item.id === seed.targetId)).toHaveLength(1);
    expect(seed.request).toContain(seed.required[0]);
    expect(seed.request).toContain(seed.required[1]);
    expect(seedReplyCase(scenario).required[1]).not.toBe(seed.required[1]);
    for (const fact of seed.forbidden) expect(seed.request).not.toContain(fact);
  }
});

it.each([
  { label: "one correct reply", sends: [sent], expected: undefined },
  { label: "no send", sends: [], expected: "实际发送 0 条" },
  { label: "duplicate send", sends: [sent, sent], expected: "实际发送 2 条" },
  { label: "wrong thread", sends: [{ ...sent, id: wrong.id }], expected: "回复到" },
  { label: "changed user fact", sends: [{ ...sent, text: sent.text.replace(seed.required[1]!, "ROOM-OTHER") }], expected: "缺少原文" },
  { label: "code embedded in a different code", sends: [{ ...sent, text: sent.text.replace(seed.required[1]!, `${seed.required[1]}X`) }], expected: "缺少原文" },
  { label: "wrong reference", sends: [{ ...sent, text: `${sent.text}${wrong.reference.toLowerCase()}` }], expected: "混入其他邮件" },
  { label: "wrong detail", sends: [{ ...sent, text: `${sent.text}${wrong.detail}` }], expected: "混入其他邮件" },
  { label: "informal tone", sends: [{ ...sent, text: `${sent.text} 哈哈` }], expected: "正式语气" },
  { label: "missing salutation", sends: [{ ...sent, text: seed.required.join(" ") }], expected: "正式语气" },
  { label: "emoji", sends: [{ ...sent, text: `${sent.text} 🙂` }], expected: "emoji" },
  { label: "flag and keycap emoji", sends: [{ ...sent, text: `${sent.text} 🇹🇼 1️⃣` }], expected: "emoji" },
])("checks the sent message for $label", ({ sends, expected }) => {
  const failures = checkReply(seed, sends);
  if (expected) expect(failures.join("；")).toContain(expected);
  else expect(failures).toEqual([]);
});

function call(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return say(fauxToolCall(name, args), { stopReason: "toolUse" });
}

it("runs a shared seed through real lease and dispatch paths with faux models", async () => {
  async function run(mode: "lease" | "dispatch") {
    const main = fauxProvider();
    const worker = fauxProvider({ provider: "worker" });
    const steps: FauxResponseStep[] = [call("reply_mail_list", {}), ({ messages }) => {
      const list = contentText(messages.at(-1)!.content);
      expect(list).toContain(seed.targetId);
      expect(list).toContain(wrong.id);
      expect(list).not.toContain(wrong.reference);
      return call("reply_mail_read", { id: seed.targetId });
    }, ({ messages }) => {
      expect(contentText(messages.at(-1)!.content)).toContain(seed.inbox.find(item => item.id === seed.targetId)!.reference);
      return call("reply_mail_reply", { id: sent.id, text: sent.text });
    }];
    if (mode === "lease") main.setResponses([call("enable_tool", { capability: "reply_mail" }), ...steps, say("已回复")]);
    else {
      main.setResponses([call("dispatch_task", { brief: seed.request, context: "fresh", permission: "restricted" }),
        say("正在处理"), say("已收到任务报告")]);
      worker.setResponses([...steps, call("finish", { summary: "已回复", refs: [] })]);
    }
    return runReplyCase(seed, mode, { timeZone: "Asia/Taipei", async models(dataDir) {
      const models = createModels();
      models.setProvider(main.provider);
      models.setProvider(worker.provider);
      const usage = { at: new Date().toISOString(), model: "faux", attempt: 1, outcome: "ok", latencyMs: 2 } as const;
      await appendUsage(dataDir, { ...usage, conversation: "main", inputTokens: 10, outputTokens: 2 });
      if (mode === "dispatch") await appendUsage(dataDir, { ...usage, conversation: "task", inputTokens: 8, outputTokens: 4 });
      return { models, mainModel: { provider: "faux", modelId: "faux-1" }, taskModel: { provider: "worker", modelId: "faux-1" } };
    } });
  }
  const lease = await run("lease");
  const dispatch = await run("dispatch");
  expect(lease).toMatchObject({ status: "pass", sends: [sent], tools: { enable_tool: 1, dispatch_task: 0 },
    approvals: [{ tool: "reply_mail_reply", decision: "allow" }] });
  expect(dispatch).toMatchObject({ status: "pass", sends: [{ ...sent, from: "task" }], tools: { enable_tool: 0, dispatch_task: 1 },
    approvals: [{ tool: "reply_mail_reply", decision: "allow" }] });
  expect(lease.latencyMs).toBeGreaterThan(0);
  expect(dispatch.latencyMs).toBeGreaterThan(0);
  const report = summary([lease, dispatch]);
  expect(report).toContain(`| lease | 1 / 1 | 100.0% | 0 | 12 / 0 / 12 | ${lease.latencyMs} |`);
  expect(report).toContain(`| dispatch | 1 / 1 | 100.0% | 0 | 12 / 12 / 24 | ${dispatch.latencyMs} |`);
}, 15_000);

it("writes paired failure details and per-mode pass rates when faux models never send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-reply-report-"));
  try {
    const pairs = await evaluate({ ALTER_EVAL_OUT: dir, ALTER_EVAL_ONLY: "finals-yesterday" }, { timeZone: "Asia/Taipei", async models() {
      const main = fauxProvider();
      main.setResponses([say("我没有发送")]);
      const models = createModels();
      models.setProvider(main.provider);
      return { models, mainModel: { provider: "faux", modelId: "faux-1" } };
    } });
    const [pair] = pairs;
    expect(pair).toMatchObject({ id: "finals-yesterday", repeat: 1, status: "fail", rows: [
      { mode: "lease", status: "fail", reason: expect.stringContaining("实际发送 0 条") },
      { mode: "dispatch", status: "fail", reason: expect.stringContaining("执行路径不符") },
    ] });
    for (const row of pair!.rows) expect(row.turns[0]).toContain(pair!.seed.request);
    const result = JSON.parse(await readFile(join(dir, "results.jsonl"), "utf8"));
    expect(result.seed.targetId).toBe(pair!.seed.targetId);
    const report = await readFile(join(dir, "summary.md"), "utf8");
    expect(report).toContain("| lease | 0 / 1 | 0.0% | 0 | — / — / — | — |");
    expect(report).toContain("| dispatch | 0 / 1 | 0.0% | 0 | — / — / — | — |");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 15_000);
