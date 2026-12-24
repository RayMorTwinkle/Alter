import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { TranscriptItem } from "@alter/node-protocol";
import { sessionLocation } from "./config.ts";
import type { ReadContext } from "./executor-plugin.ts";

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export const str = (value: unknown) => typeof value === "string" ? value : "";
export const blocks = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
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
export function contentText(content: unknown) {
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

export function parseRow(line: string) {
  try { return object(JSON.parse(line)); }
  catch { throw new Error("会话记录包含无效 JSON"); }
}

export async function* jsonl(file: string, signal: AbortSignal) {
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

export function transcriptLocation(roots: string[], cwd: unknown) {
  if (typeof cwd !== "string") throw new Error("会话没有可验证的工作目录");
  return sessionLocation(roots, cwd);
}

export async function findTranscript(
  { signal, sessionId }: ReadContext, stores: string[], depth: number,
  matches: (name: string, folder: string) => boolean,
  parse: (rows: AsyncIterable<Record<string, unknown>>) => Promise<{ cwd: string; inRoots: boolean; items: TranscriptItem[] } | undefined>,
  read = jsonl,
) {
  for (const store of stores) for await (const file of files(store, depth, matches, signal)) {
    const match = await parse(read(file, signal));
    if (match) return match;
  }
  throw new Error("找不到原生会话 " + sessionId);
}
