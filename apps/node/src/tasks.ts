import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import type { ApprovalAnswer, ApprovalRequest, Effect, Report, TaskEnd, TaskStart } from "@alter/node-protocol";
import { createWorkspace, snapshotWorkspace, workspaceChanges, type WorkspaceSnapshot } from "@alter/task-workspace";
import { formatTaskReport, maxTaskReportLength, saveTaskReport, unescapeNewlines } from "@alter/task-workspace/report";
import { inside, loadConfig, taskDirectory } from "./config.ts";
import { listSessions } from "./sessions.ts";
import { cliScript, reportSchema } from "./finish.ts";
import { Outbox, type Entry } from "./outbox.ts";
import { executorEnv, overrideValue, type Detected } from "./executor-plugin.ts";
import { executors } from "./executors.ts";
import type { Outcome, RunningTask, Sink } from "./adapters/types.ts";

function effect(tool: string): Effect {
  if (/^(read|glob|grep|ls|webfetch|websearch)$/i.test(tool)) return "read";
  if (/^(edit|write|multiedit|notebookedit|apply_patch)$/i.test(tool)) return "write";
  return "irreversible";
}
const occupiedSession = /(?:session|thread)[^\n]*(?:already (?:owned|active|open|in use)|(?:is|currently) (?:in use|locked|busy))|session[._ -](?:busy|lock(?:ed)?)\b|会话.*(?:占用|锁定)/i;
type Settlement = Pick<TaskEnd, "status" | "report" | "reportSource">;
type JournalBody = Parameters<Outbox["append"]>[1];

function saveLongReport(report: Report, preserveText = false) {
  const { summary } = formatTaskReport(preserveText ? report.summary : unescapeNewlines(report.summary), report);
  if (summary.length <= maxTaskReportLength) return;
  return saveTaskReport(summary).then(path => { report.fullReportPath = path; });
}

function publishArtifactBatches(report: Report, publish: (body: JournalBody) => void) {
  const maxBytes = 128 * 1024;
  if (!report.artifacts || Buffer.byteLength(JSON.stringify(report.artifacts)) <= maxBytes) return;
  let batch: string[] = [], bytes = 0;
  for (const path of report.artifacts) {
    const size = Buffer.byteLength(JSON.stringify(path)) + 1;
    if (bytes + size > maxBytes) {
      publish({ type: "task.event", kind: "status", artifacts: batch });
      batch = [];
      bytes = 0;
    }
    batch.push(path);
    bytes += size;
  }
  if (batch.length) publish({ type: "task.event", kind: "status", artifacts: batch });
  delete report.artifacts;
}

function settle(outcome: Outcome, file: string, last: string, output: string): Settlement {
  if (outcome.status === "completed") {
    if (file && existsSync(file)) {
      const report: Report = reportSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      return { status: "completed", reportSource: "finish", report };
    }
    if (last.trim()) return { status: "completed", reportSource: "last_message", report: { summary: last, refs: [] } };
    outcome = { status: "failed", reason: "代理结束但未提交报告或助手正文" };
  }
  const reason = outcome.reason || (outcome.status === "interrupted" ? "任务已中断" : "代理执行失败");
  return { status: outcome.status, reportSource: "failure", report: { summary: [reason, last || output].filter(Boolean).join("\n"), refs: [] } };
}

type Reply = Pick<ApprovalAnswer, "decision" | "note">;
type Active = { queue: string[]; stop(outcome: Outcome): Promise<void> };

export class Tasks {
  dir: string;
  box: Outbox;
  harnesses: Detected[];
  send: (entry: Entry) => void;
  active = new Map<string, Active>();
  approvals = new Map<string, { request: ApprovalRequest; answer(reply: Reply): void }>();
  timeoutMs: number;
  readonly ready: Promise<void>;

  private ghVersion?: string;
  private readonly registry: typeof executors;
  constructor(dir: string, harnesses: Detected[], send: (entry: Entry) => void, timeoutMs = 4 * 60 * 60 * 1000, ghVersion?: string, registry = executors) {
    this.dir = dir; this.box = new Outbox(dir); this.harnesses = harnesses; this.send = send; this.timeoutMs = timeoutMs;
    this.ghVersion = ghVersion;
    this.registry = registry;
    this.ready = this.recover();
  }

