import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { isUnsupportedImageError } from "@alter/core";
import { modelFailureKind } from "@alter/core/model-upstream";
import { HttpError } from "@alter/server/static";
import type { chainHealth } from "./model-chains.ts";
import type { TokenUsage } from "./accounts.ts";

const unavailable = () => new HttpError(502, "服务端模型暂时不可用");
const invalid = () => new HttpError(400, "服务端模型无法处理该请求");

// Never forward upstream IDs, fingerprints, provider extensions, comments or error details.
function numbers(row: Record<string, unknown> | undefined, fields: string[]) {
  return Object.fromEntries(fields.filter(key => Number.isSafeInteger(row?.[key])).map(key => [key, row![key]]));
}

function completion(raw: string, base: { id: string; model: string; created: number }, stream: boolean) {
  const data = JSON.parse(raw);
  if (!data || data.error || typeof data !== "object") throw unavailable();
  let output = false;
  const choices = (data.choices ?? []).map((choice: Record<string, any>) => {
    const key = stream ? "delta" : "message";
    const message = choice[key] ?? {};
    const finish = choice.finish_reason;
    if (finish || message.content || message.reasoning || message.reasoning_content || message.reasoning_text || message.tool_calls?.length) output = true;
    if (choice.error || message.error || finish === "error") throw unavailable();
    const text = (value: unknown) => typeof value === "string" ? value : undefined;
    return { ...numbers(choice, ["index"]), finish_reason: ["stop", "length", "tool_calls", "content_filter", "function_call"].includes(finish) ? finish : null,
      [key]: {
        role: message.role === "assistant" ? "assistant" : undefined,
        content: message.content === null ? null : text(message.content),
        reasoning_content: text(message.reasoning_content), reasoning: text(message.reasoning), reasoning_text: text(message.reasoning_text),
        tool_calls: message.tool_calls?.map((call: Record<string, any>) => ({
          ...numbers(call, ["index"]), id: text(call.id), type: call.type === "function" ? "function" : undefined,
          function: { name: text(call.function?.name), arguments: text(call.function?.arguments) },
        })),
      } };
  });
  const usage = data.usage && {
    ...numbers(data.usage, ["prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens"]),
    prompt_tokens_details: numbers(data.usage.prompt_tokens_details, ["cached_tokens", "audio_tokens"]),
    completion_tokens_details: numbers(data.usage.completion_tokens_details, ["reasoning_tokens", "audio_tokens"]),
  };
  if (!output && !usage) {
    if (stream) return;
    throw unavailable();
  }
  return JSON.stringify({ ...base, object: stream ? "chat.completion.chunk" : "chat.completion", choices, usage });
}

async function* frames(reply: Response, stream: boolean) {
  if (!reply.body) throw unavailable();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", event = "";
  for await (const chunk of reply.body) {
    pending += decoder.decode(chunk, { stream: true });
    if (stream) {
      let start = 0;
      for (const match of pending.matchAll(/\r\n|\n|\r(?!\n|$)/g)) {
        const line = pending.slice(start, match.index);
        start = match.index + match[0].length;
        if (line === "event: error") throw unavailable();
        if (line.startsWith("data:")) event += line.slice(5).trimStart() + "\n";
        if (event.length > 1024 * 1024) throw unavailable();
        if (!line && event) { yield event.trim(); event = ""; }
      }
      pending = pending.slice(start);
    }
    if (pending.length > (stream ? 1 : 32) * 1024 * 1024) throw unavailable();
  }
  pending += decoder.decode();
  if (!stream) yield pending;
  else {
    if (pending.startsWith("data:")) event += pending.slice(5);
    if (event) yield event.trim();
  }
}

type Request = {
  health: ReturnType<typeof chainHealth>; images: boolean;
  ids: string[]; alias: string; signal: AbortSignal; stream: boolean; timeout: number;
  send: (id: string, signal: AbortSignal) => Promise<Response>;
  usage: (raw: string) => TokenUsage | undefined;
  charge: (tokens: TokenUsage) => void;
};

export async function serveChain(res: ServerResponse, request: Request) {
  const { ids, alias, signal, stream } = request;
  // Share the Brain's first-output deadline across candidates. Never replay after committing output.
  const base = { id: "chatcmpl-" + randomUUID(), model: alias, created: Math.floor(Date.now() / 1000) };
  const end = performance.now() + request.timeout * 0.9;
  for (const [index, id] of ids.entries()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, (end - performance.now()) / (ids.length - index)));
    let usage: TokenUsage | undefined;
    try {
      const reply = await request.send(id, AbortSignal.any([signal, controller.signal]));
      if (!reply.ok) {
        let detail = "";
        for await (const chunk of reply.body ?? []) {
          detail += new TextDecoder().decode(chunk);
          if (detail.length >= 16384) break;
        }
        if (request.images && isUnsupportedImageError(reply.status, detail)) {
          request.health.rejectedImages(id);
          continue;
        }
        if (modelFailureKind(reply.status, false, id, detail) === "http" && reply.status !== 404 && reply.status >= 400) throw invalid();
        throw unavailable();
      }
      for await (const frame of frames(reply, stream)) {
        if (stream && frame === "[DONE]") {
          if (!res.headersSent) throw unavailable();
          res.end("data: [DONE]\n\n");
          return;
        }
        const safe = completion(frame, base, stream);
        if (!safe) continue;
        usage = request.usage(safe) ?? usage;
        clearTimeout(timer);
        if (!res.headersSent) res.writeHead(200, { "Content-Type": stream ? "text/event-stream" : "application/json" });
        if (!res.write(stream ? "data: " + safe + "\n\n" : safe)) await once(res, "drain", { signal });
      }
      if (!res.headersSent) throw unavailable();
      res.end();
      return;
    } catch (error) {
      if (signal.aborted || res.destroyed || res.headersSent) throw unavailable();
      if (error instanceof HttpError && error.status === 400) throw error;
      request.health.failed(id);
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (usage) request.charge(usage);
    }
  }
  throw unavailable();
}
