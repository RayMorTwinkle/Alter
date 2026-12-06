import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { TranscriptItem } from "@alter/node-protocol";
import { dshFrames, escapeSegment } from "./adapters/dsh-history.ts";
import { sessionLocation } from "./config.ts";

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const str = (value: unknown) => typeof value === "string" ? value : "";
const blocks = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
export function atMs(value: unknown): number | undefined {
  const at = typeof value === "string" ? Date.parse(value) : value;
  if (typeof at === "number" && Number.isSafeInteger(at) && at >= 0) return at;
}
function jsonArgument(value: unknown) {
  if (typeof value === "string") {
    try { return JSON.parse(value) as unknown; } catch { return value; }
  }
  return value ?? null;
}
export function blockText(part: Record<string, unknown>) {
  return str(part.text) || str(object(part.resource).text) ||
    (part.type === "resource_link" ? str(part.name) || str(part.uri) : "") ||
    (part.type === "image" || part.type === "input_image" ? "[图片]" : "");
}
function contentText(content: unknown) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return blocks(content).map(blockText).filter(Boolean).join("\n");
  if (content && typeof content === "object") return JSON.stringify(content);
  return "";
}

type WithoutAt<T> = T extends { at: number } ? Omit<T, "at"> : never;
type Item = WithoutAt<TranscriptItem>;

export class Transcript {
  readonly items: TranscriptItem[] = [];
  private calls = new Map<string, string>();
  private last = -1;
  push(item: Item, at?: number) {
    // Two blocks (or two appends) can share one native millisecond. Keep the
    // cursor strictly increasing so an exclusive since cannot skip either.
    this.last = Math.max(this.last + 1, at ?? 0);
    this.items.push({ ...item, at: this.last });
  }
  text(kind: "user" | "assistant" | "thinking", text: string, at?: number) {
    if (text) this.push({ kind, text }, at);
  }
  call(id: unknown, name: unknown, args: unknown, at?: number) {
    const tool = str(name) || str(id) || "tool";
    if (typeof id === "string") this.calls.set(id, tool);
    this.push({ kind: "tool_call", tool, arguments: jsonArgument(args) }, at);
  }
  result(id: unknown, name: unknown, content: unknown, isError: boolean, at?: number) {
    const tool = str(name) || this.calls.get(str(id)) || str(id) || "tool";
    this.push({ kind: "tool_result", tool, text: contentText(content), isError }, at);
  }
  message(message: Record<string, unknown>, at?: number, role = message.role) {
    if (role === "toolResult") {
      this.result(message.toolCallId ?? message.callId, message.toolName ?? message.name, message.content, message.isError === true, at);
      return;
    }
    if (role !== "user" && role !== "assistant") return;
    const { content } = message;
    if (typeof content === "string") this.text(role, content, at);
    for (const part of blocks(content)) {
      if (part.type === "tool_use" || part.type === "toolCall") this.call(part.id, part.name, part.input ?? part.arguments, at);
      else if (part.type === "tool_result") this.result(part.tool_use_id, part.name, part.content, part.is_error === true, at);
      else if (part.type === "thinking" || part.type === "reasoning") this.text("thinking", str(part.thinking ?? part.text ?? part.reasoning), at);
      else this.text(role, blockText(part), at);
    }
  }
}

async function* files(dir: string, depth: number, matches: (filename: string, folder: string) => boolean, signal: AbortSignal): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
    signal.throwIfAborted();
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && depth > 0) yield* files(file, depth - 1, matches, signal);
    else if (entry.isFile() && matches(entry.name, path.basename(dir))) yield file;
  }
}

function parseRow(line: string) {
  try { return object(JSON.parse(line)); }
  catch { throw new Error("会话记录包含无效 JSON"); }
}

async function* jsonl(file: string, signal: AbortSignal) {
  const input = createReadStream(file, { encoding: "utf8", signal });
  let rest = "";
  for await (const chunk of input) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (line.trim()) yield parseRow(line);
  }
  if (rest.trim()) {
    // The writer can be partway through the final row.
    let row: Record<string, unknown>;
    try { row = parseRow(rest); } catch { return; }
    yield row;
  }
}

async function* dshJsonl(file: string, signal: AbortSignal) {
  if (!file.endsWith(".zstd")) { yield* jsonl(file, signal); return; }
  for await (const frame of dshFrames(file, signal)) {
    for (const line of frame.split("\n")) if (line.trim()) yield parseRow(line);
  }
}

