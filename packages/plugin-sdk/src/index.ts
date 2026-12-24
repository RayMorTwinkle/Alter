import type { NativeNotificationAction, SourceEvent, StreamTarget, HostCapability, HostDeclaration, ModelInput, StructuredInput, SyncInput, SyncSnapshot } from "@alter/node-protocol";
export type { SourceEvent, NativeNotificationAction, HostCapability, HostDeclaration, ModelInput, StructuredInput, SyncInput, SyncSnapshot };
export type Item = { id: string; title: string; url?: string; body?: string; publishedAt?: string; repo?: string; type?: string };
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type HttpRequest = { url: string; method: string; headers?: Record<string,string>; body?: string; secretHeaders?: Record<string,string> };
export type Effect = "read" | "write" | "irreversible";
export type Schema = {
  anyOf?: Schema[]; minLength?:number; maxLength?:number; minimum?:number; maximum?:number;
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  description?: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean;
  items?: Schema; enum?: (string | number | boolean | null)[];
};
export class PluginConfigError extends Error {}
export type PluginField = {
  key: string; label: string; type: "text" | "secret" | "toggle" | "select";
  required: boolean; help: string; options?: string[]; default?: string | boolean;
};
export type WatchWhere = { channel: string; chatId?: string; contact?: string };
export type Message = { id: string; at: number; text: string };
export type LocalAttachment = { name: string; type: string; content: Buffer };
export type AttachmentStore = {
  read(path: string): Promise<LocalAttachment>;
  receive(input: { name: string; type?: string; at?: number; source: string; idempotencyKey?: string;
    bytes: AsyncIterable<Uint8Array> }): Promise<Attachment>;
};
export type Check = { id: string; label: string; ok: boolean; detail?: string;
  code?: { value: string; expiresAt: number };
  action?: { label: string; confirm?: string } & ({ href: string } | { route: string }) };
export type Status = { checks?: Check[]; state: "connecting" | "ok" | "needs-config" | "error"; detail?: string };
export type AgendaEvent = { id: string; title: string; start: number; end: number; allDay: boolean; location?: string; notes?: string };
export type DynamicSource = { id: string; name: string; enabled: boolean; status: { error?: string | null } };
export type FeedEvent = { author?: "user"|"external"; kind?: string; deliveryKey?: string; chatId?: string; contact?: string; contactName?: string; text?: string; source: string; ref: string; at: number; title?: string; summary: string };
export type Manifest = {
  channel?: true; statusHint?: string; guide?: true;
  order?: number; settings?: PluginField[]; skills?: string[]; summary?: string;
  eventSources?: string[]; watchSource?: true; ownMessages?: true; fileDelivery?: true; attachments?: true;
  describe?: boolean; dynamicSources?: boolean; agenda?: boolean; taskEnd?: true;
  /** The plugin decides its tools at runtime through `listTools`. `effect` is the most any of them may do. */
  dynamicTools?: { effect: Effect };
  command?: { name: string; description: string; examples?: Record<string, Record<string, Json>> };
  tasks?: { name: string; everyMs?: number }[];
  records?: RecordKind[];
  apiVersion: 1; id: string; version: string; name: string; description: string;
  tools: { name: string; description: string; effect: Effect; replay?: "safe"; timeoutMs?: number; selector?: { keys: string[]; discriminator: string }; requireAny?: { keys: string[]; message: string }; inputSchema: Schema; outputSchema?: Schema }[];
  sources: { name: string; minIntervalSeconds: number }[];
  hostCapabilities?: HostDeclaration[];
  requires?: string[];
  network?: { host: string; methods: string[]; pathPrefixes: string[] }[];
  secrets: { name: string; purpose: string }[]; borrows: string[];
  brain: { entry: string }; node?: NodeDeclaration; web?: Route[];
  resources?: { memoryMB: number; timeoutMs: number; storageKB: number };
};

// How the generic outputs panel names a kind of record. `fields` lists the raw text fields to show, in order.
export type RecordKind = { kind: string; name: string;
  statuses: { name: string; label: string; failed?: boolean }[]; fields: { name: string; label: string }[] };
