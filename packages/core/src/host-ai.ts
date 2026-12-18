import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import { contentText } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { validAgentInput, validModelInput, validSyncInput, type AgentInput, type AgentResult, type HostJson,
  type ModelInput, type StructuredInput, type SyncInput, type SyncSnapshot } from "@alter/node-protocol";
import type { inputClock } from "./clock.ts";
import type { calendarTime } from "./calendar-time.ts";
import { checkGrant, meteredCapabilities, type Applicant, type SpeechCapability } from "./host-grants.ts";
import { forgetDocuments, syncDocuments } from "./host-sync.ts";
import { tagRequest } from "./models.ts";
import { nodeCapability } from "./node-plugins.ts";
import { context, conversationDoc, ROOT_CONVERSATION_ID, type Conversation, type ConversationId,
  type Harness, type ModelThinkingLevel, type ModelRef, type ToolRegistration, type Tx } from "./runtime.ts";
import { Ledger, TaskIdentity, Tasks } from "./state.ts";
import type { createDispatcher, createTaskCancellation } from "./tasks.ts";
import { appendUsage, totalInput, usageLines } from "./usage.ts";

export type PluginAI = {
  model(input: StructuredInput, signal?: AbortSignal): Promise<HostJson>;
  model(input: ModelInput, signal?: AbortSignal, onChunk?: (chunk: string) => void): Promise<string>;
  sync(input: SyncInput, signal?: AbortSignal, onSnapshot?: (snapshot: SyncSnapshot) => void): Promise<SyncSnapshot>;
  agent(input: AgentInput, signal?: AbortSignal): Promise<AgentResult>;
};
type Policy = { pluginId: string; dailyLimit: number; extraTools: string[]; date: string; used: number };
const Policies = conversationDoc<{ rows: Policy[] }>("plugin-ai", () => ({ rows: [] }));
const policies = (tx: Tx) => tx.doc(Policies, ROOT_CONVERSATION_ID);
const defaults = (pluginId: string, date: string): Policy => ({ pluginId, date, dailyLimit: 100, extraTools: [], used: 0 });

export class HostAIError extends Error {}
export function publicAIError(error: unknown) {
  return error instanceof HostAIError ? error.message : "host_failed";
}

function outputValidator(schema: Record<string, unknown>) {
  try {
    const json = JSON.stringify(schema);
    if (Buffer.byteLength(json) > 16384) throw Error();
    // No asynchronous validation, remote resolution, coercion or ignored keywords.
    const validate = new Ajv({ strict: true, strictRequired: false, ownProperties: true, logger: false }).compile(JSON.parse(json));
    if ("$async" in validate) throw Error();
    return { json, validate };
  } catch { throw new HostAIError("invalid_schema"); }
}

