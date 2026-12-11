import { join } from "node:path";
import { createInterface } from "node:readline";
import { contentText } from "@earendil-works/pi-ai";
import { answerUserPermission, type ApprovalDecision } from "./broker.ts";
import { gatewayConfig, loadRepoEnv } from "./config.ts";
import { openAlter } from "./main.ts";
import { createGatewayModels } from "./models.ts";
import { context, openNodeSqliteStorage } from "./runtime.ts";
import { observeSurface, type PermissionRequest, type AlterApp } from "./observe.ts";
import { submitMessage, type TimelineItem } from "./timeline.ts";
import { readTaskHistory } from "./history.ts";

export async function observeChat(app: AlterApp, print: (text: string) => void) {
  let shown = new Set<string>();
  function permissions(requests: PermissionRequest[]) {
    const pending = requests.filter(req => req.audience === "user");
    for (const req of pending) {
      if (!shown.has(req.id)) {
        const options = req.choices?.includes("window") ? `、/approve-window ${req.id}、/approve-always ${req.id}` : "";
        print(`[用户审批] ${req.id} · ${req.taskId} · ${req.title ?? req.tool} ${req.commandLine ?? JSON.stringify(req.arguments)}\n原因：${req.reason}\n/approve ${req.id}${options} 或 /deny ${req.id}`);
      }
    }
    shown = new Set(pending.map(req => req.id));
  }
  function show(item: TimelineItem) {
    if (item.kind === "notice" && item.id.endsWith("-error")) print(item.text);
    else if (["report", "permission", "notice"].includes(item.kind) && !item.id.startsWith("approval-")) print(`[回投] ${item.text}`);
  }
  let seenMessages: Set<string> | undefined;
  const observer = await observeSurface(app, event => {
    if (event.event === "notifications") {
      const messages = event.data.filter(n => n.kind === "message" && (n.channel === undefined || n.channel === "cli"));
      for (const n of messages.toReversed()) if (seenMessages && !seenMessages.has(n.id)) print(`Alter> ${n.body}`);
      seenMessages = new Set(messages.map(n => n.id));
    }
    if (event.event === "timeline") show(event.data);
    if (event.event === "pending") permissions(event.data);
  });
  return observer.detach;
}

export async function chatCommand({ main }: AlterApp, line: string, print: (text: string) => void) {
  if (line === "/tasks") {
    const tasks = await main.commit(tx => readTaskHistory(tx, main.id), context);
    print(JSON.stringify(tasks, null, 2));
  } else if (/^\/(approve|approve-window|approve-always|deny)(?:\s|$)/.test(line)) {
    const [command, requestId, ...note] = line.split(/\s+/);
    if (!requestId) { print(`用法：${command} <id> [note]`); return; }
    const decisions: Record<string, ApprovalDecision> = { "/approve": "once", "/approve-window": "window", "/approve-always": "always", "/deny": "deny" };
    const answer = await answerUserPermission(main, { requestId, decision: decisions[command!]!, note: note.join(" ") || undefined });
    print(contentText(answer.output));
  } else if (line) {
    await submitMessage(main, line, "cli");
  }
}

async function chat() {
  const { initializeLoginPath } = await import("@alter/task-workspace/login-path");
  await initializeLoginPath();
  loadRepoEnv();
  const config = gatewayConfig();
  const { models, mainModel, taskModel, thinking } = await createGatewayModels(config);
  const storage = await openNodeSqliteStorage(join(config.dataDir, "main.sqlite"));
  const app = await openAlter(storage, models, mainModel, taskModel, thinking, { approvalTimeoutMs: config.approvalTimeoutMs, timeZone: config.timeZone });
  try {
    const detach = await observeChat(app, console.log);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      app.harness.resume();
      console.log("Alter 已就绪。输入消息，或使用 /tasks、/approve <id>、/deny <id>、/quit。");
      for await (const line of rl) {
        if (line.trim() === "/quit") break;
        try { await chatCommand(app, line.trim(), console.log); }
        catch (error) { console.error(error instanceof Error ? error.message : error); }
      }
    } finally {
      rl.close();
      detach();
    }
  } finally {
    await app.close();
  }
}

if (import.meta.main) await chat();
