import { checkInput, transfers } from "./messages.ts";
import { AttachmentError, type Scope, type LocalAttachment } from "@alter/plugin-sdk";
import { monoPcm16Header } from "@alter/core/audio";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { deadline, declarations, inProcess, toolOf, type Builtin } from "./runner.ts";
export { discover, type Builtin } from "./runner.ts";
export { parseToolSets } from "./manifest.ts";
import { type AlterApp, HostError, permitsBorrow, isPrivatePluginField, validSyncInput, validModelInput, externalEventTitle, type PluginAI, type ExternalEvent, type PluginNotifications } from "@alter/core";
import { runPollBatch, type PollerState } from "@alter/plugin-sdk/poller";
import { createHash, randomUUID } from "node:crypto";
import { openAudit } from "./audit.ts";
import { containsCredential, withholdCredentials } from "./credentials.ts";
import { createProxy } from "./http.ts";
import { check, fields, matches, record, validateToolInput, type Manifest, type Effect } from "./manifest.ts";
import { createWorkerHost, WorkerReset, type run, type HostCall, type Invoke } from "./process.ts";
import { openStore, freshProgress, type Version } from "./store.ts";

export { PluginError, check, fields, record, type Effect, type Manifest } from "./manifest.ts";
export type { Version } from "./store.ts";
type Host = {
  now?: () => number;
  settings?(id: string, manifest: Manifest): Scope["settings"];
  publish?(id: string, kind: "agenda" | "sources", items: unknown[]): void;
  privateState?: {
    get(key: string): unknown;
    patch(values: Record<string, string | null>): void;
  };
  events?: AlterApp["events"];
  attachments?: AlterApp["attachments"];
  sourceNames?(owner: string): string[];
  restarted?(owner:string):void;
  channel?(owner: string, method: string, args: unknown): Promise<unknown>;
  statusChanged?(owner: string): void;
  check?: AlterApp["pluginAI"]["check"];
  records?: AlterApp["records"];
  authorize?: AlterApp["nodes"]["authorizeStorage"];
  nodes?: {
    list(owner: string): Promise<unknown>;
    call: AlterApp["nodes"]["plugins"]["callService"];
    artifact: AlterApp["nodes"]["plugins"]["readArtifact"];
  };
  enabled?(version: Version): boolean;
  secrets(id: string, names: string[]): Record<string, string>;
  emit(event: ExternalEvent & { author: "external"|"user" }): Promise<void>;
  borrowSource?(id: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  identity?(id: string): string;
  granted?(id: string, capability: string): Promise<boolean>;
  speech?(id: string): {
    transcribe(wav: Buffer, signal: AbortSignal, node: string | null, realtime?: boolean, thread?: string): Promise<string>;
    streamPcm(node: string | null, input: { text: string; style?: string; thread?: string }, signal: AbortSignal,
      write: (chunk: Uint8Array) => Promise<void>): Promise<void>;
  };
  ai?(id: string, node: string | null): PluginAI;
  notifications?(id: string, node: string | null): PluginNotifications;
  notify(id: string, reason: string): Promise<void>;
  changed(): void;
};
export type { Invoke };
export type Caller = { file?: LocalAttachment; setupOnly?: boolean; callId?: string; conversationId?: string; signal?: AbortSignal; write?(chunk: unknown): Promise<void>; borrow?(name: string, args: Record<string, unknown>, effect: Effect, signal: AbortSignal): Promise<unknown> };

// Settings pages, scheduled work and cleanup act for the owner. Everything else that is not a tool only observes.
function nodeEffect(kind: Invoke["kind"], effect: Effect): Effect {
  return ["web", "tasks", "nodeRoutes", "taskEnd"].includes(kind) ? "irreversible" : effect;
}

class InvalidItems extends Error {}
function items(value: unknown) {
  if (!Array.isArray(value) || value.length > 4096) throw new InvalidItems("Invalid poll result");
  return value.map((item: unknown) => {
    if (!record(item) || typeof item.id !== "string" || !item.id || item.id.length > 2048 ||
      typeof item.title !== "string" || !["body", "url", "type", "repo", "publishedAt"].every(k => !(k in item) || typeof item[k] === "string")) {
      throw new InvalidItems("Invalid source item");
    }
    return { id: createHash("sha256").update(item.id).digest("hex"), title: item.title,
      summary: [item.repo, item.type, item.title, item.body, item.url].filter(Boolean).join(" — ").slice(0, 2000) };
  });
}
type Session = {
  secrets: Record<string, string>;
  stop: AbortController; polls: Set<string>; jobs: Set<Promise<unknown>>;
  worker?: ReturnType<typeof createWorkerHost>;
  ready?: Promise<unknown>;
};
export function openRuntime(data: string, host: Host, adapters: { run?: typeof run; proxy?: typeof createProxy; timeZone?: string } = {}) {
  const timeZone = adapters.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const enabled = (version: Version) => host.enabled?.(version) ?? version.status === "enabled";
  const store = openStore(data, timeZone, id => { void stop(id); }, enabled);
  function scope(pluginId: string, m: Manifest, call: Invoke, caller?: Caller): Scope {
    const dataDir = join(store.root, "state", pluginId);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    return { pluginId, setupOnly: caller?.setupOnly, nodeId: call.nodeId ?? null, streams: m.node?.streams, dataDir, timeZone,
      settings: host.settings?.(pluginId, m), callId: caller?.callId ?? randomUUID(), conversationId: caller?.conversationId };
  }
  function protectedValues(owner: string, m: Manifest, secrets: Record<string,string>) {
    const settings = host.settings?.(owner,m);
    return [...Object.values(secrets), ...(m.settings ?? []).flatMap(field => {
      const value = settings?.[field.key];
      return isPrivatePluginField(field) && typeof value === "string" && value ? [value] : [];
    })];
  }
  const auditLog = openAudit(store.root);
  const audit = auditLog.write;
  function failure(plugin: string, method: string, error: unknown, secrets: string[] = []) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    const message = cause instanceof SyntaxError ? "Invalid syntax" : cause instanceof Error ? cause.message : "Unknown failure";
    const clean = (s: string) => containsCredential(s, secrets) ? "[redacted]" :
      s.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@").replace(/(bearer\s+|(?:token|password|secret|authorization|api[-_]?key)["']?\s*[:=]\s*["']?).*/ig, "$1[redacted]").slice(0, 512);
    audit({ plugin, method: clean(method), callId: error instanceof HostError && error.callId || randomUUID(), reason: clean(message) });
  }
  const proxy = (adapters.proxy ?? createProxy)(audit);
  const sessions = new Map<string, Session>();
  const draining = new Map<string, Promise<void>>();
  const timers = new Map<string, NodeJS.Timeout>();
  const scheduled = new Set<string>();
  let closed = false;
  function stop(id: string) {
    scheduled.delete(id);
    clearTimeout(timers.get(id)); timers.delete(id);
    const session = sessions.get(id);
    if (!session) return draining.get(id) ?? Promise.resolve();
    sessions.delete(id);
    const exit = session.worker?.close();
    session.stop.abort();
    const done = Promise.allSettled([...session.jobs, exit]).then(() => { draining.delete(id); });
    draining.set(id, done);
    return done;
  }
  function schedule(id: string) {
    clearTimeout(timers.get(id)); timers.delete(id);
    if (closed) return;
    const version = store.active(id);
    if (!version || !enabled(version)) return;
    const settings = host.settings?.(host.identity?.(id) ?? id, version.manifest);
    if (version.manifest.settings?.some(f => f.required && (settings?.[f.key] === undefined || settings[f.key] === ""))) return;
    const names = version.manifest.secrets.map(s => s.name);
    const configured = host.secrets(id, names);
    if (!names.every(n => Object.hasOwn(configured, n))) return;
    scheduled.add(id);
    const stopping = draining.get(id);
    if (stopping) {
      void stopping.then(() => { if (scheduled.has(id)) schedule(id); });
      return;
    }
    const next = (name: string) => version.sources[name]?.nextPollAt ?? 0;
    const due = version.manifest.sources.filter(s => !version.sources[s.name]?.paused && !sessions.get(id)?.polls.has(s.name))
      .sort((a, b) => next(a.name) - next(b.name))[0];
    if (!due) return;
    const at = next(due.name);
    timers.set(id, setTimeout(() => {
      if (Date.now() >= at && !sessions.get(id)?.polls.has(due.name)) {
        void invoke(id, version.sha, { kind: "sources", name: due.name, args: null }).catch(() => {});
      }
      schedule(id);
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now()))).unref());
  }
  function hostRequests(version: Pick<Version, "manifest" | "sha">, call: Invoke, effect: Effect, signal: AbortSignal,
    secrets: Record<string, string>, caller?: Caller, builtin = false): HostCall {
    const m = version.manifest, id = m.id, sha = version.sha;
    async function storage(node: string | null, cap: "records" | "schedule") {
      if (!host.records || !host.authorize || !m.hostCapabilities?.some(c => c.capability === cap) ||
          await host.authorize(owner, node, cap)) throw new HostError("Storage capability denied", "revoked");
      return host.records;
    }
    const owner = builtin ? id : host.identity?.(id) ?? id;
    const values = protectedValues(owner,m,secrets), names = m.secrets.map(s => s.name);
    let transfer: ReturnType<typeof transfers> | undefined;
    async function request(method: string, p: unknown, rpcSignal: AbortSignal, emit?: (value: unknown) => void | Promise<void>,
      node = call.nodeId ?? null, bound = false): Promise<unknown> {
      signal.throwIfAborted();
      if (method !== "secrets.get") withholdCredentials(p,values);
      if (caller?.setupOnly) check(["publishSources","private.get","private.patch","route.write","log"].includes(method), "Setup only");
      if (method === "publishSources" || method === "publishAgenda") {
        const agenda = method === "publishAgenda";
        checkInput(host.publish && (agenda ? m.agenda : m.dynamicSources) && record(p) && Array.isArray(p.items), "Invalid publication");
        return host.publish(owner, agenda ? "agenda" : "sources", p.items);
      }
      if (method === "private.get" || method === "private.patch") {
        check(host.privateState && record(p), "Private storage unavailable");
        const key = (k: unknown) => {
          check(typeof k === "string" && /^[a-z][a-z0-9_.-]{0,150}$/.test(k) && k !== "enabled", "Invalid state key");
          return owner + "." + k;
        };
        if (method === "private.get") return host.privateState.get(key(p.key)) ?? null;
        check(record(p.values) && Buffer.byteLength(JSON.stringify(p.values)) <= 3 * 1024 * 1024, "Invalid state");
        return host.privateState.patch(Object.fromEntries(Object.entries(p.values).map(([k,v]) => {
          check(v === null || typeof v === "string", "Invalid state value");
          return [key(k),v];
        })));
      }
      if (method.startsWith("channel.")) {
        rpcSignal.throwIfAborted();
        checkInput(m.channel && host.channel && !caller?.setupOnly,"Channel not enabled");
        return host.channel(owner, method, p);
      }
      if (method === "statusChanged") return host.statusChanged?.(owner);
      if (method.startsWith("attachments.")) {
        checkInput(host.attachments && (m.attachments || (m.fileDelivery && caller?.file && method === "attachments.read" &&
          record(p) && p.path === "")), "Attachments undeclared");
        transfer ??= transfers(host.attachments,builtin ? rpcSignal : signal,owner,caller?.file);
        return transfer(method,p,emit);
      }
      if (method === "receivedAttachments") {
        checkInput(m.attachments && host.events?.receivedAttachments && record(p) && p.source === owner &&
          m.eventSources?.includes(owner) && typeof p.ref === "string" && Array.isArray(p.files) &&
          typeof p.rejected === "number" && typeof p.summary === "string", "Invalid attachment delivery");
        checkInput(host.attachments && Number.isSafeInteger(p.rejected) && p.rejected >= 0, "Invalid attachment count");
        for (const file of p.files) {
          checkInput(record(file) && file.source === owner && typeof file.path === "string", "Invalid attachment");
          const saved = await host.attachments.read(file.path);
          checkInput(file.name === basename(file.path) && typeof file.type === "string" && file.size === saved.content.length &&
            file.sha256 === createHash("sha256").update(saved.content).digest("hex"), "Invalid attachment receipt");
        }
        return host.events.receivedAttachments(owner,p.ref,p.files,p.rejected,p.summary);
      }
      if (method === "emit" || method === "watching") {
        if (!record(p) || typeof p.source !== "string" || !(m.eventSources?.includes(p.source) ||
          (m.dynamicSources && host.sourceNames?.(owner).includes(p.source))))
          throw new HostError("Undeclared source. Declare eventSources or publish the dynamic source first.","invalid");
        checkInput(typeof p.ref === "string" && p.ref && typeof p.summary === "string" &&
          typeof p.at === "number" && Number.isFinite(p.at), "Invalid event: expected ref, summary and finite at.");
        const optional = Object.fromEntries(["title","contact","contactName","chatId","text","deliveryKey"]
          .flatMap(k => typeof p[k] === "string" ? [[k,p[k]]] : []));
        const event = { ...optional, source:p.source, ref:p.ref, at:p.at, summary:p.summary,
          kind:typeof p.kind === "string" ? p.kind : "new-message", author:m.channel && p.author === "user" ? "user" as const : "external" as const, untrusted:true as const };
        return method === "emit" ? host.emit(event) : host.events?.watching?.(event);
      }
      if (method === "route.write") {
        check((call.kind === "web" || call.kind === "nodeRoutes") && caller?.write, "No active route");
        return caller.write(p);
      }
      if (method === "secrets.get") {
        fields(p, "name");
        check(typeof p.name === "string", "Invalid secret name");
        audit({ plugin: id, secret: containsCredential(p.name, values) ? "[redacted]" : p.name, caller: call.name });
        check(names.includes(p.name), "Undeclared secret");
        return Object.hasOwn(secrets, p.name) ? secrets[p.name] : undefined;
      }
      if (method.startsWith("records.")) {
        check(record(p), "Invalid record request");
        const store = await storage(node, "records");
        rpcSignal.throwIfAborted();
        if (method === "records.invoke") {
          check(!bound && typeof p.method === "string" && p.method !== "secrets.get" && p.method !== "route.write", "Invalid scoped request");
          const device = store.request(owner, node, "records.bind", p);
          check(typeof device === "string", "Missing record device");
          return request(p.method, p.data, rpcSignal, emit, device, true);
        }
        if (method === "records.create") check(m.records?.some(r => r.kind === p.kind), "Undeclared record kind");
        const patch = method === "records.update" && record(p.patch) ? p.patch : p;
        if (Array.isArray(patch.actions)) for (const a of patch.actions)
          check(record(a) && m.web?.some(r => r.method === "POST" &&
            new RegExp("^" + r.path.replace(/:[a-z][a-z0-9_]*/g, "[A-Za-z0-9_-]+") + "$").test(String(a.route))), "Unknown record action");
        return store.request(owner, node, method, p);
      }
      if (method === "schedule") {
        fields(p, "name key at");
        check(typeof p.name === "string" && typeof p.key === "string" && typeof p.at === "number" &&
          m.tasks?.some(t => t.name === p.name && !t.everyMs), "Unknown task");
        const store = await storage(node, "schedule");
        rpcSignal.throwIfAborted();
        return store.schedule(owner, p.name, p.key, p.at);
      }
      if (method.startsWith("nodes.")) {
        checkInput(host.nodes && m.node?.service?.length, "Node service undeclared");
        if (method === "nodes.list") { fields(p, ""); return host.nodes.list(owner); }
        checkInput(record(p) && typeof p.node === "string", "Invalid node request");
        // The user approved this call for one node. It cannot act on another.
        checkInput(!call.offered || p.node === call.offered.node, "This call is bound to another location");
        if (method === "nodes.artifact") {
          checkInput(typeof p.name === "string", "Invalid artifact name");
          const file = await host.nodes.artifact(p.node, owner, p.name, rpcSignal);
          for (let at = 0; at < file.content.length; at += 262144) {
            rpcSignal.throwIfAborted();
            await emit?.(file.content.subarray(at, at + 262144).toString("base64"));
          }
          return { name: file.name, type: file.type };
        }
        const operation = m.node.service.find(op => op.name === p.operation);
        checkInput(method === "nodes.call" && operation && (p.revision === undefined || typeof p.revision === "string"), "Undeclared node operation");
        // A read tool runs without approval, so it cannot reach a write through its node half.
        checkInput(permitsBorrow(nodeEffect(call.kind, effect), operation.effect), "Node operation exceeds calling effect");
        const { content, isError } = await host.nodes.call(p.node, owner, { operation, revision: call.offered?.revision ?? p.revision, args: p.args ?? null,
          timeoutMs: operation.timeoutMs, signal: rpcSignal });
        for (let at = 0; at < content.length; at += 262144) {
          rpcSignal.throwIfAborted();
          await emit?.(content.slice(at, at + 262144));
        }
        return { isError };
      }
      if (method === "secrets.list") { fields(p, ""); return names; }
      if (method === "http.request") return proxy(m, p, { effect, secrets, signal });
      if (method === "check") {
        fields(p, "capabilities");
        check(host.check && Array.isArray(p.capabilities) && p.capabilities.length <= 16 &&
          p.capabilities.every(cap => m.hostCapabilities?.some(d => d.capability === cap)), "Invalid capabilities");
        return host.check(owner, node, p.capabilities);
      }
      if (method === "granted") {
        fields(p, "capability");
        return !!host.granted && !!m.hostCapabilities?.some(c => c.capability === p.capability) && host.granted(owner, String(p.capability));
      }
      if (method === "speech.asr" || method === "speech.tts") {
        if (!host.speech) throw new HostError("Speech unavailable", "unavailable");
        const speech = host.speech(owner);
        fields(p, method === "speech.asr" ? "wav pcm16 realtime thread recordId from" : "text style thread");
        check(p.thread === undefined || typeof p.thread === "string", "Invalid thread");
        if (method === "speech.asr") {
          if ("recordId" in p) {
            const { wav, next } = (await storage(node, "records")).segment(owner, node, p.recordId, p.from);
            return { text: await speech.transcribe(wav, rpcSignal, node, false, p.thread), next };
          }
          if (typeof p.pcm16 === "string") {
            const pcm = Buffer.from(p.pcm16, "base64");
            check(pcm.length && !(pcm.length % 2) && pcm.toString("base64") === p.pcm16, "Invalid PCM");
            p.wav = Buffer.concat([monoPcm16Header(pcm.length, 16000), pcm]).toString("base64");
          }
          check(typeof p.wav === "string" && (p.realtime === undefined || typeof p.realtime === "boolean"), "Invalid ASR");
          const wav = Buffer.from(p.wav, "base64");
          check(wav.length > 44 && wav.toString("base64") === p.wav, "Invalid audio");
          return speech.transcribe(wav, rpcSignal, node, p.realtime, p.thread);
        }
        check(typeof p.text === "string" && p.text.trim() && p.text.length <= 2000 &&
          (p.style === undefined || typeof p.style === "string" && p.style.length <= 256), "Invalid TTS");
        return speech.streamPcm(node, { text: p.text, style: p.style, thread: p.thread }, rpcSignal, async bytes => {
          for (let offset = 0; offset < bytes.length; offset += 65536) {
            rpcSignal.throwIfAborted();
            await emit?.(Buffer.from(bytes.subarray(offset, offset + 65536)).toString("base64"));
          }
        });
      }
      if (method === "model") {
        check(host.ai && validModelInput(p), "Invalid model request");
        const model = host.ai(owner, node).model;
        return p.schema ? model({ ...p, schema: p.schema }, rpcSignal) : model(p, rpcSignal, p.stream ? emit : undefined);
      }
      if (method === "sync") {
        check(host.ai && validSyncInput(p), "Invalid sync request");
        return host.ai(owner, node).sync(p, rpcSignal, p.op === "subscribe" ? emit : undefined);
      }
      if (method === "notifications.publish" || method === "notifications.end" || method === "notifications.get") {
        fields(p, method !== "notifications.publish" ? "id" : "id title body ongoing expiresAt level actions state expiredTitle");
        check(host.notifications && typeof p.id === "string" && p.id.length && p.id.length <= 256, "Invalid notification");
        const notices = host.notifications(owner, node);
        if (method === "notifications.get") {
          const notice = await notices.get(p.id);
          if (!notice) return;
          const { title, body, ongoing, expiresAt, expiredTitle, level, state, actions, dismissed } = notice;
          return { id: p.id, title, body, ongoing, expiresAt, expiredTitle, level, state, actions, dismissed };
        }
        if (method === "notifications.end") return notices.end(p.id);
        const { title, body, ongoing, expiresAt, level } = p;
        check(typeof title === "string" && title.trim() && title.length <= 256 &&
          (body === undefined || typeof body === "string" && body.length <= 2000) &&
          (ongoing === undefined || typeof ongoing === "boolean") &&
          (expiresAt === undefined || typeof expiresAt === "number" && Number.isSafeInteger(expiresAt)) &&
          (level === undefined || level === "now" || level === "digest" || level === "silent"), "Invalid notification");
        check((p.state === undefined || record(p.state)) &&
          (p.expiredTitle === undefined || typeof p.expiredTitle === "string") &&
          (p.actions === undefined || Array.isArray(p.actions) && p.actions.length <= 12 && p.actions.every(a =>
            record(a) && typeof a.id === "string" && typeof a.label === "string" && node &&
            (a.type === "invoke" && record(a.invoke) && m.node?.tools?.some(t => t.name === (a.invoke as Record<string,unknown>).tool) ||
             a.type === "stream" && record(a.stream) && m.node?.streams?.includes(String(a.stream.streamId))))), "Invalid live notification");
        return notices.publish(p as Parameters<typeof notices.publish>[0]);
      }
      if (method === "borrow") {
        fields(p, "tool args");
        check(typeof p.tool === "string" && m.borrows.includes(p.tool) && record(p.args), "Undeclared or unavailable borrow");
        audit({ plugin: id, borrow: p.tool, caller: call.name });
        check(caller?.borrow || call.kind === "sources" && host.borrowSource, "No broker context");
        return caller?.borrow ? await caller.borrow(p.tool, p.args, effect, signal) : await host.borrowSource!(id, p.tool, p.args, signal);
      }
      if (method === "log") {
        fields(p, "message"); check(typeof p.message === "string", "Invalid log");
        audit({ plugin: id, message: p.message.slice(0, 1024) }); return;
      }
      fields(p, method === "kv.list" ? "" : method === "kv.set" ? "key value" : "key");
      const kv = store.kv.scope(id, sha);
      if (method === "kv.list") return kv.list();
      const key = p.key;
      check(typeof key === "string" && key && key.length <= 256 && !Object.hasOwn(Object.prototype, key), "Invalid KV key");
      if (method === "kv.get") return kv.get(key);
      if (method === "kv.delete") return kv.delete(key);
      check(method === "kv.set" && Object.hasOwn(p, "value"), "Unknown host request");
      kv.set(key, p.value, m.resources.storageKB * 1024);
    }
    return async (method, params, cancel, emit) => {
      try {
        const result = await request(method, structuredClone(params), cancel ? AbortSignal.any([signal, cancel]) : signal, emit);
        signal.throwIfAborted();
        if (method !== "secrets.get") withholdCredentials(result, values);
        return structuredClone(result);
      } catch (error) {
        failure(owner, method, error, values);
        if (error instanceof HostError) throw new HostError(error.message, error.code, error.retryable);
        if (error instanceof AttachmentError) throw new HostError(error.message,"invalid");
        if (method === "attachments.read" && ["ENOENT","ENOTDIR","EACCES","ELOOP"].includes((error as NodeJS.ErrnoException)?.code ?? ""))
          throw new HostError("附件不存在或不在当前工作区。","invalid");
        if (error instanceof Error && ["plugin_disabled", "not_granted", "undeclared"].includes(error.message)) throw new HostError(error.message, "revoked");
        throw error;
      }
    };
  }

  function builtin(spec: Builtin) {
    const { manifest } = spec;
    const runner = inProcess(spec);
    async function invoke(call: Invoke, signal: AbortSignal, caller?: Caller) {
      const id = manifest.id, tool = manifest.tools.find(t => t.name === call.name);
      if (call.kind === "tools") { check(tool, "Unknown tool"); validateToolInput(tool, call.args); }
      const effect = toolOf(call, manifest)?.effect ?? "read";
      const secrets = host.secrets(id, manifest.secrets.map(s => s.name));
      const dispatch = hostRequests({ manifest, sha: "" }, call, effect, signal, secrets, caller, true);
      const result = await runner.invoke(call, dispatch, signal, { ...scope(id, manifest, call, caller), now: host.now })
        .catch(error => { failure(id, call.kind + "." + call.name, error, protectedValues(id,manifest,secrets)); throw error; });
      withholdCredentials(result, protectedValues(id,manifest,secrets));
      if (call.kind === "tools" && tool?.outputSchema) check(matches(tool.outputSchema, result), "Invalid tool output");
      return result;
    }
    return { invoke, close: runner.close };
  }
  async function execute(session: Session, version: Version, call: Invoke, caller?: Caller) {
    const m = version.manifest, id = m.id, sha = version.sha, source = call.kind === "sources";
    const tool = m.tools.find(t => t.name === call.name);
    const spec = m.sources.find(s => s.name === call.name);
    if (source) {
      check(spec, "Unknown source " + JSON.stringify(call.name) + " in plugin " + JSON.stringify(id));
      check(!version.sources[call.name]?.paused, "Source is paused");
    } else if (call.kind === "tools") {
      check(tool, "Unknown tool " + JSON.stringify(call.name) + " in plugin " + JSON.stringify(id));
      validateToolInput(tool, call.args);
    }
    check(!source || !session.polls.has(call.name), "Source poll already in progress");
    const controller = new AbortController();
    const signal = AbortSignal.any([session.stop.signal, controller.signal, ...(caller?.signal ? [caller.signal] : [])]);
    const names = m.secrets.map(s => s.name);
    const secrets = session.secrets;
    const values = protectedValues(host.identity?.(id) ?? id,m,secrets);
    const safeReason = (cause: unknown) => cause instanceof Error && !containsCredential(cause.message, values)
      ? cause.message : "Plugin invocation failed";
    const trip = async (status: "paused" | "quarantined", reason: string) => {
      store.update(id, sha, v => { v.status = status; });
      audit({ plugin: id, decision: status, reason }); host.changed();
      await host.notify(id, reason);
    };
    if (source) session.polls.add(call.name);
    try {
      signal.throwIfAborted();
      let dir: string;
      try { dir = store.directory(sha); }
      catch { await trip("quarantined", "代码包哈希校验失败"); throw new Error("Package integrity failure"); }
      const effect = toolOf(call, m)?.effect ?? "read";
      const dispatch = hostRequests(version, call, effect, signal, secrets, caller);
      async function invokeWorker() {
        withholdCredentials(call, values);
        let result: unknown;
        if (adapters.run) result = await adapters.run(dir, m.resources, call, dispatch, signal, values, names);
        else {
          const pluginId = host.identity?.(id) ?? id;
          if (!session.worker?.available) {
            const restarting = !!session.worker;
            const worker = session.worker = createWorkerHost(dir, m.resources, values, names, m.brain.entry,
              (method, error) => failure(pluginId, method, error, values));
            const init: Invoke = { kind: "init", name: "init", args: null };
            const lifetime = session.stop.signal;
            session.ready = worker.invoke(init, hostRequests(version, init, "read", lifetime, secrets, { setupOnly: caller?.setupOnly }), lifetime,
              scope(pluginId, m, init, { setupOnly: caller?.setupOnly }), declarations(m));
            if (restarting && m.channel) void session.ready.then(() => host.restarted?.(pluginId),()=>{});
          }
          const worker = session.worker;
          await session.ready;
          signal.throwIfAborted();
          if (call.kind !== "init") result = await worker.invoke(call, dispatch, signal, scope(pluginId, m, call, caller), undefined,
            { write: effect !== "read" || call.kind === "fileDelivery", timeoutMs: deadline(call, m) });
        }
        signal.throwIfAborted();
        withholdCredentials(result, values);
        return result;
      }
      if (source) {
        const checkpoint = (state: PollerState) => {
          if (store.isActive(id, sha)) store.update(id, sha, v => { v.sources[call.name] = state; });
        };
        const emit = (ref: string, summary: string, title?: string) => host.emit({
          source: "feed:" + call.name, kind: "new-message", at: Date.now(), author: "external", untrusted: true,
          ref: "feed:" + id + "/" + call.name + "/" + ref, summary, ...(title && { title }),
        });
        const outcome = await runPollBatch(version.sources[call.name] ?? freshProgress(), {
          intervalMs: spec!.minIntervalSeconds * 1000, timeZone, signal, maxInvalid: 3,
          async pull() {
            const result = await invokeWorker();
            return { items: items(result), metadata: result };
          },
          onItem: row => emit(row.id, row.summary, externalEventTitle(call.name, row.title)),
          coalesce: { after: 20, onRemainder: rows => emit("overflow/" + rows[0]!.id, "另外 " + rows.length + " 条更新") },
          checkpoint,
          classifyError: cause => ({ error: safeReason(cause), invalid: cause instanceof InvalidItems }),
        });
        // stop() drains this session before admitting new work; retain acknowledged deliveries on cancellation.
        if (outcome) checkpoint(outcome.state);
        signal.throwIfAborted();
        check(outcome, "Source poll stopped");
        if (outcome.state.paused) await host.notify(id, "消息来源连续 3 次返回无效数据：" + call.name);
        if (outcome.status === "failed") throw new Error(outcome.state.error ?? "Source poll failed");
        return outcome.status === "success" ? outcome.metadata : undefined;
      }
      const result = await invokeWorker();
      signal.throwIfAborted();
      check(call.kind !== "tools" || !tool?.outputSchema || matches(tool.outputSchema, result), "Invalid tool output");
      if (toolOf(call, m) && store.active(id)!.failures) store.update(id, sha, v => { v.failures = 0; });
      return result;
    } catch (cause) {
      const reason = safeReason(cause);
      if (!signal.aborted && !(cause instanceof WorkerReset)) {
        audit({ plugin: id, decision: "failure", reason });
        // An offline device or missing service says nothing about the plugin's own health.
        if (["tools", "callTool"].includes(call.kind) && !(cause instanceof HostError && cause.code === "unavailable")) {
          store.update(id, sha, v => { v.failures++; });
          if (store.active(id)!.failures >= 5) await trip("paused", "工具连续失败 5 次，插件已暂停");
        }
      }
      if (cause instanceof HostError) throw cause;
      throw new Error(reason);
    } finally {
      controller.abort();
      if (source) {
        session.polls.delete(call.name);
        if (scheduled.has(id)) schedule(id);
      }
      if (call.kind !== "init" && call.kind !== "check") host.changed();
    }
  }
  async function invoke(id: string, sha: string, call: Invoke, caller?: Caller): Promise<unknown> {
    const previous = draining.get(id);
    if (previous) await previous;
    check(!closed, "Runtime closed");
    const version = store.active(id);
    check(version && version.sha === sha, "Plugin is not enabled");
    if (caller?.setupOnly) {
      const m = version.manifest;
      const settings = host.settings?.(host.identity?.(id) ?? id,m);
      const incomplete = m.settings?.some(f => f.required && (settings?.[f.key] === undefined || settings[f.key] === "")) ||
        m.secrets.some(s => !host.secrets(id,[s.name])[s.name]);
      check(version.userApproved && (!enabled(version) || incomplete) && ["enabled","disabled"].includes(version.status) &&
        call.kind === "web" && version.manifest.web?.some(r => r.setup && r.name === call.name), "Not a setup route");
      const session: Session = { secrets: {}, stop: new AbortController(), polls: new Set(), jobs: new Set() };
      try { return await execute(session,version,call,caller); }
      finally { session.stop.abort(); await session.worker?.close(); }
    }
    check(enabled(version), "Plugin is not enabled");
    const names = version.manifest.secrets.map(s => s.name);
    const configured = host.secrets(id, names);
    let session = sessions.get(id);
    if (session && names.some(name => session!.secrets[name] !== configured[name])) {
      const reschedule = scheduled.has(id);
      await stop(id);
      if (reschedule && !closed && store.isActive(id, sha)) schedule(id);
      return invoke(id, sha, call, caller);
    }
    session ??= { secrets: { ...configured }, stop: new AbortController(), polls: new Set(), jobs: new Set() };
    sessions.set(id, session);
    const work = execute(session, version, call, caller);
    session.jobs.add(work);
    try { return await work; }
    finally { session.jobs.delete(work); }
  }
  return { store, invoke, schedule, stop, builtin, failure,
    async start() {
      auditLog.start();
      for (const p of store.list()) {
        const version = store.active(p.id);
        if (!p.active || !version || !enabled(version)) continue;
        try { store.directory(p.active); }
        catch {
          store.update(p.id, p.active, v => { v.status = "quarantined"; });
          audit({ plugin: p.id, decision: "quarantined", reason: "Package integrity failure" });
          await host.notify(p.id, "代码包哈希校验失败");
          host.changed();
          continue;
        }
        schedule(p.id);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      auditLog.close();
      for (const id of new Set([...scheduled, ...sessions.keys()])) void stop(id);
      await Promise.all(draining.values());
      store.kv.close();
    },
  };
}
