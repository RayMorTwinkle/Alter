import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import { contentText } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { validThread, type HostErrorCode, validModelInput, validSyncInput, type HostJson,
  type ModelInput, type StructuredInput, type SyncInput, type SyncSnapshot } from "@alter/node-protocol";
import type { inputClock } from "./clock.ts";
import type { calendarTime } from "@alter/plugin-sdk/calendar-time";
import { checkGrant, denialCode, failGrant, meteredCapabilities, type Applicant, type SpeechCapability } from "./host-grants.ts";
import { forgetDocuments, syncDocuments } from "./host-sync.ts";
import { tagRequest } from "./models.ts";
import { context, conversationDoc, ROOT_CONVERSATION_ID, type Conversation,
  type ModelThinkingLevel, type ModelRef, type Tx } from "./runtime.ts";
import { appendUsage, totalInput, usageLines } from "./usage.ts";

export type PluginAI = {
  model(input: StructuredInput, signal?: AbortSignal): Promise<HostJson>;
  model(input: ModelInput, signal?: AbortSignal, onChunk?: (chunk: string) => void): Promise<string>;
  sync(input: SyncInput, signal?: AbortSignal, onSnapshot?: (snapshot: SyncSnapshot) => void): Promise<SyncSnapshot>;
};
type Policy = { pluginId: string; dailyTokenLimit: number; dailyCallLimit: number; date: string; usedCalls: number; usedTokens: number };
const Policies = conversationDoc<{ rows: Policy[] }>("plugin-ai", () => ({ rows: [] }));
const policies = (tx: Tx) => tx.doc(Policies, ROOT_CONVERSATION_ID);
const defaults = (pluginId: string, date: string): Policy => ({ pluginId, date, dailyTokenLimit: 2_000_000, dailyCallLimit: 2000, usedCalls: 0, usedTokens: 0 });

