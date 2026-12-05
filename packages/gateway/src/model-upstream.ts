import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { publicAddress } from "../../plugin-runtime/src/http.ts";
import { HttpError } from "../../server/src/static.ts";

export type ModelFetch = (url: URL, init: RequestInit) => Promise<Response>;

export function modelEndpoint(baseUrl: string, path: string) {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  return url;
}

// A local fake-ip proxy (TUN mode) answers DNS with addresses from a reserved range and resolves the real host itself.
// ALTER_FAKE_IP_RANGES lists those ranges (e.g. "198.18.0.0/15,fdfe:dcba:9876::/64") so hostnames still pass the check.
export function fakeIpRanges(value = process.env.ALTER_FAKE_IP_RANGES) {
  const list = new BlockList();
  for (const range of (value ?? "").split(",").map(part => part.trim()).filter(Boolean)) {
    const [ip, bits] = range.split("/");
    const family = isIP(ip ?? "");
    if (!family || !/^\d+$/.test(bits ?? "")) throw new Error(`ALTER_FAKE_IP_RANGES 格式不对：${range}`);
    list.addSubnet(ip!, Number(bits), family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

export const fetchPublicModel: ModelFetch = async (url, init) => {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const privateAddress = () => new HttpError(400, "模型供应商地址必须指向公网");
  if (isIP(host) && !publicAddress(host)) throw privateAddress();
  const fake = fakeIpRanges();
  const resolvedPublic = (address: string) => publicAddress(address) || fake.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
  init.signal?.throwIfAborted();
  const transport = url.protocol === "https:" ? https : http;
  // Pin the checked address through connect while preserving the HTTP host and TLS name.
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { method: init.method, headers: Object.fromEntries(new Headers(init.headers)),
      signal: init.signal ?? undefined, agent: false,
      lookup: (hostname, options, cb) => {
        void lookup(hostname, { all: true }).then(addresses => {
          const first = addresses[0];
          if (!first || !addresses.every(({ address }) => resolvedPublic(address))) cb(privateAddress(), "", 0);
          else if (options.all) cb(null, addresses);
          else cb(null, first.address, first.family);
        }, error => cb(error, "", 0));
      },
    }, res => {
      const status = res.statusCode!;
      if (status < 200 || status > 599) { res.destroy(); reject(new Error("Invalid upstream status")); return; }
      const headers = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      if ([204, 205, 304].includes(status)) {
        res.resume();
        resolve(new Response(null, { status, headers }));
      } else {
        const body = Readable.toWeb(res, { strategy: { highWaterMark: res.readableHighWaterMark,
          size: (chunk: Uint8Array) => chunk.byteLength } }) as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status, headers }));
      }
    });
    req.on("error", reject);
    req.on("upgrade", (_, socket) => { socket.destroy(); reject(new Error("Unexpected upstream upgrade")); });
    req.end(typeof init.body === "string" ? init.body : undefined);
  });
};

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