  private async recover() {
    for (const { taskId, state } of this.box.tasks()) if (state === "running") {
      const last = this.box.journals.get(taskId)?.findLast(e => e.type === "task.event" && e.kind === "text");
      const suffix = last?.type === "task.event" && last.text ? "\n" + last.text : "";
      const saved = this.box.loadWorkspace(taskId);
      let cwd: string | undefined;
      let changes: Awaited<ReturnType<typeof workspaceChanges>> = { artifactScanFailed: true };
      if (saved) {
        try {
          cwd = taskDirectory(loadConfig(this.dir).roots, saved.cwd);
          changes = await workspaceChanges(cwd, saved.baseline);
        } catch { /* The workspace may no longer be authorized or available. */ }
      }
      const report: Report = { summary: "节点上次退出时任务尚未结算，执行结果未知。" + suffix, refs: [], ...changes };
      // With no workspace scan or long report write, recovery appends the terminal entry synchronously.
      const saving = saveLongReport(report);
      if (saving) await saving;
      publishArtifactBatches(report, body => { this.box.append(taskId, body); });
      this.box.append(taskId, { type: "task.end", status: "failed", reportSource: "failure", cwd, report });
    }
  }

  start(task: TaskStart) {
    const id = task.taskId;
    if (typeof id !== "string" || !id || this.box.known(id)) return;
    const publish = (body: JournalBody) => {
      const entry = this.box.append(id, body);
      this.send(entry);
      return entry;
    };
    publish({ type: "task.event", kind: "status", text: "正在启动" });
    const plugin = this.registry.get(task.harness);
    let handle: RunningTask | undefined, session: string | undefined, last = "", output = "", folder = "", reportFile = "";
    let cwd: string | undefined, baseline: WorkspaceSnapshot | undefined;
    const queue: string[] = [];
    let closing: Promise<void> | undefined;
    const stop = (outcome: Outcome): Promise<void> => {
      if (closing) return closing;
      // Mark closing before any native interrupt/EOF callbacks can reenter.
      closing = Promise.resolve().then(async () => {
        clearTimeout(timer);
        for (const pending of this.approvals.values()) if (pending.request.taskId === id)
          pending.answer({ decision: "deny", note: "任务已结束" });
        if (task.resume && outcome.status === "failed" && outcome.reason && occupiedSession.test(outcome.reason)) {
          outcome = { ...outcome, reason: "该会话正在原界面打开，关掉后再试\n" + outcome.reason };
        }
        let result: Settlement;
        try {
          await handle?.stop(outcome.status !== "completed");
          result = settle(outcome, reportFile, last, output);
        } catch (err) {
          const status = outcome.status === "interrupted" ? "interrupted" : "failed";
          result = settle({ status, reason: [outcome.reason, String(err)].filter(Boolean).join("\n") }, reportFile, last, output);
        }
        if (cwd && baseline !== undefined) Object.assign(result.report, await workspaceChanges(cwd, baseline));
        try {
          await saveLongReport(result.report, plugin?.preserveFailureText && result.reportSource === "failure");
          publishArtifactBatches(result.report, publish);
          publish({ type: "task.end", ...result, cwd, nativeSessionId: session, usage: outcome.usage });
        }
        finally { this.active.delete(id); if (folder) rmSync(folder, { recursive: true, force: true }); }
      });
      return closing;
    };
    const timer = setTimeout(() => void stop({ status: "failed", reason: "任务执行超时" }), this.timeoutMs);
    this.active.set(id, { queue, stop });
    const sink: Sink = {
      session(value) {
        if (closing || session === value) return;
        session = value;
        publish({ type: "task.event", kind: "status", nativeSessionId: value, cwd });
      },
      event(e) { if (!closing) { if (e.text?.trim()) output = e.text; publish({ type: "task.event", ...e }); } },
      assistant(text) { if (!closing && text.trim()) last = text; },
      approve: async (tool, args, signal, nativeEffect) => {
        if (closing || signal?.aborted) return { decision: "deny", note: "请求已取消" };
        const requestId = randomUUID();
        return new Promise(resolve => {
          const abort = () => answer({ decision: "deny", note: "请求已取消" });
          const answer = (reply: Reply) => {
            signal?.removeEventListener("abort", abort); this.approvals.delete(requestId); resolve(reply);
          };
          const command = typeof args === "object" && args !== null && "command" in args && typeof args.command === "string" ? args.command : "";
          const request = this.box.append(id, { type: "approval.request", tool, args, requestId, effect: nativeEffect ?? effect(tool),
            ...(plugin?.reviewable?.(tool, args) && { reviewable: true }),
            summary: command ? "请求执行命令 " + command : "请求使用 " + tool }) as ApprovalRequest;
          this.approvals.set(requestId, { request, answer });
          signal?.addEventListener("abort", abort, { once: true });
          this.send(request);
        });
      },
      turn(outcome) {
        if (closing) return;
        const next = queue.shift();
        if (outcome.status !== "completed" || next === undefined || !handle) { void stop(outcome); return; }
        try {
          rmSync(reportFile, { force: true }); last = ""; output = "";
          void Promise.resolve(handle.message(next)).catch(err => stop({ status: "failed", reason: String(err) }));
        } catch (err) { void stop({ status: "failed", reason: String(err) }); }
      },
    };
    void (async () => { try {
      if (!["restricted", "auto", "full"].includes(task.permission) || typeof task.brief !== "string") throw new Error("任务参数无效");
      const config = loadConfig(this.dir);
      const harness = this.harnesses.find(h => h.id === task.harness);
      if (!plugin || !harness?.executable || harness.state !== "ready") throw new Error(harness?.reason ?? "代理不可用");
      const { executable } = harness;
      // A native session from outside Alter already has its own project directory.
      const requested = task.cwd ?? (task.resume ? await this.sessionDirectory(task) : undefined);
      if (closing) return;
      if (requested !== undefined || task.resume) cwd = taskDirectory(config.roots, requested);
      else {
        const firstRoot = taskDirectory(config.roots);
        cwd = await createWorkspace(path.join(firstRoot, "AlterWorkspace"), new Date().toLocaleDateString("sv-SE"), task.brief, parent => {
          if (!inside(firstRoot, parent)) throw new Error("工作目录超出 roots");
        });
      }
      if (closing) return;
      baseline = await snapshotWorkspace(cwd);
      if (closing) return;
      this.box.saveWorkspace(id, cwd, baseline);
      folder = mkdtempSync(path.join(tmpdir(), "alter-finish-")); reportFile = path.join(folder, "report.json");
      const model = task.resume ? undefined : overrideValue(config.models, task.harness);
      const brief = this.ghVersion && !task.userMessage ? task.brief + "\n\n环境里有 gh（GitHub CLI），需要时直接用；不熟悉的子命令先 `gh <命令> --help`。" : task.brief;
      const input = { ...task, brief, cwd, executable, model, finish: { command: process.execPath, args: [cliScript, "finish-mcp", reportFile] } };
      handle = plugin.start(input, sink, { dir: this.dir, config, env: executorEnv(plugin, harness.nodeBin) });
    } catch (err) { void stop({ status: "failed", reason: String(err) }); } })();
  }

