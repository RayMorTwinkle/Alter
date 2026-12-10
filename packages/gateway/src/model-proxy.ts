import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hubPlanModelHeader } from "@alter/node-protocol";
import { defaultTimeZone } from "../../core/src/clock.ts";
import { resolveCapabilities } from "../../core/src/model-capabilities.ts";
import { modelEndpointReachable } from "../../core/src/model-upstream.ts";
import { body, json, jsonObject, readBody } from "../../server/src/http.ts";
import { HttpError } from "../../server/src/static.ts";
import { loginLimiter, type Accounts, type ModelSource, type TokenUsage, type User } from "./accounts.ts";
import type { Instances } from "./instances.ts";
import { instanceModelToken, modelProxyPath, ownModelKeys } from "./model-credentials.ts";
import { modelQuotas } from "./model-quota.ts";
import { fetchPublicModel, modelEndpoint, validateOwnModel, type ModelFetch } from "./model-upstream.ts";
import { gatewayHeaders, nodeUser, targetRequest } from "./proxy.ts";

export type ModelOptions = { secret: string; env: NodeJS.ProcessEnv; ownFetch?: ModelFetch; now?: () => number };
const cacheLifetime = 60_000;
const maxCache = 4096;
const maxJson = 32 * 1024 * 1024;
const maxEvent = 1024 * 1024;
const { rawJSON } = JSON as typeof JSON & { rawJSON(text: string): unknown };

function chatBody(raw: string, model: string | undefined, includeUsage: boolean, rewriteUsage: boolean) {
  if (model === undefined && !rewriteUsage) {
    if (!includeUsage) return raw;
    const end = raw.lastIndexOf("}");
    return raw.slice(0, end) + ',"stream_options":{"include_usage":true}' + raw.slice(end);
  }
  // Preserve numeric literals such as 64-bit seeds when rewriting the model.
  const payload = JSON.parse(raw, (_key, value, context?: { source: string }) =>
    typeof value === "number" && context ? rawJSON(context.source) : value);
  const options = payload.stream_options;
  return JSON.stringify({ ...payload, ...(model !== undefined && { model }), ...(includeUsage && { stream_options: {
    ...(options && typeof options === "object" && !Array.isArray(options) ? options : {}), include_usage: true,
  } }) });
}

function tokenUsage(raw: string): TokenUsage | undefined {
  try {
    const usage = JSON.parse(raw)?.usage;
    const inputTokens = usage?.prompt_tokens ?? usage?.input_tokens;
    const outputTokens = usage?.completion_tokens ?? usage?.output_tokens;
    if (Number.isSafeInteger(inputTokens) && inputTokens >= 0 && Number.isSafeInteger(outputTokens) && outputTokens >= 0) {
      return { inputTokens, outputTokens };
    }
  } catch { /* An upstream may return no JSON usage. */ }
}

function usageReader(stream: boolean) {
  const decoder = new TextDecoder();
  let pending = "", event = "", oversized = false, skipLine = false;
  let usage: TokenUsage | undefined;
  function push(text: string) {
    pending += text;
    if (!stream) {
      if (pending.length > maxJson) { pending = ""; oversized = true; }
      return;
    }
    let offset = 0;
    for (const match of pending.matchAll(/\r\n|\n|\r(?!\n|$)/g)) {
      const line = pending.slice(offset, match.index);
      offset = match.index + match[0].length;
      if (skipLine) { skipLine = false; continue; }
      if (!line) {
        if (event && !oversized) usage = tokenUsage(event) ?? usage;
        event = "";
        oversized = false;
      } else if (!oversized && (line === "data" || line.startsWith("data:"))) {
        event += line.slice(5).replace(/^ /, "") + "\n";
        if (event.length > maxEvent) { event = ""; oversized = true; }
      }
    }
    pending = pending.slice(offset);
    if (pending.length > maxEvent) { pending = ""; event = ""; skipLine = oversized = true; }
  }
  return {
    write(chunk: Uint8Array) { if (stream || !oversized) push(decoder.decode(chunk, { stream: true })); },
    finish() {
      push(decoder.decode() + (stream ? "\n\n" : ""));
      return stream ? usage : !oversized ? tokenUsage(pending) : undefined;
    },
  };
}