export type Route = { publicCallback?: true; setup?: true; name: string; method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; maxBodyBytes?: number };
export type NodePolicy = { name: string; caller: "adapter" | "user"; effect: Effect; allowErroredPlugin?: boolean; errorSuffix?: string; validator?: string };
/** An operation of this plugin's node half, callable through `ctx.nodes`. Declare the same name, effect and
 * `management` on both sides. A management operation also works while the node's backend is off. */
export type NodeOperation = { name: string; effect: Effect; management?: true; timeoutMs?: number };
export type PluginNode = { id: string; name: string; platform: string | null; online: boolean;
  enabled: boolean; state: "off" | "connecting" | "ok" | "error"; detail?: string; revision: string; capabilities: Json };
/** One tool from `listTools`. `inputSchema` can be any JSON Schema object. The host adds a `node` property to it. */
export type OfferedTool = {
  name: string; description: string; effect: Effect; inputSchema: JsonObject; replay?: "safe"; timeoutMs?: number;
  /** Argument values that make a call a read, such as `{ action: ["list"] }`. Every listed argument must match. */
  readWhen?: Record<string, (string | number | boolean)[]>;
  /** Sets up a computer. Only the main session can call it, it must name a node, and that node's backend may be off. */
  management?: true;
};
/** The tools of one place. A null node is the Brain itself. Copy `revision` from the node the tools were read from. */
export type ToolSet = { node: string | null; revision?: string; tools: OfferedTool[] };
/** The host settles where a call runs before it is approved. `ctx.nodes` then reaches that node and revision only. */
export type OfferedCall = { name: string; args: Record<string, Json>; node: string | null; revision?: string };
export type NodeDeclaration = {
  service?: NodeOperation[];
  sources?: { name: string; sourceId: string; bypassDisabled?: boolean }[];
  tools?: NodePolicy[];
  routes?: Route[];
  streams?: string[];
};
export type HostFailure = { code: "quota" | "revoked" | "unavailable" | "invalid" | "timeout" | "upstream"; retryable: boolean; message: string };
export type Notice = { id: string; title: string; body?: string; ongoing?: boolean; expiresAt?: number; expiredTitle?: string;
  level?: "now" | "digest" | "silent"; state?: JsonObject; actions?: NativeNotificationAction[] };
export type JsonObject = Record<string, Json>;
export type RouteRequest = { origin?: string; params: Record<string,string>; query: Record<string,string>; body: Json };
export type RouteReply = { status: number; body: Json } | { status: number; contentType: string; body: AsyncIterable<Uint8Array> };
export type NodeContext = Context & { readonly nodeId: string; stream: { target(id: string): StreamTarget } };
export type RecordAction = { name: string; label: string; route: string };
export type RecordInput = { id: string; kind: string; thread?: string; at?: number; status: string;
  meta?: JsonObject; raw?: JsonObject; actions?: RecordAction[] };
export type PluginRecord = RecordInput & { pluginId: string; nodeId: string | null; at: number; bytes: number;
  chunks: number; complete: boolean; expired: boolean; meta: JsonObject; raw: JsonObject; actions: RecordAction[] };
export type RecordPatch = Partial<Pick<RecordInput, "meta" | "raw" | "status" | "actions">>;
export type ChannelMessage = { id: string; text: string; attachments?: Attachment[]; at?: number; chatId?: string; contact?: string;
  reply?: { taskId?: string; notificationId?: string; heartbeatId?: string } };
export type ChannelApproval = { id: string; taskId: string; capability: string; tool: string; arguments: unknown; expiresAt: number;
  title?: string; commandLine?: string; onceOnly?: true; choices?: ApprovalDecision[];
  preview?: { path: string; fromLastValid?: boolean; diff: string };
  statement?: { tool: string; target?: string; purpose?: string; isNew: boolean }[] };
export type ApprovalSnapshot = { pending: ChannelApproval[]; answered: Record<string, ApprovalDecision> };
type ChannelTask = { brief: string; startedAt?: number; endedAt?: number; source: "plugin"|"heartbeat"|"scheduled"|"user";
  status: "queued"|"running"|"completed"|"failed"|"interrupted"|"cancelled" };