  private async sessionDirectory(task: TaskStart) {
    const found = await listSessions(this.dir, this.harnesses, { type: "sessions.list", requestId: task.taskId, harness: task.harness, limit: 500 }, AbortSignal.timeout(20_000), this.registry)
      .catch(() => undefined);
    return found?.sessions.find(s => s.sessionId === task.resume)?.cwd;
  }

  answer(msg: ApprovalAnswer) {
    const pending = this.approvals.get(msg.requestId);
    if (pending && pending.request.taskId === msg.taskId && ["once", "capability", "always", "deny"].includes(msg.decision)) pending.answer(msg);
  }

  replay(acks: Record<string, number>) {
    const waiting = new Set(Array.from(this.approvals.values(), p => p.request));
    for (const [id, entries] of this.box.journals) {
      const seq = Object.hasOwn(acks, id) && Number.isSafeInteger(acks[id]) && acks[id]! <= entries.length ? acks[id]! : 0;
      this.box.ack(id, seq);
      for (const e of entries) if (e.seq > seq || (e.type === "approval.request" && waiting.has(e))) this.send(e);
    }
  }

  async shutdown() {
    await this.ready.catch(() => {});
    await Promise.all(Array.from(this.active.values(), t => t.stop({ status: "interrupted", reason: "节点正在退出" })));
  }
}