function openAIError(res: ServerResponse, status: number, message: string, code?: string) {
  return json(res, status, { error: { message, type: code ?? (status >= 500 ? "server_error" : "invalid_request_error"), code: code ?? null } });
}

export function modelProxy(accounts: Accounts, instances: Instances, { env, secret, ownFetch = fetchPublicModel, now = Date.now }: ModelOptions) {
  const keys = ownModelKeys(secret);
  const quotas = modelQuotas(accounts, env.ALTER_TZ?.trim() || defaultTimeZone);
  const planModels = [...new Set([env.ALTER_TASK_MODEL, env.ALTER_MAIN_MODEL].flatMap(chain => chain?.split(",").map(id => id.trim()).filter(Boolean) ?? []))];
  const planUrl = URL.parse(env.ALTER_LLM_BASE_URL?.trim() ?? "");
  if (planUrl?.pathname === "/") planUrl.pathname = "/v1";
  const planKey = env.ALTER_LLM_API_KEY?.trim();
  const nodeCache = new Map<string, { userId: string; expires: number; valid: Promise<boolean> }>();
  const limit = loginLimiter(now);

  async function authenticate(req: IncomingMessage, ip: string): Promise<{ user: User; source: ModelSource }> {
    const unauthorized = new HttpError(401, "Invalid model proxy token");
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token) throw unauthorized;
    if (token.startsWith("brain.")) {
      const brain = accounts.brainUser(token);
      if (!brain) throw unauthorized;
      return { user: brain.user, source: "brain" };
    }
    const instance = /^instance\.([\w-]+)\.([\w-]{43})$/.exec(token);
    if (instance) {
      const user = accounts.find(instance[1]!);
      if (!user || user.disabled || user.port === null || user.brain !== "cloud" ||
          !timingSafeEqual(Buffer.from(token), Buffer.from(instanceModelToken(secret, user.id)))) throw unauthorized;
      return { user, source: "instance" };
    }
    const owner = nodeUser(token, accounts);
    if (!owner) throw unauthorized;
    const hash = createHash("sha256").update(owner.brain + ":" + token).digest("hex");
    const time = now();
    let cached = nodeCache.get(hash);
    if (!cached || cached.expires <= time) {
      const release = limit(undefined, ip, "Too many node token attempts");
      const valid = (async () => {
        const target = await instances.ready(owner);
        const reply = await targetRequest(target, { path: "/api/internal/node-token",
          method: "POST", headers: { ...gatewayHeaders(owner, target), authorization: "Bearer " + token },
          signal: AbortSignal.timeout(5000),
        });
        reply.resume();
        if (reply.statusCode === 401) return false;
        if (reply.statusCode !== 204) throw new Error("Node token validation unavailable");
        release();
        return true;
      })().catch(error => { release(); throw error; });
      if (nodeCache.size >= maxCache) nodeCache.delete(nodeCache.keys().next().value!);
      cached = { userId: owner.id, expires: time + cacheLifetime, valid };
      nodeCache.set(hash, cached);
    }
    let valid: boolean;
    try { valid = await cached.valid; }
    catch {
      if (nodeCache.get(hash) === cached) nodeCache.delete(hash);
      throw new HttpError(503, "Node token validation unavailable");
    }
    const user = accounts.find(owner.id);
    if (!valid || !user || user.disabled || user.brain !== owner.brain) throw unauthorized;
    return { user, source: "node" };
  }

  function settings(user: User) {
    const stored = accounts.ownModel(user.id);
    const own = stored ? { baseUrl: stored.baseUrl, model: stored.model, keyHint: stored.keyHint } : null;
    const at = now(), month = quotas.month(at);
    const usage = accounts.modelUsage(user.id, month);
    const allowance = quotas.allowance(user, month, quotas.period(user, at), usage.inputTokens + usage.outputTokens);
    return { mode: own ? "own" : "plan", own, usage, quota: allowance.limit, allowance };
  }

  return {
    disconnectBrain(id: string) {
      for (const [hash, cached] of nodeCache) if (cached.userId === id) nodeCache.delete(hash);
    },
    quota(user: User) {
      const at = now();
      return quotas.allowance(user, quotas.month(at), quotas.period(user, at));
    },
    adminUsage() {
      const at = now(), month = quotas.month(at);
      const { users } = accounts.adminUsage(month);
      return { month, users: users.map(user => {
        const { createdAt, planId, ...row } = user;
        const allowance = quotas.allowance(user, month, quotas.period(user, at), row.inputTokens + row.outputTokens);
        return { ...row, quota: allowance.limit, allowance };
      }) };
    },
    async account(req: IncomingMessage, res: ServerResponse, current: () => User | undefined) {
      const user = current();
      if (!user) throw new HttpError(401, "Login required");
      if (req.method === "GET") return json(res, 200, settings(user));
      if (req.method === "DELETE") {
        accounts.deleteOwnModel(user.id);
        return json(res, 200, settings(user));
      }
      if (req.method !== "PUT") throw new HttpError(405, "Method not allowed");
      if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        throw new HttpError(415, "Content-Type must be application/json");
      }
      const { baseUrl, apiKey, model } = await body(req);
      const endpoint = typeof baseUrl === "string" ? URL.parse(baseUrl.trim()) : null;
      if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) {
        throw new HttpError(400, "请填写有效的 HTTP(S) 模型 API 地址，地址不能含账号密码或片段");
      }
      if (typeof model !== "string" || !model.trim()) throw new HttpError(400, "请填写模型 ID");
      if (typeof apiKey !== "string" || !/^[\x21-\x7E]+$/.test(apiKey.trim())) throw new HttpError(400, "请填写有效的 API key");
      const key = apiKey.trim(), id = model.trim();
      const url = endpoint.origin + endpoint.pathname.replace(/\/+$/, "") + endpoint.search;
      if (key === id || (key.length > 4 && (url.includes(key) || [...endpoint.searchParams.values()].some(value => value.includes(key))))) {
        throw new HttpError(400, "请只在 API key 字段填写密钥");
      }
      const close = new AbortController();
      res.once("close", () => close.abort());
      if (res.destroyed) return;
      await validateOwnModel(ownFetch, url, key, id, close.signal);
      if (res.destroyed) return;
      const latest = current();
      if (!latest || latest.id !== user.id) throw new HttpError(401, "Login required");
      accounts.setOwnModel(user.id, { baseUrl: url, model: id, keyHint: key.length > 4 ? key.slice(-4) : "****", encryptedKey: keys.encrypt(user.id, key) });
      return json(res, 200, settings(latest));
    },
    async proxy(req: IncomingMessage, res: ServerResponse, path: string, ip: string, track: (user: User) => void) {
      const close = new AbortController();
      res.once("close", () => close.abort());
      const signal = close.signal;
      try {
        const { user, source } = await authenticate(req, ip);
        if (signal.aborted || res.destroyed) return;
        track(user);
        const planOnly = req.headers[hubPlanModelHeader] === "plan";
        if (path === modelProxyPath + "/health" && req.method === "GET") {
          const own = planOnly ? undefined : accounts.ownModel(user.id);
          const target = own ? { baseUrl: own.baseUrl, apiKey: keys.decrypt(user.id, own.encryptedKey) } :
            planUrl && planKey ? { baseUrl: planUrl.href, apiKey: planKey } : undefined;
          const reachable = target && await modelEndpointReachable(own ? ownFetch : fetch, target, "/models",
            AbortSignal.any([signal, AbortSignal.timeout(2000)]));
          if (!res.destroyed) res.writeHead(reachable ? 204 : 503, { "Cache-Control": "no-store" }).end();
          return;
        }
        if (path === modelProxyPath + "/models" && req.method === "GET") {
          const own = planOnly ? undefined : accounts.ownModel(user.id);
          const models = own ? [own.model] : planModels;
          return json(res, 200, { object: "list", data: models.map(id => {
            const { contextWindow, maxTokens, input } = resolveCapabilities(id);
            return { id, object: "model", contextWindow, maxTokens, input };
          }) });
        }
        if (path !== modelProxyPath + "/chat/completions" || req.method !== "POST") throw new HttpError(404, "Unknown model endpoint");
        const contentType = req.headers["content-type"];
        if (contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
        const raw = await readBody(req, maxJson);
        if (signal.aborted || res.destroyed) return;
        const payload = jsonObject(raw);
        const latest = accounts.find(user.id);
        if (!latest || latest.disabled) throw new HttpError(401, "Invalid model proxy token");
        const config = planOnly ? undefined : accounts.ownModel(user.id);
        const model = config?.model ?? payload.model;
        if (typeof model !== "string" || !model.trim()) throw new HttpError(400, "Expected a model ID");
        const startedAt = now(), startedMonth = quotas.month(startedAt);
        const period = config ? undefined : quotas.period(latest, startedAt);
        if (period && period.limit !== null) {
          const message = quotas.exhausted(quotas.allowance(latest, startedMonth, period));
          if (message) return openAIError(res, 429, message, "quota_exceeded");
        }
        if (!config && (!planUrl || !["http:", "https:"].includes(planUrl.protocol) || !planKey)) {
          throw new HttpError(503, "套餐模型供应商未配置");
        }
        const url = modelEndpoint(config?.baseUrl ?? planUrl!.href, "/chat/completions");
        const key = config ? keys.decrypt(user.id, config.encryptedKey) : planKey!;
        const stream = payload.stream === true;
        const hasStreamOptions = Object.hasOwn(payload, "stream_options");
        const rewriteUsage = stream && !!period && period.limit !== null && hasStreamOptions &&
          (payload.stream_options as { include_usage?: unknown } | null)?.include_usage !== true;
        const includeUsage = stream && (!hasStreamOptions || rewriteUsage);
        const headers = { "content-type": contentType, authorization: "Bearer " + key,
          ...(req.headers.accept !== undefined && { accept: req.headers.accept }) };
        accounts.addModelUsage(user.id, startedMonth, model, source, 1);
        let reply: Response;
        try {
          reply = await (config ? ownFetch : fetch)(url, { method: "POST", headers, signal, redirect: "manual",
            body: chatBody(raw, config?.model, includeUsage, rewriteUsage) });
        } catch { throw new HttpError(502, "无法连接模型供应商"); }
        const type = reply.headers.get("content-type");
        const encoding = config && reply.headers.get("content-encoding");
        const mediaType = type?.split(";")[0]?.trim().toLowerCase();
        const sse = mediaType === "text/event-stream" || (stream && !mediaType?.includes("json"));
        const usage = !encoding || encoding === "identity" ? usageReader(sse) : undefined;
        const reader = reply.body?.getReader();
        try {
          if (res.destroyed) return;
          if (type) res.setHeader("Content-Type", type);
          if (encoding) res.setHeader("Content-Encoding", encoding);
          res.writeHead(reply.status).flushHeaders();
          while (reader) {
            const next = await reader.read();
            if (next.done || signal.aborted) break;
            usage?.write(next.value);
            if (!res.write(next.value)) await once(res, "drain", { signal });
          }
        } finally {
          const tokens = usage?.finish();
          if (tokens) accounts.addModelUsage(user.id, startedMonth, model, source, 0, tokens, period?.key);
          if (reader) await reader.cancel().catch(() => {});
        }
        if (!res.destroyed) res.end();
      } catch (error) {
        if (res.destroyed || signal.aborted) return;
        if (res.headersSent) res.destroy();
        else if (error instanceof HttpError) openAIError(res, error.status, error.message);
        else openAIError(res, 500, "Model proxy error");
      }
    },
  };
}