function codexItem(log: Transcript, row: Record<string, unknown>) {
  if (row.type !== "response_item") return;
  const part = object(row.payload);
  const at = atMs(row.timestamp);
  switch (part.type) {
    case "message": {
      const content = contentText(part.content);
      if (part.role === "user" && /^(?:<environment_context>|# AGENTS\.md instructions)/.test(content)) return;
      log.message(part, at);
      break;
    }
    case "agent_message":
      log.text("assistant", contentText(part.content ?? part.message), at);
      break;
    case "reasoning":
      log.text("thinking", contentText(part.summary) || contentText(part.content), at);
      break;
    case "function_call":
    case "custom_tool_call":
    case "local_shell_call":
    case "tool_search_call":
    case "image_generation_call":
    case "web_search_call":
      log.call(part.call_id ?? part.id, part.name ?? part.type, part.arguments ?? part.input ?? part.action, at);
      break;
    case "function_call_output":
    case "tool_search_output":
    case "custom_tool_call_output": {
      const output = object(part.output);
      log.result(part.call_id, undefined, output.content ?? part.output, output.success === false || part.is_error === true, at);
      break;
    }
  }
}

function dshItem(log: Transcript, row: Record<string, unknown>) {
  const data = object(row.data), at = atMs(row.time);
  const message = object(data.message);
  if (row.type === "user/message" && (!data.source || object(data.source).kind === "user")) log.message(data, at, "user");
  if (row.type === "assistant/message") {
    // Tool declarations are separate durable tool/call events.
    const content = Array.isArray(message.content)
      ? blocks(message.content).filter(part => part.type !== "toolCall" && part.type !== "tool_use" && part.type !== "tool-call")
      : message.content;
    log.message({ content }, at, "assistant");
  }
  if (row.type === "tool/call") log.call(data.callId, data.name, data.arguments, at);
  if (row.type === "tool/result") {
    log.result(message.toolCallId ?? message.callId, message.toolName ?? message.name, message.content,
      message.isError === true || data.error !== undefined, at);
  }
}

async function piMessages(rows: AsyncIterable<Record<string, unknown>>, log: Transcript) {
  const entries = new Map<string, Record<string, unknown>>();
  let leaf: Record<string, unknown> | undefined;
  for await (const row of rows) {
    if (typeof row.id === "string") {
      entries.set(row.id, row);
      leaf = row;
    } else if (row.type === "message") { // Older pi logs predate the session tree.
      log.message(object(row.message), atMs(row.timestamp));
    }
  }
  const branch = [];
  while (leaf) {
    branch.push(leaf);
    entries.delete(str(leaf.id));
    leaf = entries.get(str(leaf.parentId));
  }
  for (const row of branch.reverse()) {
    const message = object(row.message);
    if (row.type === "message") log.message(message, atMs(message.timestamp) ?? atMs(row.timestamp));
  }
}

type FileHarness = "claude-code" | "codex" | "dsh" | "pi";
export async function fileTranscript(harness: FileHarness, stores: string[], sessionId: string, roots: string[], signal: AbortSignal, metadataOnly = false) {
  const log = new Transcript();
  const depth = { "claude-code": 1, codex: 3, dsh: 2, pi: 0 }[harness];
  const matches = (name: string, folder: string) => {
    if (harness === "claude-code") return name === sessionId + ".jsonl";
    if (harness === "codex") return name.startsWith("rollout-") && name.endsWith("-" + sessionId + ".jsonl");
    if (harness === "dsh") return folder === escapeSegment(sessionId) && /^session(?:\.v[0-4])?\.jsonl(?:\.zstd)?$/.test(name);
    return name.endsWith(".jsonl");
  };
  for (const store of stores) for await (const file of files(store, depth, matches, signal)) {
    const rows = harness === "dsh" ? dshJsonl(file, signal) : jsonl(file, signal);
    // Leave the reader open after the header; for-await closes it when we return.
    for await (const row of rows) {
      const meta = harness === "codex" ? object(row.payload) : row;
      const type = harness === "codex" ? "session_meta" : "session";
      if (harness === "pi" && (row.type !== type || meta.id !== sessionId)) break;
      if (harness === "codex" && row.type !== type) continue;
      if (harness !== "claude-code" && (row.type !== type || meta.id !== sessionId)) break;
      if (harness === "claude-code" && (meta.sessionId !== sessionId || typeof meta.cwd !== "string")) continue;
      if (typeof meta.cwd !== "string") throw new Error("会话没有可验证的工作目录");
      let reportedCwd = meta.cwd;
      let location = sessionLocation(roots, reportedCwd);
      function checkCwd(value: unknown) {
        if (typeof value !== "string" || value === reportedCwd) return;
        location = sessionLocation(roots, value);
        reportedCwd = value;
      }
      if (metadataOnly && (harness === "pi" || harness === "dsh")) return { ...location, items: [] };
      if (harness === "pi") await piMessages(rows, log);
      else if (harness === "claude-code") {
        function add(message: Record<string, unknown>) {
          if (message.sessionId !== sessionId || message.isSidechain || message.isMeta) return;
          checkCwd(message.cwd);
          if (!metadataOnly) log.message(object(message.message), atMs(message.timestamp), message.type);
        }
        add(row);
        for await (const message of rows) add(message);
      } else {
        for await (const message of rows) {
          if (harness === "dsh") dshItem(log, message);
          else {
            if (message.type === "turn_context") checkCwd(object(message.payload).cwd);
            if (!metadataOnly) codexItem(log, message);
          }
        }
      }
      return { ...location, items: log.items };
    }
  }
  throw new Error("找不到原生会话 " + sessionId);
}
