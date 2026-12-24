import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ModelPoolError, nodeChatInput, nodeChatResult, nodeChatTool, type AlterApp } from "@alter/core";
import { nodeBearer, nodeModelPath } from "@alter/node-protocol";
import { json, jsonObject, readBody } from "@alter/core/http";
import { HttpError } from "@alter/core/static";

const errorBody = (status: number, message: string, code = status === 401 ? "invalid_api_key" : null) => ({
  error: { message, type: status >= 500 ? "server_error" : "invalid_request_error", code },
});

export async function nodeModelRoute(app: AlterApp, req: IncomingMessage, res: ServerResponse, path: string) {
  const close = new AbortController();
  res.once("close", () => close.abort());
  const { signal } = close;
  const event = async (data: object | "[DONE]") => {
    signal.throwIfAborted();
    if (!res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`)) await once(res, "drain", { signal });
  };
  try {
    const token = nodeBearer(req.headers.authorization);
    if (!token || !await app.nodes.authenticate(token)) throw new HttpError(401, "Unauthorized node");
    if (signal.aborted) return;
    const models = app.modelPool?.node;
    if (!models) throw new HttpError(503, "Brain model pool unavailable");
    if (path === nodeModelPath + "/models") {
      if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
      return json(res, 200, { object: "list", data: models.list().map(model => ({ object: "model", ...model })) });
    }
    if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
    if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new HttpError(415, "Content-Type must be application/json");
    }
    const input = nodeChatInput(jsonObject(await readBody(req, 32 * 1024 * 1024)));
    if (signal.aborted) return;
    const stream = models.stream(input.model, input.context, { ...input.options, signal });
    if (!stream) return json(res, 404, errorBody(404, "Model is not enabled in this Brain", "model_not_found"));

    const base = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now() / 1000), model: input.model };
    const chunk = (delta: object, finish: string | null = null) => event({ ...base, object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: finish }] });
    let toolIndex = 0;
    for await (const update of stream) {
      if (signal.aborted) return;
      if (update.type === "error") throw new HttpError(502, "Brain model completion failed");
      if (update.type === "done") {
        const result = nodeChatResult(update.message);
        if (!input.stream) return json(res, 200, { ...base, object: "chat.completion", usage: result.usage,
          choices: [{ index: 0, message: result.message, finish_reason: result.finish }] });
        await chunk({}, result.finish);
        if (input.includeUsage) await event({ ...base, object: "chat.completion.chunk", choices: [], usage: result.usage });
        await event("[DONE]");
        res.end();
        return;
      }
      if (!input.stream) continue;
      switch (update.type) {
        case "start":
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
          await chunk({ role: "assistant" });
          break;
        case "text_delta": await chunk({ content: update.delta }); break;
        case "thinking_delta": await chunk({ reasoning_content: update.delta }); break;
        case "toolcall_end": await chunk({ tool_calls: [{ index: toolIndex++, ...nodeChatTool(update.toolCall) }] }); break;
      }
    }
    throw new HttpError(502, "Brain model completion ended early");
  } catch (error) {
    if (signal.aborted || res.destroyed) return;
    const known = error instanceof HttpError || error instanceof ModelPoolError;
    const status = known ? error.status : 500;
    const data = errorBody(status, known ? error.message : "Brain model request failed");
    if (!res.headersSent) return json(res, status, data);
    await event(data).catch(() => {});
    res.end();
  }
}