export class HostError extends Error {
  callId?: string;
  readonly code: HostErrorCode;
  readonly retryable: boolean;
  constructor(message: string, code: HostErrorCode,
    retryable = code === "timeout" || code === "upstream") {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}
export function publicAIError(error: unknown) {
  return error instanceof HostError ? error.message : "host_failed";
}

function outputValidator(schema: Record<string, unknown>) {
  try {
    const json = JSON.stringify(schema);
    if (Buffer.byteLength(json) > 16384) throw Error();
    // No asynchronous validation, remote resolution, coercion or ignored keywords.
    const validate = new Ajv({ strict: true, strictRequired: false, ownProperties: true, logger: false }).compile(JSON.parse(json));
    if ("$async" in validate) throw Error();
    return { json, validate };
  } catch { throw new HostError("invalid_schema", "invalid"); }
}

export function createHostAI(deps: {
  main(): Conversation; models(): Models; mainModel: ModelRef; taskModel: ModelRef;
  clock: ReturnType<typeof inputClock>; time: ReturnType<typeof calendarTime>; dir?: string;
  thinking: { main?: ModelThinkingLevel; task?: ModelThinkingLevel };
  applicants(tx: Tx): Promise<Applicant[]>;
}) {
  const { clock, main, time, dir } = deps;
  type ActiveCall = { pluginId: string; nodeId: string | null } & (
    | { capability: "model" | SpeechCapability }
    | { capability: "sync"; send(snapshot: SyncSnapshot): void }
  );
  const pending = new Map<AbortController, ActiveCall>();

  function abortCalls(pluginId?: string, capability?: string, nodeId?: string | null) {
    for (const [controller, owner] of pending) {
      if (pluginId !== undefined && owner.pluginId !== pluginId) continue;
      if (capability !== undefined && owner.capability !== capability) continue;
      if (nodeId !== undefined && owner.nodeId !== nodeId) continue;
      controller.abort();
    }
  }

  async function policy(tx: Tx, pluginId: string, date: string) {
    const { rows } = await policies(tx);
    let row = rows.find(p => p.pluginId === pluginId);
    if (!row) { rows.push(defaults(pluginId, date)); row = rows.at(-1)!; }
    if (row.date !== date) Object.assign(row, { date, usedCalls: 0, usedTokens: 0 });
    return row;
  }

  async function admit(tx: Tx, pluginId: string, nodeId: string | null, capability: "model" | "sync" | SpeechCapability, unavailable?: string, callId?: string, thread?: string, { date, at } = clock()) {
    const applicant = (await deps.applicants(tx)).find(p => p.id === pluginId && p.nodeId === nodeId);
    const row = applicant && await policy(tx, pluginId, date);
    const usage = row && { date, usedCalls: row.usedCalls, usedTokens: row.usedTokens, dailyCallLimit: row.dailyCallLimit, dailyTokenLimit: row.dailyTokenLimit };
    const error = await checkGrant(tx, pluginId, capability, nodeId, at, applicant,
      row && (row.usedCalls >= row.dailyCallLimit || row.usedTokens >= row.dailyTokenLimit) ? "quota_exceeded" : unavailable, usage, callId, thread);
    if (error || !row) return error ?? "plugin_disabled";
    row.usedCalls++;
  }

  async function run<T>(pluginId: string, nodeId: string | null, capability: "model" | SpeechCapability,
    caller: AbortSignal | undefined, thread: string | undefined,
    invoke: (signal: AbortSignal, callId: string, report: (count: number) => void) => Promise<T>) {
    if (thread !== undefined && !validThread(thread)) throw new HostError("invalid_thread", "invalid");
    const controller = new AbortController(), callId = randomUUID();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000), ...(caller ? [caller] : [])]);
    let date = "", tokens = 0, failure: HostErrorCode | undefined;
    pending.set(controller, { pluginId, nodeId, capability });
    try {
      signal.throwIfAborted();
      const error = await main().commit(tx => {
        const now = clock();
        date = now.date;
        return admit(tx, pluginId, nodeId, capability, undefined, callId, thread, now);
      }, context);
      if (error) throw new HostError(error, denialCode(error));
      signal.throwIfAborted();
      const result = await invoke(signal, callId, n => { tokens += n; });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      const fault = signal.aborted ? signal.reason?.name === "TimeoutError" ? new HostError("timeout", "timeout") : new HostError("cancelled", "revoked") :
        error instanceof HostError ? error : new HostError("host_failed", "upstream");
      fault.callId = callId;
      if (error instanceof Error && error !== fault) fault.cause = error;
      failure = fault.code;
      throw fault;
    } finally {
      pending.delete(controller);
      if (date && (failure || tokens)) await main().commit(async tx => {
        const row = (await policies(tx)).rows.find(p => p.pluginId === pluginId && p.date === date);
        if (row) row.usedTokens += tokens;
        if (failure) await failGrant(tx, callId, failure);
      }, context);
    }
  }

  function runSpeech<T>(pluginId: string, nodeId: string | null, capability: SpeechCapability, caller: AbortSignal,
    invoke: (signal: AbortSignal, report: (inputTokens: number, outputTokens: number) => void) => Promise<T>, thread?: string) {
    return run(pluginId, nodeId, capability, caller, thread, async (signal, callId, report) => {
      const start = clock().at;
      let failure: HostErrorCode | undefined;
      let tokens: { inputTokens: number; outputTokens: number } | undefined, ok = false;
      try {
        const result = await invoke(signal, (inputTokens, outputTokens) => { tokens = { inputTokens, outputTokens }; });
        ok = true;
        return result;
      } catch (error) {
        failure = signal.aborted ? (signal.reason?.name === "TimeoutError" ? "timeout" : "revoked") :
          error instanceof HostError ? error.code : "upstream";
        throw error;
      } finally {
        if (tokens) report(tokens.inputTokens + tokens.outputTokens);
        if (dir) await appendUsage(dir, { at: new Date(start).toISOString(), pluginId, nodeId, thread, callId, errorCode: failure, role: "plugin",
          model: capability === "speech.asr" ? "hub/asr" : "hub/tts", attempt: 1, outcome: ok ? "ok" : "error",
          latencyMs: clock().at - start, ...tokens });
      }
    });
  }

  function bind(pluginId: string, nodeId: string | null = null): PluginAI {
    function model(input: StructuredInput, caller?: AbortSignal): Promise<HostJson>;
    function model(input: ModelInput, caller?: AbortSignal, onChunk?: (chunk: string) => void): Promise<string>;
    async function model(input: ModelInput, caller?: AbortSignal, onChunk?: (chunk: string) => void): Promise<HostJson> {
      if (!validModelInput(input) || input.stream && !onChunk || input.schema && onChunk)
        throw new HostError("invalid_input", "invalid");
      const { chain, prompt, instructions, schema } = input;
      return run(pluginId, nodeId, "model", caller, input.thread, async (signal, callId, report) => {
        const output = schema && outputValidator(schema);
        const systemPrompt = output ? [instructions, "Return only JSON matching this JSON Schema: " + output.json].filter(Boolean).join("\n") : instructions;
        const ref = chain === "main" ? deps.mainModel : deps.taskModel;
        const client = deps.models();
        const selected = client.getModel(ref.provider, ref.modelId);
        if (!selected) throw new HostError("model_unavailable", "unavailable");
        const messages = input.messages ?? [{ role: "user" as const, content: prompt! }];
        let modelError: HostErrorCode | undefined;
        const request = tagRequest(messages.map(m => m.role === "user"
          ? { role: "user", content: m.content, timestamp: clock().at }
          : { role: "assistant", content: [{ type: "text", text: m.content }], timestamp: clock().at,
            api: selected.api, provider: selected.provider, model: selected.id, stopReason: "stop",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
          { conversation: chain, conversationId: callId, pluginId, callId, nodeId, thread: input.thread,
            reportUsage: line => {
              modelError = line.errorCode;
              report(totalInput(line) + (line.outputTokens ?? 0));
            }, role: "plugin", defaultThinking: deps.thinking[chain] ?? "off" });
        const events = client.streamSimple(selected, { ...request, systemPrompt }, { signal, maxRetries: 0, disableContinuation: true });
        let text = "";
        for await (const event of events) {
          if (event.type === "text_delta" && !signal.aborted) onChunk?.(event.delta);
          if (event.type === "done" && event.reason === "stop") text = contentText(event.message.content);
          if (event.type === "error") throw new HostError("model_failed", modelError ?? "upstream");
        }
        if (!text.trim()) throw new HostError("model_failed", "upstream");
        if (!output) return text;
        let value: HostJson;
        try { value = JSON.parse(text); } catch { throw new HostError("structured_invalid_json", "upstream"); }
        if (!output.validate(value)) throw new HostError("structured_schema_mismatch", "upstream");
        return value;
      });
    }

    return {
      model,
      async sync(request, caller, onSnapshot) {
        if (!validSyncInput(request) || (request.op === "subscribe") !== !!onSnapshot) throw new HostError("invalid_input", "invalid");
        const input: SyncInput = JSON.parse(JSON.stringify(request));
        if (!validSyncInput(input)) throw new HostError("invalid_input", "invalid");
        const controller = new AbortController();
        const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
        let latest: SyncSnapshot | undefined;
        let ready = false;
        function send(snapshot: SyncSnapshot) {
          if (signal.aborted || latest && latest.version >= snapshot.version) return;
          latest = snapshot;
          if (ready) {
            try { onSnapshot!(structuredClone(snapshot)); } catch { controller.abort(); }
          }
        }
        // Register before reading, but never deliver before admission commits.
        if (onSnapshot) pending.set(controller, { pluginId, nodeId, capability: "sync", send });
        try {
          const result = await main().commit(async tx => {
            signal.throwIfAborted();
            return syncDocuments(tx, pluginId, input, error => admit(tx, pluginId, nodeId, "sync", error));
          }, context);
          if (!result.snapshot) throw new HostError(result.error, denialCode(result.error));
          if (result.changed) for (const sub of pending.values())
            if (sub.capability === "sync" && sub.pluginId === pluginId) sub.send(result.snapshot);
          if (!onSnapshot) return result.snapshot;
          send(result.snapshot);
          ready = true;
          if (!signal.aborted) onSnapshot(structuredClone(latest!));
          if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
          throw new HostError("cancelled", "revoked");
        } catch (error) {
          throw signal.aborted ? new HostError("cancelled", "revoked") : error instanceof HostError ? error : new HostError("host_failed", "upstream");
        } finally { pending.delete(controller); }
      },
    };
  }

  async function forget(tx: Tx, pluginId: string) {
    await forgetDocuments(tx, pluginId);
    const doc = await policies(tx);
    doc.rows = doc.rows.filter(row => row.pluginId !== pluginId);
  }
  function configure(pluginId: string, dailyTokenLimit: number, dailyCallLimit: number) {
    return main().commit(async tx => {
      const grants = (await deps.applicants(tx)).filter(p => p.id === pluginId).flatMap(p => p.declarations);
      if (!grants.some(g => meteredCapabilities.has(g.capability))) return "unknown";
      const row = await policy(tx, pluginId, clock().date);
      Object.assign(row, { dailyTokenLimit, dailyCallLimit });
      return "ok";
    }, context);
  }
  async function usage() {
    const { date, at } = clock();
    const plugins = await main().commit(async tx => {
      const ids = new Set((await deps.applicants(tx)).filter(p =>
        p.declarations.some(d => meteredCapabilities.has(d.capability))).map(p => p.id));
      const { rows } = await policies(tx);
      return [...ids].map(id => {
        const row = rows.find(r => r.pluginId === id) ?? defaults(id, date);
        return { pluginId: id, dailyTokenLimit: row.dailyTokenLimit, dailyCallLimit: row.dailyCallLimit, date, usedCalls: row.date === date ? row.usedCalls : 0, usedTokens: row.date === date ? row.usedTokens : 0, inputTokens: 0, outputTokens: 0 };
      });
    }, context);
    const byId = new Map(plugins.map(p => [p.pluginId, p]));
    if (dir) for await (const line of usageLines(dir, time.midnight(at), time.midnight(at, 1))) {
      const row = line.pluginId && byId.get(line.pluginId);
      if (row) { row.inputTokens += totalInput(line); row.outputTokens += line.outputTokens ?? 0; }
    }
    return { plugins };
  }
  async function check(plugin: string, node: string | null, capabilities: import("@alter/node-protocol").HostCapability[]) {
    const error = await main().commit(async tx => {
      const applicant = (await deps.applicants(tx)).find(p => p.id === plugin && p.nodeId === node);
      const { at, date } = clock();
      const row = await policy(tx, plugin, date);
      for (const cap of capabilities) {
        const full = meteredCapabilities.has(cap) && (row.usedCalls >= row.dailyCallLimit || row.usedTokens >= row.dailyTokenLimit);
        const reason = await checkGrant(tx, plugin, cap, node, at, applicant, full ? "quota_exceeded" : undefined);
        if (reason) return reason;
      }
    }, context);
    if (error) throw new HostError(error, denialCode(error));
  }
  return { check, bind, runSpeech, usage, configure, abortCalls, forget };
}
