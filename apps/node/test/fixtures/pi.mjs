import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.8.0"); process.exit(0); }
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const cwd = process.cwd();
const agent = process.env.PI_CODING_AGENT_DIR;
const trace = path.join(agent, "test-trace.jsonl");
const session = flag("--session");
const header = session ? JSON.parse(readFileSync(session, "utf8").split("\n")[0])
  : { type: "session", version: 3, id: randomUUID(), timestamp: new Date().toISOString(), cwd };
const file = session ?? path.join(flag("--session-dir"), "fixture_" + header.id + ".jsonl");
const { alter } = JSON.parse(readFileSync(path.join(agent, "models.json"), "utf8")).providers;
let model = { id: flag("--model") ?? alter.models[0].id, provider: "alter", api: alter.api, baseUrl: alter.baseUrl };
const note = row => appendFileSync(trace, JSON.stringify(row) + "\n");
const emit = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const usage = { input: 7, output: 4, cacheRead: 2, cacheWrite: 0, totalTokens: 13,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const tools = new Set(flag("--tools")?.split(","));
function callTool(toolName, args, run) {
  const toolCallId = "call_" + toolName;
  emit({ type: "tool_execution_start", toolCallId, toolName, args });
  const allowed = tools.has(toolName);
  const text = allowed ? run() : `Tool ${toolName} not found`;
  emit({ type: "tool_execution_end", toolCallId, toolName, result: { content: [{ type: "text", text }] }, isError: !allowed });
}
note({ type: "launch", args, cwd, agent, tokenReceived: process.env.ALTER_PI_NODE_TOKEN === "user.fake-pi-token", pid: process.pid });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message: brief, modelId, enabled } = JSON.parse(line);
  const respond = data => emit({ id, type: "response", command: type, success: true, data });
  if (type === "get_state") respond({ sessionId: header.id, sessionFile: file, model });
  else if (type === "set_model") { model = { ...model, id: modelId }; respond(model); }
  else if (type === "set_auto_retry") { note({ type, enabled }); respond(); }
  else if (type === "abort") { note({ type }); respond(); emit({ type: "agent_settled", aborted: true }); }
  else if (type === "prompt") {
    note({ type, brief });
    respond({ disposition: "started" });
    emit({ type: "agent_start" });
    if (brief === "hold") {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      note({ type: "descendant", pid: child.pid });
      continue;
    }
    if (brief === "quota") {
      const message = { role: "assistant", content: [], usage, stopReason: "error", errorMessage: '429: {"message":"本月额度已用完。\\n请联系管理员。"}' };
      emit({ type: "message_end", message });
      emit({ type: "agent_end", messages: [message], willRetry: false });
      emit({ type: "agent_settled", aborted: false });
      continue;
    }
    if (!session) writeFileSync(file, JSON.stringify(header) + "\n", { flag: "a" });
    appendFileSync(file, JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: brief }] } }) + "\n");
    if (brief === "tools") {
      const file = "note.txt";
      callTool("write", { path: file, content: "草稿" }, () => { writeFileSync(file, "草稿"); return "已写入"; });
      callTool("edit", { path: file, edits: [{ oldText: "草稿", newText: "完成" }] }, () => {
        writeFileSync(file, readFileSync(file, "utf8").replace("草稿", "完成"));
        return "已编辑";
      });
      callTool("bash", { command: "echo hello" }, () => "hello");
    } else callTool("read", { path: "note.txt" }, () => "笔记");
    emit({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } });
    emit({ type: "message_update", usage, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "检查" } });
    const text = "完成\u2028" + brief;
    emit({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: text } });
    const message = { role: "assistant", content: [{ type: "thinking", thinking: "检查" }, { type: "text", text }],
      provider: "alter", api: "openai-completions", model: model.id, timestamp: Date.now(), usage, stopReason: "stop" };
    emit({ type: "message_end", message });
    emit({ type: "agent_end", messages: [message], willRetry: false });
    setTimeout(() => emit({ type: "agent_settled", aborted: false }), 80);
  }
}
