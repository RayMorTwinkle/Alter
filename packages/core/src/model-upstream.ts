import { raceWithAbortSignal } from "@earendil-works/pi-ai/utils/abort";
import { record } from "./model-capabilities.ts";

export type ModelFetch = (url: URL, init: RequestInit) => Promise<Response>;
export type ModelConnection = { baseUrl: string; apiKey: string };

export class ModelPoolError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export const noModel = "还没有配置模型：打开 设置 → 模型 添加供应商";

export function containsKey(value: string, key: string) {
  return !!key && (value === key || (key.length > 4 && value.includes(key)));
}

export function modelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && /^[^\s\\\x00-\x1f\x7f]+$/.test(value) &&
    value.split("/").every(part => part && part !== "." && part !== "..");
}

export const fetchModel: ModelFetch = (url, init) => fetch(url, { ...init, redirect: "manual" });
export const modelProxyPath = "/gateway/llm/v1";

export async function modelEndpointReachable(send: ModelFetch, target: ModelConnection, path = "/models",
  signal = AbortSignal.timeout(2000)) {
  try {
    const url = new URL(target.baseUrl);
    url.pathname = url.pathname.replace(/\/+$/, "") + path;
    const headers = target.apiKey ? { authorization: "Bearer " + target.apiKey } : undefined;
    const probe = async () => {
      const response = await send(url, { method: "GET", headers, signal, redirect: "manual" });
      await response.body?.cancel();
      // A reachable provider may require credentials or have no model-list endpoint.
      return ![502, 503, 504].includes(response.status);
    };
    return await raceWithAbortSignal(probe(), signal);
  } catch { return false; }
}

export async function requestModelJson(send: ModelFetch, target: ModelConnection, path: string, body?: object) {
  const signal = AbortSignal.timeout(15_000);
  const url = new URL(target.baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  const headers = new Headers({ accept: "application/json" });
  if (target.apiKey) headers.set("authorization", "Bearer " + target.apiKey);
  if (body) headers.set("content-type", "application/json");
  async function request() {
    const response = await send(url, { headers, signal, redirect: "manual", method: body ? "POST" : "GET",
      body: body && JSON.stringify(body) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ModelPoolError(400, `模型供应商请求失败（HTTP ${response.status}）`);
    }
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let raw = "";
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 16 * 1024 * 1024) throw new ModelPoolError(400, "模型供应商响应过大");
        raw += decoder.decode(value, { stream: true });
      }
      try { return record(JSON.parse(raw + decoder.decode())); }
      catch { throw new ModelPoolError(400, "模型供应商未返回有效 JSON"); }
    } finally { await reader.cancel().catch(() => {}); }
  }
  try { return await raceWithAbortSignal(request(), signal); }
  catch (error) {
    if (error instanceof ModelPoolError) throw error;
    throw new ModelPoolError(400, signal.aborted ? "请求模型供应商超时" : "无法连接模型供应商，请检查地址和网络");
  }
}