export type ChannelNotice = { id: string; title: string; body?: string; kind: string; taskId?: string; heartbeatId?: string;
  heartbeatAt?: number; askFeedback?: boolean; feedback?: "useful"|"useless"; url?: string;
  details?: { taskId?: string; task?: ChannelTask; inspection?: { at?: number; conclusion?: string; counts?: Record<string, number>;
    followups: ChannelTask[]; otherFollowups?: number; exploration?: ChannelTask } } };
export type Channel = {
  submit(message: ChannelMessage): Promise<{ error?: string }>;
  answer(requestId: string, decision: ApprovalDecision): Promise<boolean>;
  feedback(id: string, feedback: "useful"|"useless"): Promise<ChannelNotice | null>;
  delivery(id: string, status: "delivered"|"unconfirmed", at?: number): Promise<void>;
};
export type Context = {
  channel: Channel;
  readonly setupOnly: boolean;
  readonly callId: string;
  /** The session a tool call belongs to, stable across its calls. */
  readonly conversationId: string | null;
  readonly dataDir: string;
  readonly timeZone: string;
  readonly settings: Readonly<Record<string,string | boolean>>;
  now(): number;
  publishSources(items: DynamicSource[]): Promise<void>;
  publishAgenda(items: AgendaEvent[]): Promise<void>;
  readonly attachments: AttachmentStore;
  watching(event: FeedEvent): Promise<boolean>;
  receivedAttachments(source: string, ref: string, files: Attachment[], rejected: number, summary: string): Promise<void>;
  /** Ask the host to run `check` and `listTools` again. */
  statusChanged(): Promise<void>;
  emit(event: FeedEvent): Promise<void>;
  privateState: {
    get(key: string): Promise<string | null>;
    patch(values: Record<string, string | null>): Promise<void>;
  };
  records: {
    create(input: RecordInput): Promise<PluginRecord>;
    get(id: string): Promise<PluginRecord | null>;
    update(id: string, patch: RecordPatch): Promise<PluginRecord>;
    append(id: string, index: number, bytes: Uint8Array, last: boolean, format: "pcm48" | "binary"): Promise<PluginRecord>;
    list(query: { kind?: string; status?: string; before?: number }): Promise<Omit<PluginRecord, "raw">[]>;
    delete(id: string): Promise<void>;
  };
  forRecord(id: string): Promise<NodeContext>;
  schedule(name: string, key: string, at: number): Promise<void>;
  nodes: {
    /** Nodes running this plugin's node half. An offline node keeps its last report. */
    list(): Promise<PluginNode[]>;
    /** Pass the `revision` the operation was chosen from. The node refuses it once its capabilities have changed.
     * A failed write whose message says 结果未确认 may have taken effect, so verify before trying again. */
    call(input: { node: string; operation: string; revision?: string; args?: Json }, signal?: AbortSignal):
      Promise<{ content: string; isError: boolean }>;
    /** Reads a file from the node half's output directory, by the relative name the node half returned. */
    artifact(input: { node: string; name: string }, signal?: AbortSignal): Promise<LocalAttachment>;
  };
  readonly pluginId: string;
  readonly nodeId: string | null;
  readonly signal: AbortSignal;
  check(capabilities: HostCapability[]): Promise<void>;
  granted(capability: HostCapability): Promise<boolean>;
  speech: {
    asr(input: { recordId: string; from: number; thread?: string }, signal?: AbortSignal): Promise<{ text: string; next: number }>;
    asr(input: { pcm16: Uint8Array; realtime?: boolean; thread?: string }, signal?: AbortSignal): Promise<string>;
    asr(input: { wav: Uint8Array; realtime?: boolean; thread?: string }, signal?: AbortSignal): Promise<string>;
    tts(input: { text: string; style?: string; thread?: string }, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  };
  model(input: StructuredInput, signal?: AbortSignal): Promise<Json>;
  model(input: ModelInput, signal?: AbortSignal, onChunk?: (chunk: string) => void): Promise<string>;
  sync(input: SyncInput, signal?: AbortSignal, onSnapshot?: (snapshot: SyncSnapshot) => void): Promise<SyncSnapshot>;
  notifications: {
    get(id: string): Promise<(Notice & { dismissed?: boolean }) | undefined>;
    publish(item: Notice): Promise<void>;
    end(id: string): Promise<void>;
  };
  secrets: { get(name: string): Promise<string | undefined>; list(): Promise<string[]> };
  http: { request(input: HttpRequest): Promise<{ status: number; body: string }> };
  kv: { get(key: string): Promise<Json>; set(key: string, value: Json): Promise<void>; delete(key: string): Promise<void>; list(): Promise<string[]> };
  borrow(tool: string, args: Record<string,Json>): Promise<Json>; log(message: string): Promise<void>;
};
export type Plugin = {
  channel?: {
    notifications(snapshot: ChannelNotice[], ctx: Context): Promise<void>;
    approvals(snapshot: ApprovalSnapshot, ctx: Context): Promise<void>;
  };
  watchSource?: {
    authorize(where: WatchWhere, ctx: Context): Promise<void>;
    poll(input: { where: WatchWhere; since: number; until: number }, ctx: Context): Promise<FeedEvent[]>;
  };
  ownMessages?(input: { since: number; until: number }, ctx: Context): Promise<Message[]>;
  fileDelivery?(input: { file: LocalAttachment; recipient?: string; taskId?: string }, ctx: Context): Promise<void>;
  check?(ctx: Context, probe?: boolean): Status | Promise<Status>;
  describe?(input: { tool: string; arguments: Record<string, Json>; node?: string | null; revision?: string }, ctx: Context): Json | undefined | Promise<Json | undefined>;
  tasks?: Record<string, (input: { key: string }, ctx: Context) => Promise<void>>;
  nodeSources?: Record<string, (input: { event: SourceEvent; receivedAt: number }, ctx: NodeContext) => Promise<"consume" | "triage">>;
  nodeRoutes?: Record<string, (input: RouteRequest, ctx: NodeContext) => Promise<RouteReply>>;
  web?: Record<string, (input: RouteRequest, ctx: Context) => Promise<RouteReply>>;
  validators?: Record<string, (output: string) => boolean>;
  init?(ctx: Context): void | Promise<void>;
  close?(): void | Promise<void>;
  tools?: Record<string,(args: Record<string,Json>, ctx: Context) => Json | Promise<Json>>;
  /** Runs at startup, whenever a node half connects, disconnects or reports a change, and after `ctx.statusChanged()`. */
  listTools?(input: { nodes: PluginNode[] }, ctx: Context): Promise<ToolSet[]>;
  callTool?(call: OfferedCall, ctx: Context): Promise<Json>;
  /** A task finished. Release whatever the plugin kept for its session. */
  taskEnd?(input: { conversationId: string }, ctx: Context): Promise<void>;
  sources?: Record<string,(ctx: Context) => Item[] | Promise<Item[]>>;
};
export const definePlugin = (create: () => Plugin) => create;

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(s: string) {
  return s.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (whole, key: string) => {
    if (key[0] !== "#") return entities[key.toLowerCase()] ?? whole;
    const n = key[1]?.toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  });
}
export function plain(s: string, limit = 500) {
  return decode(s.replace(/<[^<>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(0, limit);
}
export function link(s: string, base?: string) {
  try {
    const url = new URL(s, base);
    if (s && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* optional article link */ }
  return "";
}

export function parseFeed(xml: string, base: string): (Item & { url: string })[] {
  const tokens = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([\w.:-]+)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>|([^<]+)/gy;
  const stack: string[] = [];
  const items: (Item & { url: string })[] = [];
  let root = "", depth = 0, key = "", value = "";
  let fields: Record<string, string> = {};
  const invalid = () => new Error("Invalid RSS or Atom feed");
  const localName = (s: string) => s.split(":").at(-1)!.toLowerCase();
  let pos = 0;
  while (pos < xml.length) {
    const m = tokens.exec(xml);
    if (!m) throw invalid();
    pos = tokens.lastIndex;
    if (m[1] !== undefined || m[5] !== undefined) {
      const chunk = m[1] ?? decode(m[5]!);
      if (key) value += chunk;
      if (!stack.length && chunk.trim()) throw invalid();
      continue;
    }
    if (!m[3]) continue;
    const tag = localName(m[3]);
    if (!m[2]) {
      if (!stack.length) {
        if (root || !["feed", "rss"].includes(tag)) throw invalid();
        root = tag;
      }
      stack.push(m[3]);
      if (!depth && ((root === "feed" && stack.length === 2 && tag === "entry") ||
          (root === "rss" && stack.length === 3 && localName(stack[1]!) === "channel" && tag === "item"))) {
        depth = stack.length;
        fields = Object.create(null);
      } else if (depth && stack.length === depth + 1) {
        key = tag;
        value = "";
        if (tag === "link" && root === "feed") {
          const attrs = Object.fromEntries([...m[4]!.matchAll(/\s([\w:-]+)\s*=\s*(["'])(.*?)\2/gs)].map(a => [a[1], decode(a[3]!)]));
          if ((!attrs.rel || attrs.rel === "alternate") && attrs.href) fields.href = attrs.href;
        }
      } else if (key) value += " ";
      if (!m[4]?.endsWith("/")) continue;
    }
    if (stack.at(-1) !== m[3]) throw invalid();
    if (depth && stack.length === depth + 1) { fields[key] = value.trim(); key = ""; }
    if (depth && stack.length === depth) {
      const url = link(fields.href || fields.link || "", base);
      const id = fields.guid || fields.id || url;
      const body = plain(fields.summary || fields.description || fields.content || fields.encoded || "");
      const publishedAt = fields.pubdate || fields.published || fields.updated;
      if (id) items.push({ id, title: plain(fields.title || body || id, 240), url, ...(body && { body }), ...(publishedAt && { publishedAt }) });
      depth = 0;
    }
    stack.pop();
  }
  if (!root || stack.length) throw invalid();
  return items;
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
function atPath(data: unknown, path: string) {
  for (const key of path ? path.split(".") : []) {
    if (!record(data) || !Object.hasOwn(data, key)) return;
    data = data[key];
  }
  return data;
}
export function jsonItems(data: unknown, params: { url: string; itemsPath: string; idField: string; titleField: string; urlField: string; bodyField?: string }): (Item & { url: string })[] {
  const rows = atPath(data, params.itemsPath);
  if (!Array.isArray(rows)) throw new Error("itemsPath must select an array");
  return rows.map((row: unknown) => {
    const id = atPath(row, params.idField), title = atPath(row, params.titleField), url = atPath(row, params.urlField);
    const body = params.bodyField && atPath(row, params.bodyField);
    if ((typeof id !== "number" && typeof id !== "string") || !String(id) || typeof title !== "string" || typeof url !== "string") {
      throw new Error("Invalid JSON item field mapping");
    }
    return { id: String(id), title: plain(title, 240), url: link(url, params.url), ...(typeof body === "string" && { body: plain(body) }) };
  });
}
export function githubItems(rows: unknown): (Item & { url: string })[] {
  if (!Array.isArray(rows)) throw new Error("Invalid GitHub notifications");
  return rows.map((row: unknown) => {
    if (!record(row) || typeof row.id !== "string" || !record(row.repository) || !record(row.subject)) throw new Error("Invalid GitHub notification");
    const { full_name: repo } = row.repository;
    const { title, type, url: apiUrl } = row.subject;
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo) || typeof type !== "string" || typeof title !== "string") {
      throw new Error("Invalid GitHub notification subject");
    }
    const path = typeof apiUrl === "string" && apiUrl.startsWith("https://api.github.com/repos/" + repo + "/")
      ? apiUrl.slice(("https://api.github.com/repos/" + repo + "/").length) : "";
    const resource = /^(issues|pulls|discussions|commits|releases)\/([\w-]+)$/.exec(path);
    const html = "https://github.com/" + repo;
    const suffix = resource?.[1] === "releases" ? "/releases" :
      resource ? "/" + ({ pulls: "pull", commits: "commit" }[resource[1]!] ?? resource[1]) + "/" + resource[2] : "";
    return { id: row.id, repo, type, title: plain(title, 240), url: html + suffix };
  });
}


// Shared by both runners. The transport owns authentication and cancellation.
export type Transport = (method: string, data: unknown, signal?: AbortSignal,
  emit?: (event: unknown) => void) => Promise<unknown>;

export type Scope = { setupOnly?: boolean; callId?: string; conversationId?: string; dataDir?: string; timeZone?: string; now?: () => number;
  settings?: Record<string,string | boolean>; pluginId: string; nodeId: string | null; streams?: string[] };

export function createContext(scope: Scope, signal: AbortSignal, transport: Transport): Context {
  let activeCalls = 0;
  const waiting: (() => void)[] = [];
  async function rpc<T>(method: string, data: unknown, cancel?: AbortSignal, emit?: (event: unknown) => void): Promise<T> {
    signal.throwIfAborted();
    const active = cancel ? AbortSignal.any([signal, cancel]) : signal;
    if (activeCalls < 8) activeCalls++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      active.throwIfAborted();
      return await transport(method, data, active, emit) as T;
    } finally {
      const next = waiting.shift();
      if (next) next(); else activeCalls--;
    }
  }
  const { nodeId, pluginId } = scope;
  async function readFile(method: string, input: unknown, cancel?: AbortSignal): Promise<LocalAttachment> {
    const chunks: Buffer[] = [];
    const meta = await rpc<{ name: string; type: string }>(method, input, cancel, data => chunks.push(Buffer.from(String(data), "base64")));
    return { ...meta, content: Buffer.concat(chunks) };
  }
  const ctx: Context = {
    pluginId, nodeId, signal, setupOnly: !!scope.setupOnly, callId: scope.callId ?? crypto.randomUUID(), conversationId: scope.conversationId ?? null,
    dataDir: scope.dataDir ?? "", timeZone: scope.timeZone ?? "UTC", now: scope.now ?? Date.now,
    settings: Object.freeze({ ...scope.settings }),
    publishSources: items => rpc("publishSources", { items }),
    publishAgenda: items => rpc("publishAgenda", { items }),
    channel: {
      submit: message => rpc("channel.submit", message),
      answer: (requestId, decision) => rpc("channel.answer", { requestId, decision }),
      feedback: (id, feedback) => rpc("channel.feedback", { id, feedback }),
      delivery: (id, status, at) => rpc("channel.delivery", { id, status, at }),
    },
    statusChanged: () => rpc("statusChanged", {}),
    watching: event => rpc("watching", event),
    receivedAttachments: (source,ref,files,rejected,summary) => rpc("receivedAttachments",{source,ref,files,rejected,summary}),
    attachments: {
      read: path => readFile("attachments.read", { path }),
      async receive({ bytes, ...meta }) {
        const id = await rpc<string>("attachments.open", meta);
        try {
          const frame = Buffer.allocUnsafe(262144);
          let used = 0, size = 0;
          const flush = () => rpc("attachments.write", { id, data: frame.toString("base64",0,used) });
          for await (const chunk of bytes) {
            if ((size += chunk.length) > maxAttachmentBytes) throw new AttachmentTooLarge();
            for (let offset = 0; offset < chunk.length;) {
              const n = Math.min(frame.length-used,chunk.length-offset);
              frame.set(chunk.subarray(offset,offset+n),used);
              offset += n;
              used += n;
              if (used === frame.length) { await flush(); used = 0; }
            }
          }
          if (used) await flush();
          return await rpc<Attachment>("attachments.end", { id });
        } catch (error) {
          await rpc("attachments.cancel", { id }).catch(() => {});
          throw error;
        }
      },
    },
    emit: event => rpc("emit", event),
    privateState: { get: key => rpc("private.get", { key }), patch: values => rpc("private.patch", { values }) },
    records: {
      create: input => rpc("records.create", input), get: id => rpc("records.get", { id }),
      update: (id, patch) => rpc("records.update", { id, patch }),
      list: query => rpc("records.list", query), delete: id => rpc("records.delete", { id }),
      append: (id, index, bytes, last, format) => rpc("records.append", { id, index, data: Buffer.from(bytes).toString("base64"), last, format }),
    },
    async forRecord(id) {
      const bound = await rpc<string>("records.bind", { id });
      return createContext({ ...scope, nodeId: bound }, signal, (method, data, cancel, emit) =>
        rpc("records.invoke", { id, method, data }, cancel, emit)) as NodeContext;
    },
    schedule: (name, key, at) => rpc("schedule", { name, key, at }),
    nodes: {
      list: () => rpc("nodes.list", {}),
      async call(input, cancel) {
        const parts: string[] = [];
        const { isError } = await rpc<{ isError: boolean }>("nodes.call", input, cancel, part => parts.push(String(part)));
        return { content: parts.join(""), isError };
      },
      artifact: (input, cancel) => readFile("nodes.artifact", input, cancel),
    },
    check: capabilities => rpc("check", { capabilities }),
    granted: capability => rpc("granted", { capability }),
    model: ((input: ModelInput, cancel?: AbortSignal, chunk?: (text: string) => void) =>
      rpc("model", chunk ? { ...input, stream: true } : input, cancel,
        chunk && (value => chunk(String(value))))) as Context["model"],
    sync: (input, cancel, snapshot) => rpc("sync", input, cancel, snapshot && (v => snapshot(v as SyncSnapshot))),
    speech: {
      asr: ((input: { wav?: Uint8Array; pcm16?: Uint8Array }, cancel?: AbortSignal) =>
        rpc("speech.asr", input.wav ? { ...input, wav: Buffer.from(input.wav).toString("base64") } :
          input.pcm16 ? { ...input, pcm16: Buffer.from(input.pcm16).toString("base64") } : input, cancel)) as Context["speech"]["asr"],
      async *tts(input, cancel) {
        const stop = new AbortController();
        const queue: Uint8Array[] = [];
        let done = false, failure: unknown, wake: (() => void) | undefined;
        const active = cancel ? AbortSignal.any([cancel, stop.signal]) : stop.signal;
        const work = rpc("speech.tts", input, active, value => {
          if (queue.length >= 64) {
            failure = Object.assign(new Error("Slow speech consumer"), { code: "unavailable", retryable: false });
            stop.abort();
            return;
          }
          queue.push(Buffer.from(String(value), "base64"));
          wake?.();
        }).catch(error => { failure ??= error; }).finally(() => { done = true; wake?.(); });
        try {
          while (!done || queue.length) {
            if (failure) throw failure;
            if (queue.length) yield queue.shift()!;
            else await new Promise<void>(resolve => { wake = resolve; });
          }
          if (failure) throw failure;
        } finally { stop.abort(); await work; }
      },
    },
    notifications: {
      publish: item => rpc("notifications.publish", item),
      get: async id => (await rpc<Notice | null>("notifications.get", { id })) ?? undefined,
      end: id => rpc("notifications.end", { id }),
    },
    secrets: {
      get: async name => (await rpc<string | null>("secrets.get", { name })) ?? undefined,
      list: () => rpc("secrets.list", {}),
    },
    http: { request: request => rpc("http.request", request) },
    kv: {
      get: key => rpc("kv.get", { key }), set: (key, value) => rpc("kv.set", { key, value }),
      delete: key => rpc("kv.delete", { key }), list: () => rpc("kv.list", {}),
    },
    borrow: (tool, args) => rpc("borrow", { tool, args }),
    log: message => rpc("log", { message }),
  };
  if (nodeId) Object.assign(ctx, { stream: { target(streamId: string) {
    if (!scope.streams?.includes(streamId)) throw Object.assign(new Error("Undeclared stream"), { code: "invalid", retryable: false });
    return { nodeId, pluginId, streamId };
  } } });
  return Object.freeze(ctx);
}

/** Drain the handler before releasing its invocation and host grants. */
export async function sendRoute(reply: RouteReply, transport: Transport, signal: AbortSignal) {
  if (!("contentType" in reply)) return reply;
  for await (const bytes of reply.body) {
    signal.throwIfAborted();
    for (let i = 0; i < bytes.length; i += 65536)
      await transport("route.write", { status: reply.status, contentType: reply.contentType,
        data: Buffer.from(bytes.subarray(i, i + 65536)).toString("base64") }, signal);
  }
  return { status: reply.status, body: null };
}

export function externalEventTitle(sourceName: string, itemTitle?: string) {
  const title = itemTitle?.replace(/\s+/g, " ").trim();
  if (!title) return undefined;
  const display = `${sourceName} · ${title}`;
  const limit = 200;
  return display.length <= limit ? display : display.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export const maxAttachmentBytes = 25 * 1024 * 1024;
export class AttachmentError extends Error {}
export class AttachmentTooLarge extends AttachmentError {
  constructor() { super("文件超过 25 MB，未接收。"); }
}

export type Attachment = { path: string; name: string; type: string; size: number; sha256: string; source: string };
export function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

export function textResult(text: string, source?: string) {
  return { type: "tool-text", text, ...(source && { source }) };
}

export const messageKinds = ["watchSource", "ownMessages", "fileDelivery", "listTools", "callTool", "taskEnd"];
// Both runners dispatch these handlers identically. An empty path is reserved for the current delivery.
export async function dispatchMessage(plugin: Plugin, kind: string, name: string, input: unknown, ctx: Context) {
  const args = input as { where: WatchWhere; since: number; until: number; taskId?: string; recipient?: string };
  if (kind === "watchSource") return name === "authorize"
    ? plugin.watchSource!.authorize(args.where,ctx) : plugin.watchSource!.poll(args,ctx);
  if (kind === "ownMessages") return plugin.ownMessages!(args,ctx);
  if (kind === "listTools") return plugin.listTools!(input as { nodes: PluginNode[] },ctx);
  if (kind === "callTool") return plugin.callTool!(input as OfferedCall,ctx);
  if (kind === "taskEnd") return plugin.taskEnd!(input as { conversationId: string },ctx);
  return plugin.fileDelivery!({ file: await ctx.attachments.read(""), recipient: args.recipient, taskId: args.taskId },ctx);
}

export function validateHandlers(plugin: Plugin, expected: Record<string,string[]>) {
  for (const [key,names] of Object.entries(expected)) {
    const group = key === "handlers" ? plugin : plugin[key as keyof Plugin] ?? {};
    if ((key !== "handlers" && Object.keys(group).length !== names.length) ||
        names.some(n => !Object.hasOwn(group,n) || typeof Reflect.get(group,n) !== "function"))
      throw Error("Manifest mismatch: " + key);
  }
}

export const choices = ["once", "capability", "always", "deny"] as const;

export type ApprovalDecision = typeof choices[number] | "window";

export const isApprovalDecision = (value: unknown): value is ApprovalDecision =>
  value === "window" || choices.some(choice => choice === value);

export function parseApprovalDecision(value: unknown) {
  return isApprovalDecision(value) ? value : undefined;
}

export function selectorIssue(rule: NonNullable<Manifest["tools"][number]["selector"]>, args: object) {
  const keys = rule.keys.filter(k => Object.hasOwn(args,k));
  if (keys.length !== 1) return "provide exactly one of " + rule.keys.map(k => JSON.stringify(k)).join(" or ");
  if (Reflect.get(args,rule.discriminator) !== undefined && Reflect.get(args,rule.discriminator) !== keys[0])
    return JSON.stringify(rule.discriminator) + " must match the supplied " + JSON.stringify(keys[0]);
}
export function alterOriginFromRedirect(redirectUri: string | undefined) {
  if (!redirectUri) return;
  const url = URL.parse(redirectUri);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  if (/^(?:localhost\.?|.*\.localhost\.?|127\.|0\.0\.0\.0$|\[::(?:1)?\]$)/.test(url.hostname)) return;
  return url.origin;
}
