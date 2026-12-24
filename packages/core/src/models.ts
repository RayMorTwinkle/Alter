import { AsyncLocalStorage } from "node:async_hooks";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Message, Model, ModelThinkingLevel, ProviderStreams, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { withClientIdentity } from "@earendil-works/pi-ai/utils/identity";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { clampThinkingLevel, getSupportedThinkingLevels, createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { DebugTraces } from "./debug-traces.ts";
import { gatewayCompat, resolveCapabilities } from "./model-capabilities.ts";
import { openModelPool, type ModelPool, type ModelPoolOptions } from "./model-pool.ts";
import { modelFailureKind, noModel } from "./model-upstream.ts";
import { thinkingLevels, type gatewayConfig } from "./config.ts";
import { appendUsage, budgetExhausted, splitUsage, startUsage, type ProactiveBudget, type UsageLine, type UsageStart } from "./usage.ts";

type Config = ReturnType<typeof gatewayConfig>;
type Conversation = "main" | "task";
export const gatewayPools = new WeakMap<Models, ModelPool & { node: ReturnType<typeof nodeModelPool> }>();
export const gatewayCapabilities = new WeakMap<Models, ModelPool["chainModels"]>();
const completions = openAICompletionsApi();

// The gateway reports each fallback attempt. Other providers expose one terminal usage record.
type Meter = ReturnType<typeof startUsage>;
const attemptContext = new AsyncLocalStorage<{ start(line: UsageStart): Meter | undefined;
  record(line: UsageLine, message?: AssistantMessage, attempt?: Meter): Promise<void>; now(): number }>();
type Attribution = Pick<UsageLine, "watchWakeId" | "wakeId" | "wakeAt" | "wakeSource" | "taskId" | "role" | "pluginId" | "callId" | "nodeId" | "thread"> & {
  reportUsage?: (line: UsageLine) => void;
  proactiveRole?: "memory" | "report-due";
  conversation: Conversation; conversationId: string; entryId?: number; entryKind?: string;
  thinking?: "low" | "medium" | "high" | "max"; defaultThinking?: ModelThinkingLevel;
};
const requests = new WeakMap<Message, Attribution>();

// pi-durable copies the message array before streamSimple. Give this request a private identity
// without changing its contents, the provider session/cache key, or provider-facing metadata.
export function tagRequest(messages: readonly Message[], attribution: Attribution) {
  const last = messages.at(-1);
  if (!last) return { messages: [] };
  const tagged = { ...last };
  requests.set(tagged, attribution);
  return { messages: [...messages.slice(0, -1), tagged] };
}

function reported(message: AssistantMessage) {
  const usage = message.usage;
  return usage.totalTokens > 0 || usage.reasoning !== undefined ? splitUsage(usage) : {};
}

function calledTools(message: AssistantMessage) {
  return message.content.flatMap(part => part.type === "toolCall" ? [part.name] : []);
}

async function* interruptibleEvents(stream: AsyncIterable<AssistantMessageEvent>, signal: AbortSignal) {
  const iterator = stream[Symbol.asyncIterator]();
  const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
  // Forward the signal to the provider and stop waiting even if it fails to close the stream.
  try {
    while (!signal.aborted) {
      const next = await awaitWithContext(iterator.next(), ctx);
      if (next.done) return;
      yield next.value;
    }
    signal.throwIfAborted();
  } finally { void iterator.return?.().catch(() => {}); }
}

export function withUsage(models: Models, budget: ProactiveBudget, dir: string | undefined, now: () => number, debug?: () => DebugTraces): Models {
  const streamSimple: Models["streamSimple"] = (model, context, options) => {
    const traces = debug?.();
    const last = context.messages.at(-1);
    const attribution = last && requests.get(last);
    const heartbeat = attribution?.wakeSource === "heartbeat";
    const scheduled = attribution?.role === "schedule" || attribution?.wakeSource === "schedule";
    const proactiveRole = attribution?.role === "watch" ? "watch" : scheduled ? "schedule" : heartbeat ? "heartbeat"
      : attribution?.wakeSource === "report-due" ? "report-due" : attribution?.proactiveRole;
    const proactive = proactiveRole !== undefined;
    if (scheduled && attribution?.thinking) {
      const level = clampThinkingLevel(model, attribution.thinking);
      options = { ...options, reasoning: level === "off" ? undefined : level };
    }
    const gateway = gatewayCapabilities.has(models);
    if (!attribution?.pluginId && !proactive && attribution?.conversation !== "main" && !(attribution && traces) && (!dir || (!attribution && gateway))) {
      return models.streamSimple(model, context, options);
    }
    async function* run() {
      // pi treats extension hook errors as recoverable. Gate the provider stream itself.
      const permit = proactive ? await budget.acquire(options?.signal) : undefined;
      if (proactive && !permit) throw new Error(budgetExhausted);
      try {
        options?.signal?.throwIfAborted();
        const at = new Date(permit?.at ?? now()).toISOString();
        const conversation = attribution?.conversation ?? "task";
        let recorded = false;
        const started = performance.now();
        const elapsed = () => Math.round(performance.now() - started);
        const { conversationId, entryId, entryKind, proactiveRole: _proactiveRole, thinking: _thinking, defaultThinking: _defaultThinking, reportUsage, ...owner }: Partial<Attribution> = attribution ?? {};
        const trace = conversationId && traces ? traces.request({ conversation, conversationId, entryKind, entryId, taskId: owner.taskId,
          wakeId: owner.wakeId, wakeAt: owner.wakeAt, trigger: owner.wakeSource ?? proactiveRole ?? entryKind?.replace(/^alter\./, "") ?? conversation },
          context, options?.reasoning) : undefined;
        if (trace && gateway) {
          const onPayload = options?.onPayload;
          options = { ...options, onPayload: async (body, target) => {
            const replaced = await onPayload?.(body, target);
            trace.capture(target.id, replaced ?? body);
            return replaced;
          } };
        } else trace?.capture(model.id);
        const attributed = <T extends UsageStart>(line: T) => ({ ...owner, ...line, conversation, role: proactiveRole ?? owner.role ?? line.role ?? conversation,
            thinking: line.thinking ?? options?.reasoning ?? "off", ...(proactive && { proactive: true as const }) });
        const begin = (line: UsageStart) => dir ? startUsage(dir, attributed(line)) : undefined;
        const initial = { at, model: model.id, attempt: 1, ...(!proactive && { statsOnly: true as const }) };
        const attempt = gateway ? undefined : begin(initial);
        async function record(line: UsageLine, message?: AssistantMessage, meter?: Meter) {
          recorded = true;
          trace?.complete(line, message);
          const row = attributed(line);
          if (reportUsage) {
            if (line.outcome === "error") row.errorCode =
              line.errorKind === "quota" ? "quota" : line.errorKind === "timeout" ? "timeout" :
              line.errorKind === "auth" || line.errorKind === "rate_limit" ? "unavailable" :
              options?.signal?.aborted ? (options.signal.reason?.name === "TimeoutError" ? "timeout" : "revoked") : "upstream";
            reportUsage(row);
          }
          if (permit) await permit.record(row, meter);
          else if (meter) await meter.finish(row);
          else if (dir) await appendUsage(dir, row);
        }
        let firstTokenMs: number | undefined;
        const markProgress = checkpointUsage(attempt);
        try {
          const stream = attemptContext.run({ start: begin, record, now: permit ? () => permit.at : now }, () => models.streamSimple(model, context, options));
          // The gateway already owns and cancels its HTTP attempts and records their usage.
          const events = conversation === "main" && options?.signal && !gateway
            ? interruptibleEvents(stream, options.signal) : stream;
          for await (const event of events) {
            if (event.type === "done" || event.type === "error") {
              if (!recorded) {
                const msg = event.type === "done" ? event.message : event.error;
                await record({ at, model: msg.model, attempt: 1, outcome: event.type === "done" ? "ok" : "error",
                  ...(event.type === "error" && { errorKind: event.reason }), latencyMs: elapsed(), firstTokenMs,
                  ...reported(msg), tools: calledTools(msg), ...(!proactive && { statsOnly: true }) }, msg, attempt);
              }
            } else if (event.type !== "start") {
              firstTokenMs ??= elapsed();
              markProgress(firstTokenMs, event.partial);
            }
            yield event;
          }
        } catch (error) {
          if (!recorded && !gateway) {
            await record({ ...initial, outcome: "error", errorKind: options?.signal?.aborted ? "aborted" : "provider", latencyMs: elapsed(), firstTokenMs },
              undefined, attempt);
          } else if (!recorded) {
            trace?.complete({ at, model: model.id, attempt: 1, outcome: "error", latencyMs: elapsed() },
              undefined, error instanceof Error ? error.message : String(error));
          }
          throw error;
        } finally {
          if (attempt && !recorded) await record({ ...initial, outcome: "error", errorKind: "aborted", latencyMs: elapsed(), firstTokenMs }, undefined, attempt);
        }
      } finally { permit?.release(); }
    }
    return lazyStream(model, async () => run(), undefined, options?.signal);
  };
  return { ...withClientIdentity(models, {}), streamSimple,
    completeSimple: (model, context, options) => (dir && !gatewayCapabilities.has(models)) ||
      requests.has(context.messages.at(-1)!)
      ? streamSimple(model, context, options).result() : models.completeSimple(model, context, options) };
}

function checkpointUsage(attempt?: Meter) {
  let prior: string | undefined;
  return (firstTokenMs: number, partial: AssistantMessage) => {
    if (!attempt) return;
    const update = { firstTokenMs, ...reported(partial) };
    const value = JSON.stringify(update);
    if (value === prior) return;
    attempt.progress(update);
    prior = value;
  };
}

export function auxiliaryModels(models: Models, dir: string | undefined, now: () => number, role: "judge", owner: Pick<UsageLine, "taskId" | "wakeId"> = {}): Pick<Models, "getModel" | "completeSimple"> {
  if (!dir) return models;
  return {
    getModel: (provider, id) => models.getModel(provider, id),
    async completeSimple(model, context, options) {
      if (gatewayCapabilities.has(models)) {
        return attemptContext.run({ now, start: line => startUsage(dir, { ...line, ...owner }),
          record: (line, _message, attempt) => attempt ? attempt.finish({ ...line, ...owner }) : appendUsage(dir, { ...line, ...owner }) },
          () => models.completeSimple(model, context, options));
      }
      const started = performance.now();
      const line: UsageLine = { at: new Date(now()).toISOString(), conversation: role, role, ...owner, thinking: options?.reasoning ?? "off", model: model.id,
        attempt: 1, latencyMs: 0, outcome: "error" };
      const attempt = startUsage(dir, line);
      try {
        const message = await models.completeSimple(model, context, options);
        line.model = message.model;
        Object.assign(line, reported(message));
        if (message.stopReason === "error" || message.stopReason === "aborted") line.errorKind = message.stopReason;
        else line.outcome = "ok";
        return message;
      } catch (error) {
        line.errorKind = options?.signal?.aborted ? "aborted" : "provider";
        throw error;
      } finally {
        line.latencyMs = Math.round(performance.now() - started);
        await attempt.finish(line);
      }
    },
  };
}

const retryable = new Set(["timeout", "auth", "rate_limit", "server", "network", "quota"]);

export function isUnsupportedImageError(status: number | undefined, message = "") {
  if (status !== 400 && status !== 422) return false;
  const detail = message.replaceAll("_", " ");
  const image = /\b(?:images?|vision|multi[- ]?modal)\b|图片|圖像|圖片|图像|视觉|視覺|多模态|多模態/i;
  const unsupported = /\b(?:unsupported|(?:not|aren't|isn't) (?:supported|enabled|allowed|multi[- ]?modal)|(?:not|doesn't|cannot|can't) (?:currently )?(?:support|accept|handle|process))\b|不支持|不支援|不接受/i;
  const textOnly = /\b(?:only (?:supports?|accepts?) text|only text is supported|only supported by certain models|text[- ]only|no endpoints? found that support)\b|仅支持文本|只支援文字/i;
  return image.test(detail) && (unsupported.test(detail) || textOnly.test(detail)) &&
    !/\bimage (?:format|mime type|size)\b|图片格式|圖片格式/i.test(detail);
}

function withoutImages(ctx: TranscriptContext): TranscriptContext {
  const placeholder = "[图片已省略：该模型不支持图片]";
  return { ...ctx, messages: ctx.messages.map(message => {
    if ((message.role !== "user" && message.role !== "toolResult") ||
        !Array.isArray(message.content) || !message.content.some(part => part.type === "image")) return message;
    const content = message.content.map(part => part.type === "image" ? { type: "text" as const, text: placeholder } : part);
    return message.role === "user" ? { ...message, content: content.map(part => part.text).join("\n") } : { ...message, content };
  }) };
}

type Candidate = ReturnType<ModelPool["candidates"]>[number] & { model: Model<"openai-completions"> };
type ChainOptions = SimpleStreamOptions & { reasoningEffort?: SimpleStreamOptions["reasoning"] };

function chainStreams(config: Config, conversation: Conversation, candidates: Candidate[], catalog: Map<string, Candidate>,
    pool: ModelPool, nodeChainId?: string): ProviderStreams {
  async function* attempts(
    send: ProviderStreams["stream"], route: Model<Api>, ctx: TranscriptContext, options: ChainOptions = {},
  ): AsyncGenerator<AssistantMessageEvent> {
    const automatic = route.id === (nodeChainId ?? "chain");
    const direct = catalog.get(route.id);
    let selected = automatic ? candidates : direct ? [direct] : [];
    if (selected.some(target => target.thinkingLocked)) {
      await pool.refreshAliases();
      const fresh = candidateModels(route.provider, pool.candidates(conversation, !automatic && nodeChainId !== undefined));
      selected = automatic ? fresh.candidates : fresh.candidates.filter(t => t.model.id === route.id).slice(0, 1);
    }
    if (!selected.length) throw new Error(noModel);
    const triage = options.metadata?.alterConversation === "triage";
    const role = options.metadata?.alterRole ?? options.metadata?.alterConversation;
    const attribution = requests.get(ctx.messages.at(-1)!);
    // pi-durable passes the agent's default as reasoning. The request tag preserves its origin.
    const fromDefault = attribution?.defaultThinking !== undefined && attribution.thinking === undefined;
    const accounting = attemptContext.getStore();
    const singleAttempt = triage || attribution?.proactiveRole === "report-due";
    const chain = selected.slice(0, singleAttempt ? 1 : undefined).map(target => ({ target, imageRetry: false }));
    let lastError: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    let nextRetry: { model: Candidate["model"]; until: number } | undefined;
    let previousSkipped = false;
    for (const [index, { target, imageRetry }] of chain.entries()) {
      options.signal?.throwIfAborted();
      const { model, ref, apiKey, capabilities: { sources } } = target;
      const id = model.id;
      const requested = nodeChainId !== undefined ? ref.thinking ?? config.thinking.task : fromDefault ? ref.thinking ?? attribution.defaultThinking :
        options.reasoningEffort ?? options.reasoning ?? (!attribution && !role ? ref.thinking : undefined);
      const thinking = target.thinkingLocked || requested === undefined ? "off" : clampThinkingLevel(model, requested);
      const reasoning = thinking === "off" ? undefined : thinking;
      const inputSource = sources.input;
      const input = imageRetry || inputSource === "learned" ? withoutImages(ctx) : ctx;
      const uncapped = ref.provider === "env" && model.reasoning && ["default", "catalog"].includes(sources.maxTokens);
      const at = new Date(accounting?.now() ?? Date.now()).toISOString();
      const previous = chain[index - 1]?.target.model;
      const initial: UsageStart = {
        at, conversation: role === "judge" ? role : conversation, role: typeof role === "string" ? role : undefined, thinking,
        ...(nodeChainId !== undefined && { source: "node" as const }),
        model: id, attempt: index + 1, fallbackFrom: previous?.id,
        fallback: !!previous && model !== previous, retry: model === previous && !previousSkipped ? 1 : 0,
      };
      const health = target.health.begin();
      previousSkipped = !!health.cooldown;
      if (health.cooldown) {
        if (!nextRetry || health.cooldown.until < nextRetry.until) nextRetry = { model, until: health.cooldown.until };
        const line: UsageLine = { ...initial, outcome: "skipped", skipped: "cooldown", retry: 0, latencyMs: 0 };
        if (!triage) {
          if (accounting) await accounting.record(line);
          else await appendUsage(config.dataDir, line);
        }
        continue;
      }
      const meter = triage ? undefined : accounting ? accounting.start(initial) : startUsage(config.dataDir, initial);
      const markProgress = checkpointUsage(meter);
      let recorded = false;
      async function record(line: UsageLine, message?: AssistantMessage) {
        recorded = true;
        if (accounting) await accounting.record(line, message, meter);
        else if (meter) await meter.finish(line);
      }
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      const deadline = new AbortController();
      const signal = options.signal ? AbortSignal.any([deadline.signal, options.signal]) : deadline.signal;
      const timer = setTimeout(() => deadline.abort(), config.firstTokenMs);
      let firstTokenMs: number | undefined;
      let status: number | undefined, exhausted = false;
      let networkError = false;
      let sentImage = false;
      let start: Extract<AssistantMessageEvent, { type: "start" }> | undefined;
      try {
        const attemptOptions: ChainOptions = {
          ...options, reasoning, reasoningEffort: reasoning, signal, maxRetries: 0, apiKey: apiKey || "unused",
          headers: { ...options.headers, authorization: apiKey ? `Bearer ${apiKey}` : null },
          // streamSimple synthesizes a cap even when none was requested. Let the gateway
          // allocate the thinking + answer budget unless the caller or user set a limit.
          onPayload: async (payload, target) => {
            if (uncapped && options.maxTokens === undefined && payload && typeof payload === "object" && "max_tokens" in payload) {
              delete payload.max_tokens;
            }
            const replaced = await options.onPayload?.(payload, target);
            if (inputSource !== "manual" && !imageRetry) {
              const body = (replaced ?? payload) as { messages?: { content?: { type?: string }[] | string }[] } | undefined;
              sentImage = Array.isArray(body?.messages) && body.messages.some(message =>
                Array.isArray(message.content) && message.content.some(part => part.type === "image_url"));
            }
            return replaced;
          },
          fetch: async (input, init) => {
            try {
              const response = target.fetch && !options.fetch
                ? await target.fetch(new URL(input instanceof Request ? input.url : input), init ?? {})
                : await (options.fetch ?? fetch)(input, init);
              status = response.status;
              exhausted = status === 429 && response.headers.get("x-alter-model-error") === "quota";
              return response;
            } catch (error) {
              networkError = true;
              throw error;
            }
          },
        };
        // The alias may still route images to a later member when its current first choice is text-only.
        const stream = send(target.thinkingLocked ? { ...model, input: ["text", "image"] } : model, input, attemptOptions);
        for await (const event of stream) {
          if (event.type === "start") {
            start = event;
            continue;
          }
          if (event.type !== "done" && event.type !== "error") {
            if (firstTokenMs === undefined) {
              firstTokenMs = elapsed();
              clearTimeout(timer);
              markProgress(firstTokenMs, event.partial);
              if (start) yield start;
            } else markProgress(firstTokenMs, event.partial);
            yield event;
            continue;
          }
          clearTimeout(timer);
          const message = event.type === "done" ? event.message : event.error;
          let kind: string | undefined;
          let retryWithoutImages = false;
          if (event.type === "error") {
            if (options.signal?.aborted) kind = "aborted";
            else if (deadline.signal.aborted) {
              kind = "timeout";
              event.reason = message.stopReason = "error";
              message.errorMessage = `No model output within ${config.firstTokenMs} ms`;
            } else {
              kind = exhausted ? "quota" : modelFailureKind(status, networkError, id, message.errorMessage);
              retryWithoutImages = !target.thinkingLocked && firstTokenMs === undefined && sentImage && isUnsupportedImageError(status, message.errorMessage);
              // Record the rejection before retrying, even if the retry fails or is cancelled.
              if (retryWithoutImages) pool.learnTextOnly(ref, target.baseUrl);
            }
            if (apiKey && message.errorMessage?.includes(apiKey)) {
              message.errorMessage = message.errorMessage.replaceAll(apiKey, "[密钥已隐藏]");
            }
          }
          if (kind === "auth" || kind === "quota") health.finish(kind);
          else if (event.type === "done") health.finish();
          // Triage records its own terminal message.
          if (!triage) {
            await record({
              ...initial,
              outcome: kind ? "error" : "ok", errorKind: kind, latencyMs: elapsed(), firstTokenMs,
              ...reported(message), tools: calledTools(message),
            }, message);
          }
          if (retryWithoutImages) {
            chain.splice(index + 1, 0, { target, imageRetry: true });
            break;
          }
          if (firstTokenMs === undefined) {
            if (event.type === "error") lastError = event;
            if (kind === "model_unavailable") {
              chain.splice(index + 1, chain.length, ...chain.slice(index + 1).filter(candidate => candidate.target.model !== model));
              if (index + 1 < chain.length) break;
            } else if (kind && retryable.has(kind) && index + 1 < chain.length) break;
          }
          if (event.type === "done" && firstTokenMs === undefined && start) yield start;
          yield event;
          return;
        }
      } finally {
        clearTimeout(timer);
        if (!triage && !recorded) await record({ ...initial, outcome: "error",
          errorKind: options.signal?.aborted ? "aborted" : "provider", latencyMs: elapsed(), firstTokenMs });
      }
    }
    // An earlier provider can fail and leave only cooled candidates to visit.
    if (lastError) yield lastError;
    else if (nextRetry) {
      const { model, until } = nextRetry;
      yield { type: "error", reason: "error", error: {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        stopReason: "error", rawStopReason: "alter.cooldown", timestamp: accounting?.now() ?? Date.now(),
        errorMessage: `所选模型处于冷却期，最早可在 ${new Date(until).toISOString()} 重试。`,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } };
    }
  }
  function wrap(send: ProviderStreams["stream"]): ProviderStreams["stream"] {
    return (model, ctx, options) => lazyStream(model, async () => attempts(send, model, ctx, options), undefined, options?.signal);
  }
  return { stream: wrap(completions.stream), streamSimple: wrap(completions.streamSimple) };
}

function candidateModels(provider: string, targets: ReturnType<ModelPool["candidates"]>) {
  const byRef = new Map<string, Candidate["model"]>();
  const candidates = targets.map(target => {
    const id = target.ref.model;
    const key = JSON.stringify([target.ref.provider, id]);
    let model = byRef.get(key);
    if (!model) {
      const { sources: _sources, thinkingLevelMap, ...caps } = target.capabilities;
      model = { ...caps, name: id, provider, api: "openai-completions", baseUrl: target.baseUrl,
        thinkingLevelMap: thinkingLevelMap ?? undefined, compat: gatewayCompat(id),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      byRef.set(key, model);
    }
    return { ...target, model };
  });
  const catalog = new Map<string, Candidate>();
  for (const candidate of candidates) if (!catalog.has(candidate.model.id)) catalog.set(candidate.model.id, candidate);
  return { candidates, catalog };
}

function chainModel(provider: string, id: string, candidates: Candidate[]): Candidate["model"] {
  const choices = [...new Set(candidates.map(candidate => candidate.model))];
  const { sources: _sources, thinkingLevelMap: _thinking, ...defaults } = resolveCapabilities("");
  const first: Candidate["model"] = choices[0] ?? { ...defaults, provider, api: "openai-completions", baseUrl: "",
    name: id, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const commonLevels = getSupportedThinkingLevels(first).filter(level => choices.every(m => getSupportedThinkingLevels(m).includes(level)));
  return { ...first, id, name: id,
    input: choices.length ? [...new Set(choices.flatMap(m => m.input))] : first.input,
    contextWindow: Math.min(first.contextWindow, ...choices.map(m => m.contextWindow)), maxTokens: Math.min(first.maxTokens, ...choices.map(m => m.maxTokens)),
    reasoning: commonLevels.some(level => level !== "off"),
    thinkingLevelMap: Object.fromEntries(thinkingLevels.map(level => [level, commonLevels.includes(level) ? level : null])),
  };
}

function nodeModelPool(config: Config, pool: ModelPool) {
  function routes() {
    pool.syncEnvironment();
    const provider = "alter-node";
    const chainLength = pool.candidates("task").length;
    const { candidates, catalog } = candidateModels(provider, pool.candidates("task", true));
    const chain = candidates.slice(0, chainLength);
    let id = "alter/task-chain";
    for (let suffix = 2; catalog.has(id); suffix++) id = `alter/task-chain-${suffix}`;
    const automatic = chain.length ? chainModel(provider, id, chain) : undefined;
    return { chain, catalog, id, automatic };
  }
  return {
    list() {
      const { automatic, catalog } = routes();
      const models = [...(automatic ? [automatic] : []), ...Array.from(catalog.values(), candidate => candidate.model)];
      return models.map(({ id, contextWindow, maxTokens, input, reasoning }) => ({ id, contextWindow, maxTokens, input, reasoning }));
    },
    stream(modelId: string, context: Context, options: Pick<SimpleStreamOptions, "signal" | "maxTokens" | "temperature" | "toolChoice">) {
      const { chain, catalog, id, automatic } = routes();
      const model = modelId === id ? automatic : catalog.get(modelId)?.model;
      if (model) return chainStreams(config, "task", chain, catalog, pool, id).streamSimple(model, normalizeContext(context), options);
    },
  };
}

export async function createGatewayModels(config: Config, options?: ModelPoolOptions) {
  const models = createModels();
  const pool = openModelPool(config.dataDir, config.environmentModels, () => {
    register("main");
    register("task");
  }, options);
  await pool.refreshAliases();
  gatewayPools.set(models, { ...pool, node: nodeModelPool(config, pool) });
  gatewayCapabilities.set(models, pool.chainModels);
  function register(conversation: Conversation) {
    const provider = `alter-${conversation}`;
    const { candidates, catalog } = candidateModels(provider, pool.candidates(conversation));
    const chain = chainModel(provider, "chain", candidates);
    models.setProvider(createProvider({
      id: provider, baseUrl: chain.baseUrl, models: [chain, ...Array.from(catalog.values(), item => item.model).filter(model => model.id !== "chain")],
      api: chainStreams(config, conversation, candidates, catalog, pool),
      auth: { apiKey: { name: "Alter model pool", resolve: async () => ({ auth: { apiKey: "unused" } }) } },
    }));
    return { provider, modelId: "chain" };
  }
  const mainModel = register("main"), taskModel = register("task");
  const getModel = models.getModel.bind(models), stream = models.stream.bind(models), streamSimple = models.streamSimple.bind(models);
  models.getModel = (provider, id) => { pool.syncEnvironment(); return getModel(provider, id); };
  models.stream = (model, context, options) => { pool.syncEnvironment(); return stream(model, context, options); };
  models.streamSimple = (model, context, options) => { pool.syncEnvironment(); return streamSimple(model, context, options); };
  return { models, mainModel, taskModel, thinking: config.thinking, pool };
}
