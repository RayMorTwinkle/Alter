import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { AlterApp, gatewayConfig } from "@alter/core";
import { json, jsonObject, readBody } from "./http.ts";

export const piModelPath = "/gateway/llm/v1";
export type LocalPiModel = Pick<ReturnType<typeof gatewayConfig>, "task" | "baseUrl" | "apiKey">;

export async function proxyLocalPiModel(app: AlterApp, config: LocalPiModel, req: IncomingMessage, res: ServerResponse, path: string) {
  res.setHeader("Cache-Control", "no-store");
  const error = (status: number, message: string) => json(res, status, { error: { message } });
  const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token || !await app.nodes.authenticate(token)) return error(401, "Unauthorized node");

  if (path === piModelPath + "/models" && req.method === "GET") {
    const data = [...new Set(config.task)].map(id => {
      const caps = app.modelCapabilities?.get(id);
      return { id, object: "model", contextWindow: caps?.contextWindow, maxTokens: caps?.maxTokens, input: caps?.input };
    });
    return json(res, 200, { object: "list", data });
  }
  if (path !== piModelPath + "/chat/completions" || req.method !== "POST") return error(404, "Unknown model endpoint");
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return error(415, "Content-Type must be application/json");
  }
  const payload = jsonObject(await readBody(req, 32 * 1024 * 1024));
  if (typeof payload.model !== "string" || !config.task.includes(payload.model)) {
    return error(400, "模型不在本地测试的任务模型列表中");
  }

  const url = new URL(config.baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + "/chat/completions";
  const close = new AbortController();
  res.once("close", () => close.abort());
  if (res.destroyed) return;
  let reply;
  try {
    reply = await fetch(url, { method: "POST", redirect: "error", signal: close.signal,
      headers: { authorization: "Bearer " + config.apiKey, "content-type": "application/json" }, body: JSON.stringify(payload) });
  } catch {
    if (!close.signal.aborted) error(502, "无法连接本地测试配置的模型服务");
    return;
  }
  const type = reply.headers.get("content-type");
  if (type) res.setHeader("Content-Type", type);
  res.writeHead(reply.status);
  if (reply.body) await pipeline(reply.body, res);
  else res.end();
}
