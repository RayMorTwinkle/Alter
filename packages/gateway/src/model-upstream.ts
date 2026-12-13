import { createPublicHttpFetch, fakeIpRanges } from "@alter/core/net";
import { HttpError } from "@alter/server/static";

export { fakeIpRanges };
export type ModelFetch = (url: URL, init: RequestInit) => Promise<Response>;

export function modelEndpoint(baseUrl: string, path: string) {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  return url;
}

export const fetchPublicModel: ModelFetch = createPublicHttpFetch({
  privateError: () => new HttpError(400, "模型供应商地址必须指向公网"),
  allowFakeIp: true,
});

async function validationJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    if (!response.ok || !/(?:application\/json|\+json)(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return;
    const decoder = new TextDecoder();
    let raw = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      if (raw.length > 2 * 1024 * 1024) return;
    }
    try { return JSON.parse(raw + decoder.decode()); } catch { /* Invalid catalog or chat response. */ }
  } finally { await reader.cancel().catch(() => {}); }
}

export async function validateOwnModel(fetchModel: ModelFetch, baseUrl: string, apiKey: string, model: string, signal: AbortSignal) {
  const headers = { authorization: "Bearer " + apiKey, accept: "application/json" };
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    const models = await fetchModel(modelEndpoint(baseUrl, "/models"), { headers, signal: deadline, redirect: "manual" });
    // Some chat-only providers return a successful HTML page for unknown routes.
    if (Array.isArray((await validationJson(models))?.data)) return;
    if (models.ok || [400, 404, 405, 501].includes(models.status)) {
      const chat = await fetchModel(modelEndpoint(baseUrl, "/chat/completions"), {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, signal: deadline, redirect: "manual",
        body: JSON.stringify({ model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 }),
      });
      if (Array.isArray((await validationJson(chat))?.choices)) return;
      if (chat.ok) throw new HttpError(400, "模型供应商未返回 OpenAI 兼容的响应");
      throw rejected(chat.status);
    }
    throw rejected(models.status);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, deadline.aborted ? "验证模型供应商超时" : "无法连接模型供应商，请检查地址和网络");
  }
}

function rejected(status: number) {
  if (status === 401 || status === 403) return new HttpError(400, "模型供应商拒绝了 API key，请检查密钥和权限");
  return new HttpError(400, `模型供应商验证失败（HTTP ${status}），请检查地址、密钥和模型`);
}