export function createHostAI(deps: {
  main(): Conversation; harness(): Harness; models(): Models; mainModel: ModelRef; taskModel: ModelRef;
  clock: ReturnType<typeof inputClock>; time: ReturnType<typeof calendarTime>; dir?: string;
  thinking: { main?: ModelThinkingLevel; task?: ModelThinkingLevel };
  applicants(tx: Tx): Promise<Applicant[]>;
  tools(): { tool: ToolRegistration; capability: string }[];
  dispatch: ReturnType<typeof createDispatcher>; cancel: ReturnType<typeof createTaskCancellation>["cancel"];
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
    if (row.date !== date) Object.assign(row, { date, used: 0 });
    return row;
  }

  async function admit(tx: Tx, pluginId: string, nodeId: string | null, capability: "model" | "sync" | "agent" | SpeechCapability, taskId?: string, unavailable?: string) {
    const { date, at } = clock();
    const applicant = (await deps.applicants(tx)).find(p => p.id === pluginId && p.nodeId === nodeId);
    const row = applicant && await policy(tx, pluginId, date);
    const usage = row && { date, used: row.used, dailyLimit: row.dailyLimit, ...(taskId && { taskId }) };
    const error = await checkGrant(tx, pluginId, capability, nodeId, at, applicant,
      row && row.used >= row.dailyLimit ? "quota_exceeded" : unavailable, usage);
    if (error || !row) return { error: error ?? "plugin_disabled" } as const;
    row.used++;
    return { extraTools: [...row.extraTools] } as const;
  }

  async function nextTurn(id: ConversationId) {
    const error = await main().commit(async tx => {
      const { taskId, agent } = await tx.doc(TaskIdentity, id);
      if (!agent || (await tx.doc(Tasks, main().id)).byId[taskId]?.status !== "running") return "cancelled";
      if (agent.prepaid) { delete agent.prepaid; return; }
      const result = await admit(tx, agent.pluginId, agent.nodeId, "agent", taskId);
      if (result.error) {
        await deps.cancel(tx, taskId, clock().at);
        (await tx.doc(Tasks, main().id)).byId[taskId]!.failure = result.error;
      }
      return result.error;
    }, context);
    if (error) throw new HostAIError(error);
  }

  async function run<T>(pluginId: string, nodeId: string | null, capability: "model" | SpeechCapability,
    caller: AbortSignal | undefined, invoke: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000), ...(caller ? [caller] : [])]);
    pending.set(controller, { pluginId, nodeId, capability });
    try {
      signal.throwIfAborted();
      const permit = await main().commit(tx => admit(tx, pluginId, nodeId, capability), context);
      if (permit.error) throw new HostAIError(permit.error);
      signal.throwIfAborted();
      const result = await invoke(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      const reason = signal.aborted ? "cancelled" : publicAIError(error);
      controller.abort();
      throw new HostAIError(reason);
    } finally { pending.delete(controller); }
  }

  function runSpeech<T>(pluginId: string, nodeId: string | null, capability: SpeechCapability, caller: AbortSignal,
    invoke: (signal: AbortSignal, report: (inputTokens: number, outputTokens: number) => void) => Promise<T>) {
    return run(pluginId, nodeId, capability, caller, async signal => {
      const start = clock().at;
      let tokens: { inputTokens: number; outputTokens: number } | undefined, ok = false;
      try {
        const result = await invoke(signal, (inputTokens, outputTokens) => { tokens = { inputTokens, outputTokens }; });
        ok = true;
        return result;
      } finally {
        if (dir) await appendUsage(dir, { at: new Date(start).toISOString(), pluginId, role: "plugin",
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
        throw new HostAIError("invalid_input");
      const { chain, prompt, instructions, schema } = input;
      return run(pluginId, nodeId, "model", caller, async signal => {
        const output = schema && outputValidator(schema);
        const systemPrompt = output ? [instructions, "Return only JSON matching this JSON Schema: " + output.json].filter(Boolean).join("\n") : instructions;
        const ref = chain === "main" ? deps.mainModel : deps.taskModel;
        const client = deps.models();
        const selected = client.getModel(ref.provider, ref.modelId);
        if (!selected) throw new HostAIError("model_unavailable");
        const request = tagRequest([{ role: "user", content: prompt, timestamp: clock().at }],
          { conversation: chain, conversationId: randomUUID(), pluginId, role: "plugin", defaultThinking: deps.thinking[chain] ?? "off" });
        const events = client.streamSimple(selected, { ...request, systemPrompt }, { signal, maxRetries: 0, disableContinuation: true });
        let text = "";
        for await (const event of events) {
          if (event.type === "text_delta" && !signal.aborted) onChunk?.(event.delta);
          if (event.type === "done" && event.reason === "stop") text = contentText(event.message.content);
          if (event.type === "error") throw new HostAIError("model_failed");
        }
        if (!text.trim()) throw new HostAIError("model_failed");
        if (!output) return text;
        let value: HostJson;
        try { value = JSON.parse(text); } catch { throw new HostAIError("structured_invalid_json"); }
        if (!output.validate(value)) throw new HostAIError("structured_schema_mismatch");
        return value;
      });
    }

    return {
      model,
      async sync(request, caller, onSnapshot) {
        if (!validSyncInput(request) || (request.op === "subscribe") !== !!onSnapshot) throw new HostAIError("invalid_input");
        const input: SyncInput = JSON.parse(JSON.stringify(request));
        if (!validSyncInput(input)) throw new HostAIError("invalid_input");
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
            return syncDocuments(tx, pluginId, input, async error =>
              (await admit(tx, pluginId, nodeId, "sync", undefined, error)).error);
          }, context);
          if (!result.snapshot) throw new HostAIError(result.error);
          if (result.changed) for (const sub of pending.values())
            if (sub.capability === "sync" && sub.pluginId === pluginId) sub.send(result.snapshot);
          if (!onSnapshot) return result.snapshot;
          send(result.snapshot);
          ready = true;
          if (!signal.aborted) onSnapshot(structuredClone(latest!));
          if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
          throw new HostAIError("cancelled");
        } catch (error) {
          throw new HostAIError(signal.aborted ? "cancelled" : publicAIError(error));
        } finally { pending.delete(controller); }
      },
      async agent(input, signal) {
        if (!validAgentInput(input)) throw new HostAIError("invalid_input");
        const { brief } = input;
        const taskId = "task-" + randomUUID();
        const result = await main().commit(async tx => {
          signal?.throwIfAborted();
          const permit = await admit(tx, pluginId, nodeId, "agent", taskId);
          if (!permit.extraTools) return { error: permit.error };
          const own = nodeId ? nodeCapability(nodeId, pluginId) : pluginId;
          const tools = input.tools === "none" ? [] : deps.tools().filter(t => t.capability === own || permit.extraTools.includes(t.tool.name)).map(t => t.tool);
          await deps.dispatch(tx, main().id, taskId, { brief, context: "fresh", permission: "auto", exactUserMessage: true,
            triggerSource: "plugin", agent: { pluginId, nodeId, tools } });
          return { worker: (await tx.doc(Tasks, main().id)).byId[taskId]!.worker };
        }, context);
        if (!result.worker) throw new HostAIError(result.error);
        const cancel = () => { void main().commit(tx => deps.cancel(tx, taskId, clock().at), context).catch(() => {}); };
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
        try {
          await deps.harness().waitForTask(result.worker, context);
          const task = (await deps.harness().snapshot(Tasks, main().id, context))?.byId[taskId];
          if (task?.failure === "quota_exceeded") throw new HostAIError("quota_exceeded");
          if (task?.status !== "completed") throw new HostAIError(task?.status === "cancelled" ? "cancelled" : "agent_failed");
          const ledger = await deps.harness().snapshot(Ledger, main().id, context);
          const entry = ledger?.entries.find(e => e.taskId === taskId);
          if (!entry) throw new HostAIError("agent_failed");
          return { taskId, summary: entry.summary };
        } finally { signal?.removeEventListener("abort", cancel); }
      },
    };
  }

  async function cancelTasks(tx: Tx, pluginId: string) {
    for (const [id, task] of Object.entries((await tx.doc(Tasks, main().id)).byId))
      if (task.pluginId === pluginId && task.status === "running") await deps.cancel(tx, id, clock().at);
  }
  async function forget(tx: Tx, pluginId: string) {
    await cancelTasks(tx, pluginId);
    await forgetDocuments(tx, pluginId);
    const doc = await policies(tx);
    doc.rows = doc.rows.filter(row => row.pluginId !== pluginId);
  }
  function configure(pluginId: string, dailyLimit: number, extraTools: string[]) {
    return main().commit(async tx => {
      const grants = (await deps.applicants(tx)).filter(p => p.id === pluginId).flatMap(p => p.declarations);
      if (!grants.some(g => meteredCapabilities.has(g.capability))) return "unknown";
      const available = new Set(deps.tools().map(t => t.tool.name));
      if (extraTools.length && (!grants.some(g => g.capability === "agent") || extraTools.some(t => !available.has(t)))) return "invalid";
      const row = await policy(tx, pluginId, clock().date);
      if (row.extraTools.some(t => !extraTools.includes(t))) await cancelTasks(tx, pluginId);
      Object.assign(row, { dailyLimit, extraTools: [...extraTools] });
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
        return { ...row, extraTools: [...row.extraTools], date, used: row.date === date ? row.used : 0, inputTokens: 0, outputTokens: 0 };
      });
    }, context);
    const byId = new Map(plugins.map(p => [p.pluginId, p]));
    if (dir) for await (const line of usageLines(dir, time.midnight(at), time.midnight(at, 1))) {
      const row = line.pluginId && byId.get(line.pluginId);
      if (row) { row.inputTokens += totalInput(line); row.outputTokens += line.outputTokens ?? 0; }
    }
    return { plugins, availableTools: deps.tools().map(t => t.tool.name) };
  }
  return { bind, runSpeech, nextTurn, usage, configure, cancelTasks, abortCalls, forget };
}
