import { emptyPhoneAction, phoneActions, type PhoneOperation, type PhoneResource } from "@alter/plugin-phone/types";
import type { PluginAIPolicy, PluginAIUsage, PluginGrant, PluginGrants, PluginGrantLedger, StreamTarget } from "./types.ts";
import type { PhoneRecording, PhoneRecordingInfo, PhoneSms, PhoneCall, PhoneContact, ContactQuery, PhoneReceipt, PhoneSendSms, PhonePage, PhoneQuery, SmsQuery } from "./types.ts";
import type { GatewayAdminUser, GatewayInfo, GatewayInvite, GatewayMode, GatewayPlan, GatewaySettings, GatewayUser, GatewayUserPatch, GatewayModel, GatewayUsage, BrowserDetection, BrowserPatch } from "./types.ts";
import type { Node, CreatedNode, HarnessId, NativeSession, DebugPrompt, DebugSchedule, DebugTrace, DebugTracePage, DebugTraceQuery, SettingsChange } from "./types.ts";
import type { Action } from "./store.ts";
import type { CapabilityTools, CatalogItem, ModelPool, ModelProvider, HistoryKind, HistoryPage, SkillDetail, SkillHistoryEntry, SkillSummary } from "./types.ts";
import type { AdapterCreate, AdapterPatch, AdapterPreset, AdapterPresetCreate, AdapterView, Agenda, AlwaysAllowedCapabilities, ApprovalDecision, ApprovalStats, ExtPluginView, FeedbackAnswer, FeedbackQuestion, FeedbackStats, FeedbackView, FeishuGuide, FeishuPairing, Funnel, HeartbeatView, ModelCapabilities, ModelOverrides, MemoryChange, MemoryPatch, MemoryView, PluginPatch, PluginView, ServiceFlag, ServiceState, Settings, SettingsHistoryEntry, SettingsPatch, Snapshot, SourceCreate, SourceCreateResult, SourcePatch, SourcePreview, SourcePreviewResult, SourceTemplate, SourceView, Stats, StatsRange, TranscriptItem, UsageRow, SessionsOverview, SessionTranscript } from "./types.ts";

import { clearCache, readCache, writeCache } from "./cache.ts";

export class Unauthorized extends Error {}

// Pages remount on every visit and each request crosses a slow link, so the last GET answer per path paints a revisit at once
// while the page fetches again behind it.
const lastAnswer = new Map<string, unknown>();
export const peek = <T,>(path: string) => (lastAnswer.get(path) ?? readCache<T>(path)) as T | undefined;

async function request<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const response = await fetch(path, {
    method: init?.method ?? (init?.body === undefined ? "GET" : "POST"),
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: "same-origin",
  });
  if (response.status === 401) { clearCache(); throw new Unauthorized(); }
  if (!response.ok) {
    // HTTP/2 has no status text and proxies answer with HTML, so the status code is the last resort.
    const error = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(error.error || response.statusText || `HTTP ${response.status}`);
  }
  const text = await response.text();
  const value = (text ? JSON.parse(text) : undefined) as T;
  if (!init?.method && init?.body === undefined) { lastAnswer.set(path, value); writeCache(path, value); }
  return value;
}

export function nodeStreamUrl({ nodeId, pluginId, streamId }: StreamTarget) {
  const url = new URL(`/api/nodes/${encodeURIComponent(nodeId)}/streams/${encodeURIComponent(pluginId)}/${encodeURIComponent(streamId)}`, location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

function invokeNodePluginTool(id: string, pluginId: string, tool: string, args: Record<string, unknown> = {}) {
  return request<{ output: string; attachmentIds: string[] }>(`/api/nodes/${encodeURIComponent(id)}/plugins/${encodeURIComponent(pluginId)}/tools/${encodeURIComponent(tool)}`, { body: args });
}

async function phonePage<T>(id: string, resource: PhoneResource, query: SmsQuery): Promise<PhonePage<T>> {
  const { output } = await invokeNodePluginTool(id, "phone", "phone_" + resource, query);
  return JSON.parse(output);
}

async function phoneAction(id: string, op: PhoneOperation, args: Record<string, unknown> = {}): Promise<PhoneReceipt> {
  const { output } = await invokeNodePluginTool(id, "phone", phoneActions[op], args);
  return { status: emptyPhoneAction(op) ? "ok" : "submitted", message: output };
}

export const gatewayApi = {
  login: (username: string, password: string) => request<GatewayUser>("/gateway/login", { body: { username, password } }),
  logout: () => { clearCache(); return request<void>("/gateway/logout", { body: {} }); },
  register: (username: string, password: string, invite: string) =>
    request<GatewayUser>("/gateway/register", { body: invite ? { username, password, invite } : { username, password } }),
  me: () => request<GatewayUser>("/gateway/me"),
  info: () => request<GatewayInfo>("/gateway/info"),
  setup: (code: string, username: string, password: string) => request<GatewayUser>("/gateway/setup", { body: { code, username, password } }),
  mode: () => request<{ mode: GatewayMode }>("/gateway/admin/mode"),
  setMode: (mode: GatewayMode) => request<{ mode: GatewayMode }>("/gateway/admin/mode", { method: "PUT", body: mode === "multi" ? { mode, acceptDisclaimer: true } : { mode } }),
  model: () => request<GatewayModel>("/gateway/me/model"),
  saveModel: (input: { baseUrl: string; apiKey: string; model: string }) => request<GatewayModel>("/gateway/me/model", { method: "PUT", body: input }),
  removeModel: () => request<GatewayModel>("/gateway/me/model", { method: "DELETE", body: {} }),
  usage: () => request<GatewayUsage>("/gateway/admin/usage"),
  pairingCode: (purpose?: "brain") => request<{ code: string; expiresAt: number }>("/gateway/pairing-codes", { body: purpose ? { purpose } : {} }),
  users: () => request<GatewayAdminUser[]>("/gateway/admin/users"),
  updateUser: (id: string, patch: GatewayUserPatch) => request<GatewayAdminUser>(`/gateway/admin/users/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  restartUser: (id: string) => request<void>(`/gateway/admin/users/${encodeURIComponent(id)}/restart`, { body: {} }),
  settings: () => request<GatewaySettings>("/gateway/admin/settings"),
  saveSettings: (patch: Partial<GatewaySettings>) => request<GatewaySettings>("/gateway/admin/settings", { method: "PATCH", body: patch }),
  plans: () => request<GatewayPlan[]>("/gateway/admin/plans"),
  createPlan: (plan: Omit<GatewayPlan, "id">) => request<GatewayPlan>("/gateway/admin/plans", { body: plan }),
  updatePlan: (id: string, plan: Omit<GatewayPlan, "id">) => request<GatewayPlan>(`/gateway/admin/plans/${encodeURIComponent(id)}`, { method: "PATCH", body: plan }),
  deletePlan: (id: string) => request<void>(`/gateway/admin/plans/${encodeURIComponent(id)}`, { method: "DELETE", body: {} }),
  invites: () => request<GatewayInvite[]>("/gateway/admin/invites"),
  createInvite: (days?: number, code?: string, maxUses?: number) => request<GatewayInvite>("/gateway/admin/invites", { body: { days, code, maxUses } }),
  revokeInvite: (code: string) => request<void>(`/gateway/admin/invites/${encodeURIComponent(code)}`, { method: "DELETE", body: {} }),
};

export const api = {
  phoneRecordings: (nodeId: string, callId?: string) => request<PhoneRecordingInfo[]>(
    "/api/phone/recordings?" + new URLSearchParams({ nodeId, ...(callId && { callId }) }), { method: "GET" }),
  phoneRecording: (id: string) => request<PhoneRecording>(`/api/phone/recordings/${encodeURIComponent(id)}`, { method: "GET" }),
  phoneRecordingAudio: (id: string) => `/api/phone/recordings/${encodeURIComponent(id)}/audio`,
  retryPhoneRecording: (id: string) => request<{ ok: true }>(`/api/phone/recordings/${encodeURIComponent(id)}/retry`, { body: {} }),
  deletePhoneRecording: (id: string) => request<{ ok: true }>(`/api/phone/recordings/${encodeURIComponent(id)}`, { method: "DELETE", body: {} }),
  phoneSms: (id: string, query: SmsQuery = {}) => phonePage<PhoneSms>(id, "sms", query),
  phoneContacts: (id: string, query: ContactQuery = {}) => phonePage<PhoneContact>(id, "contacts", query),
  phoneCalls: (id: string, query: PhoneQuery = {}) => phonePage<PhoneCall>(id, "calls", query),
  phoneSendSms: (id: string, { body, ...rest }: PhoneSendSms) => phoneAction(id, "sms", { ...rest, text: body }),
  phoneDial: (id: string, input: { number: string }) => phoneAction(id, "call", input),
  phoneAnswer: (id: string) => phoneAction(id, "answer"),
  phoneSilence: (id: string) => phoneAction(id, "silence"),
  phoneHangup: (id: string) => phoneAction(id, "hangup"),
  invokeNodePluginTool,
  nodes: () => request<Node[]>("/api/nodes"),
  nodeSettings: (id: string, body: SettingsChange) => request<{ ok: true }>(`/api/nodes/${encodeURIComponent(id)}/settings`, { body }),
  nodeBrowser: (id: string) => request<BrowserDetection>(`/api/nodes/${encodeURIComponent(id)}/browser`),
  setNodeBrowser: (id: string, patch: BrowserPatch) => request<BrowserDetection>(`/api/nodes/${encodeURIComponent(id)}/browser`, { method: "PUT", body: patch }),
  installNodeBrowser: (id: string) => request<BrowserDetection>(`/api/nodes/${encodeURIComponent(id)}/browser/install`, { body: {} }),
  openNodeBrowserExtension: (id: string, browser?: string) =>
    request<BrowserDetection & { message?: string }>(`/api/nodes/${encodeURIComponent(id)}/browser/open-extension`, { body: browser ? { browser } : {} }),
  nodeSessions: (id: string, harness: HarnessId, cwd?: string) =>
    request<NativeSession[]>(`/api/nodes/${encodeURIComponent(id)}/sessions?${new URLSearchParams({ harness, ...(cwd && { cwd }) })}`),
  createNode: (name: string) => request<CreatedNode>("/api/nodes", { body: { name } }),
  deleteNode: (id: string) => request<void>(`/api/nodes/${encodeURIComponent(id)}`, { method: "DELETE", body: {} }),
  debugTraces: (query: DebugTraceQuery = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return request<DebugTracePage>(`/api/debug/traces?${params}`);
  },
  debugTrace: (id: number) => request<DebugTrace>(`/api/debug/traces/${id}`),
  debugPrompt: (hash: string) => request<DebugPrompt>(`/api/debug/prompts/${encodeURIComponent(hash)}`),
  debugSchedule: () => request<DebugSchedule>("/api/debug/schedule"),
  login: (password: string) => request<void>("/api/login", { body: { password } }),
  logout: () => { clearCache(); return request<void>("/api/logout", { method: "POST", body: {} }); },
  state: () => request<Snapshot>("/api/state"),
  history: <K extends HistoryKind>(kind: K, before?: string, limit?: number) => {
    const query = new URLSearchParams();
    if (before !== undefined) query.set("before", before);
    if (limit !== undefined) query.set("limit", String(limit));
    return request<HistoryPage<K>>(`/api/history/${kind}${query.size ? `?${query}` : ""}`);
  },
  send: (text: string, notificationId?: string) => request<{ id: string }>("/api/messages", { body: { text, ...(notificationId && { notificationId }) } }),
  upload: async (file: File, text: string) => {
    const query = new URLSearchParams({ name: file.name, ...(file.type && { type: file.type }), ...(text && { text }) });
    const response = await fetch(`/api/attachments?${query}`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file, credentials: "same-origin",
    });
    if (response.status === 401) throw new Unauthorized();
    if (!response.ok) throw new Error((await response.json().catch(() => ({ error: response.statusText }))).error ?? response.statusText);
    return response.json() as Promise<{ id: string }>;
  },
  answer: (id: string, decision: ApprovalDecision, note?: string) =>
    request<void>(`/api/permissions/${encodeURIComponent(id)}`, { body: note ? { decision, note } : { decision } }),
  stop: () => request<void>("/api/stop", { method: "POST", body: {} }),
  transcript: (taskId: string) =>
    request<{ items: TranscriptItem[] }>(`/api/tasks/${encodeURIComponent(taskId)}/transcript`),
  sessions: (refresh = false) => request<SessionsOverview>(`/api/sessions${refresh ? "?refresh=1" : ""}`),
  sessionTranscript: (key: string, since?: number) =>
    request<SessionTranscript>(`/api/sessions/${encodeURIComponent(key)}/transcript${since ? `?since=${since}` : ""}`),
  setSessionManaged: (key: string, managed: boolean) => request<{ managed: boolean }>(`/api/sessions/${encodeURIComponent(key)}/managed`, { body: { managed } }),
  sendToSession: (key: string, text: string) => request<{ taskId: string }>(`/api/sessions/${encodeURIComponent(key)}/messages`, { body: { text } }),
  sendToTask: (taskId: string, text: string) => request<{ taskId: string }>(`/api/tasks/${encodeURIComponent(taskId)}/messages`, { body: { text } }),
  usage: () => request<UsageRow[]>("/api/usage"),
  cancelWatch: (id: string) => request<void>(`/api/watches/${encodeURIComponent(id)}`, { method: "DELETE" }),
  pauseSchedule: (id: string, paused: boolean) => request<void>(`/api/schedules/${encodeURIComponent(id)}`, { method: "PATCH", body: { paused } }),
  deleteSchedule: (id: string) => request<void>(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" }),
  adapters: () => request<AdapterView[]>("/api/adapters"),
  adapterPresets: () => request<AdapterPreset[]>("/api/adapters/presets"),
  createAdapterFromPreset: (id: string, input: AdapterPresetCreate) => request<AdapterView>(`/api/adapters/presets/${encodeURIComponent(id)}`, { body: input }),
  createAdapter: (input: AdapterCreate) => request<AdapterView>("/api/adapters", { body: input }),
  updateAdapter: (id: string, patch: AdapterPatch) => request<AdapterView>(`/api/adapters/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  refreshAdapter: (id: string) => request<AdapterView>(`/api/adapters/${encodeURIComponent(id)}/refresh`, { body: {} }),
  deleteAdapter: (id: string) => request<void>(`/api/adapters/${encodeURIComponent(id)}`, { method: "DELETE", body: {} }),
  pluginAIUsage: () => request<PluginAIUsage>("/api/plugin-grants/usage"),
  setPluginAIPolicy: (body: PluginAIPolicy) => request<PluginAIPolicy>("/api/plugin-grants/usage", { body }),
  pluginGrants: () => request<PluginGrants[]>("/api/plugin-grants"),
  setPluginGrant: (body: PluginGrant) => request<PluginGrant>("/api/plugin-grants", { body }),
  pluginGrantLedger: (before?: number, limit = 50) =>
    request<PluginGrantLedger>(`/api/plugin-grants/ledger?limit=${limit}` + (before === undefined ? "" : "&before=" + before)),
  plugins: () => request<PluginView[]>("/api/plugins"),
  catalog: () => request<CatalogItem[]>("/api/catalog"),
  capabilityTools: () => request<CapabilityTools[]>("/api/capabilities/tools"),
  updatePlugin: (id: string, patch: PluginPatch) => request<PluginView>(`/api/plugins/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  checkPlugin: (id: string) => request<PluginView>(`/api/plugins/${encodeURIComponent(id)}/check`, { body: {} }),
  feishuGuide: () => request<FeishuGuide>("/api/plugins/feishu/guide"),
  sources: () => request<SourceView[]>("/api/sources"),
  sourceTemplates: () => request<SourceTemplate[]>("/api/sources/templates"),
  previewSource: (spec: SourcePreview) => request<SourcePreviewResult>("/api/sources/preview", { body: spec }),
  createSource: (spec: SourceCreate) => request<SourceCreateResult>("/api/sources", { body: spec }),
  updateSource: (id: string, patch: SourcePatch) => request<SourceView>(`/api/sources/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  deleteSource: (id: string) => request<void>(`/api/sources/${encodeURIComponent(id)}`, { method: "DELETE" }),
  feedback: () => request<FeedbackView>("/api/feedback"),
  feedbackStats: () => request<FeedbackStats>("/api/feedback/stats"),
  answerFeedback: (id: string, answer: FeedbackAnswer) => request<void>(`/api/feedback/${encodeURIComponent(id)}/answer`, { body: answer }),
  skipFeedback: (id: string) => request<void>(`/api/feedback/${encodeURIComponent(id)}/skip`, { body: {} }),
  moreFeedback: () => request<FeedbackQuestion[]>("/api/feedback/more", { body: {} }),
  undoFeedbackChange: (id: string) => request<void>(`/api/feedback/changes/${encodeURIComponent(id)}/undo`, { body: {} }),
  extPlugins: () => request<ExtPluginView[]>("/api/ext-plugins"),
  extPluginAction: (id: string, action: "approve" | "reject" | "rollback" | "disable" | "enable", body: Record<string, string> = {}) =>
    request<void>(`/api/ext-plugins/${encodeURIComponent(id)}/${action}`, { body }),
  deleteExtPlugin: (id: string) => request<void>(`/api/ext-plugins/${encodeURIComponent(id)}`, { method: "DELETE" }),
  models: () => request<ModelCapabilities[]>("/api/models"),
  updateModel: (id: string, overrides: ModelOverrides) =>
    request<ModelCapabilities>("/api/models/" + encodeURIComponent(id), { method: "PUT", body: overrides }),
  modelPool: () => request<ModelPool>("/api/model-pool"),
  addProvider: (input: { name: string; baseUrl: string; apiKey: string }) => request<ModelProvider>("/api/model-pool/providers", { body: input }),
  updateProvider: (id: string, input: { name?: string; baseUrl?: string; apiKey?: string }) =>
    request<ModelProvider>("/api/model-pool/providers/" + encodeURIComponent(id), { method: "PATCH", body: input }),
  deleteProvider: (id: string) => request<void>("/api/model-pool/providers/" + encodeURIComponent(id), { method: "DELETE" }),
  refreshProvider: (id: string) => request<ModelProvider>("/api/model-pool/providers/" + encodeURIComponent(id) + "/refresh", { body: {} }),
  addPoolModel: (provider: string, id: string) =>
    request<ModelProvider>("/api/model-pool/providers/" + encodeURIComponent(provider) + "/models", { body: { id } }),
  updatePoolModel: (provider: string, id: string, input: { enabled?: boolean; overrides?: ModelOverrides }) =>
    request<ModelProvider>("/api/model-pool/providers/" + encodeURIComponent(provider) + "/models/" + encodeURIComponent(id), { method: "PATCH", body: input }),
  deletePoolModel: (provider: string, id: string) =>
    request<ModelProvider>("/api/model-pool/providers/" + encodeURIComponent(provider) + "/models/" + encodeURIComponent(id), { method: "DELETE" }),
  testProvider: (provider: string, model?: string) =>
    request<{ ok: true }>("/api/model-pool/providers/" + encodeURIComponent(provider) + "/test", { body: model ? { model } : {} }),
  saveChains: (chains: ModelPool["chains"]) => request<ModelPool["chains"]>("/api/model-pool/chains", { method: "PUT", body: chains }),
  settings: () => request<Settings>("/api/settings"),
  settingsHistory: () => request<{ entries: SettingsHistoryEntry[] }>("/api/settings/history"),
  restoreSettings: (id: string) => request<Settings>(`/api/settings/history/${encodeURIComponent(id)}/restore`, { body: {} }),
  skills: () => request<{ dir: string; skills: SkillSummary[] }>("/api/skills"),
  skill: (name: string) => request<SkillDetail>(`/api/skills/${encodeURIComponent(name)}`),
  skillFile: (name: string, path: string) => request<{ path: string; content: string }>(`/api/skills/${encodeURIComponent(name)}/files/${path.split("/").map(encodeURIComponent).join("/")}`),
  saveSkill: (name: string, content: string) => request<SkillSummary>(`/api/skills/${encodeURIComponent(name)}`, { method: "PUT", body: { content } }),
  saveSkillFile: (name: string, path: string, content: string) => request<unknown>(`/api/skills/${encodeURIComponent(name)}/files/${path.split("/").map(encodeURIComponent).join("/")}`, { method: "PUT", body: { content } }),
  deleteSkillFile: (name: string, path: string) => request<void>(`/api/skills/${encodeURIComponent(name)}/files/${path.split("/").map(encodeURIComponent).join("/")}`, { method: "DELETE" }),
  deleteSkill: (name: string) => request<void>(`/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  copySkill: (name: string) => request<SkillSummary>(`/api/skills/${encodeURIComponent(name)}/copy`, { body: {} }),
  toggleSkill: (name: string, enabled: boolean) => request<SkillSummary>(`/api/skills/${encodeURIComponent(name)}`, { method: "PATCH", body: { enabled } }),
  skillHistory: (name: string) => request<{ entries: SkillHistoryEntry[] }>(`/api/skills/${encodeURIComponent(name)}/history`),
  skillVersion: (name: string, id: string) => request<SkillHistoryEntry & { content: string }>(`/api/skills/${encodeURIComponent(name)}/history/${encodeURIComponent(id)}`),
  restoreSkill: (name: string, id: string) => request<SkillSummary>(`/api/skills/${encodeURIComponent(name)}/restore`, { body: { id } }),
  updateSettings: (patch: SettingsPatch) => request<Settings>("/api/settings", { method: "PATCH", body: patch }),
  service: () => request<ServiceState>("/api/service"),
  alwaysAllowed: () => request<AlwaysAllowedCapabilities>("/api/settings/always-allowed"),
  revokeAlwaysAllowed: (capability: string) =>
    request<AlwaysAllowedCapabilities>("/api/settings/always-allowed/" + encodeURIComponent(capability), { method: "DELETE" }),
  updateService: (patch: Partial<Record<ServiceFlag, boolean>>) => request<ServiceState>("/api/service", { method: "PUT", body: patch }),
  restartService: () => request<void>("/api/service/restart", { body: {} }),
  approvalStats: () => request<ApprovalStats>("/api/approvals/stats"),
  heartbeat: () => request<HeartbeatView>("/api/heartbeat"),
  runHeartbeat: () => request<unknown>("/api/heartbeat/run", { body: {} }),
  heartbeatFeedback: (id: string, feedback: "useful" | "useless") =>
    request<void>(`/api/heartbeat/${encodeURIComponent(id)}/feedback`, { body: { feedback } }),
  stats: (range: StatsRange) => request<Stats>(`/api/stats?range=${range}`),
  calendar: () => request<Agenda>("/api/calendar"),
  feishu: () => request<FeishuPairing>("/api/feishu"),
  disconnectFeishu: () => request<void>("/api/feishu/account/disconnect", { method: "POST", body: {} }),
  memory: () => request<MemoryView>("/api/memory"),
  memoryChanges: () => request<MemoryChange[]>("/api/memory/changes"),
  undoMemoryChange: (id: string) => request<void>(`/api/memory/changes/${encodeURIComponent(id)}/undo`, { body: {} }),
  compact: () => request<{ before?: number; after?: number }>("/api/compact", { body: {} }),
  funnel: (days = 7) => request<Funnel>(`/api/funnel?days=${days}`),
  updateNotification: (id: string, patch: { status?: "read"; feedback?: "useful" | "useless" }) =>
    request<void>(`/api/notifications/${encodeURIComponent(id)}`, { body: patch }),
  updateMemory: (id: string, patch: MemoryPatch) =>
    request<void>(`/api/memory/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  deleteMemory: (id: string) => request<void>(`/api/memory/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

const events = ["snapshot", "timeline", "delta", "tasks", "pending", "ledger", "busy", "calendar", "memory", "notifications", "heartbeat", "schedules", "watches", "ext-plugins", "feedback", "nodes"] as const;

// EventSource retries a dropped stream on its own, but closes for good on an HTTP error (the hub answers 502 while the
// Brain is slow) and stalls after the page sat in the background. So we reopen it ourselves: with backoff after a
// close, and at once when the page comes back or the network returns.
export function connect(dispatch: (action: Action) => void, onUnauthorized: () => void) {
  // Paint the last session at once; the live snapshot replaces it when the stream opens.
  const cached = readCache<Snapshot>("snapshot");
  if (cached) dispatch({ type: "snapshot", snapshot: cached });
  const nodes = peek<Node[]>("/api/nodes");
  if (nodes) dispatch({ type: "nodes", nodes });
  let source: EventSource | null = null, retry: ReturnType<typeof setTimeout> | undefined, delay = 1000, open = false, stopped = false;
  const live = () => {
    if (open) return;
    open = true;
    delay = 1000;
    dispatch({ type: "connection", connection: "open" });
  };
  const reopen = (wait: number) => {
    clearTimeout(retry);
    retry = setTimeout(() => { if (!stopped) start(); }, wait);
  };
  function start() {
    source?.close();
    open = false;
    const current = source = new EventSource("/api/events");
    current.onopen = () => {
      live();
      // Changes made while disconnected are not replayed; a 404 means this server has no calendar.
      api.calendar().then(agenda => dispatch({ type: "agenda", agenda }), () => {});
      api.memory().then(memory => dispatch({ type: "memory", memory }), () => {});
      api.extPlugins().then(extPlugins => dispatch({ type: "extPlugins", extPlugins }), () => {});
      api.feedback().then(feedback => dispatch({ type: "feedback", feedback }), () => {});
      api.nodes().then(nodes => dispatch({ type: "nodes", nodes }), () => {});
    };
    current.onerror = () => {
      if (current !== source) return;
      open = false;
      dispatch({ type: "connection", connection: "lost" });
      // Probe once so an expired session drops to the login screen.
      api.state().catch(error => {
        if (error instanceof Unauthorized) {
          stopped = true;
          current.close();
          onUnauthorized();
        }
      });
      if (current.readyState === EventSource.CLOSED) {
        reopen(delay);
        delay = Math.min(delay * 2, 30_000);
      }
    };
    for (const name of events) {
      current.addEventListener(name, event => {
        live();
        const data = JSON.parse((event as MessageEvent<string>).data);
        switch (name) {
          case "snapshot": writeCache("snapshot", data); return dispatch({ type: "snapshot", snapshot: data });
          case "timeline": return dispatch({ type: "timeline", item: data });
          case "delta": return dispatch({ type: "delta", id: data.id, text: data.text });
          case "tasks": return dispatch({ type: "tasks", tasks: data });
          case "pending": return dispatch({ type: "pending", pending: data });
          case "ledger": return dispatch({ type: "ledger", ledger: data });
          case "busy": return dispatch({ type: "busy", busy: data.busy });
          case "calendar": return dispatch({ type: "agenda", agenda: data });
          case "memory": return dispatch({ type: "memory", memory: data });
          case "notifications": return dispatch({ type: "notifications", notifications: data });
          case "heartbeat": return dispatch({ type: "heartbeat" });
          case "schedules": return dispatch({ type: "schedules", schedules: data });
          case "watches": return dispatch({ type: "watches", watches: data });
          case "ext-plugins": return dispatch({ type: "extPlugins", extPlugins: data });
          case "feedback": return dispatch({ type: "feedback", feedback: data });
          case "nodes": return dispatch({ type: "nodes", nodes: data });
        }
      });
    }
  }
  const wake = () => {
    if (stopped || document.visibilityState !== "visible") return;
    if (!open || source?.readyState !== EventSource.OPEN) { delay = 1000; reopen(0); }
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  start();
  return () => {
    stopped = true;
    clearTimeout(retry);
    source?.close();
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("online", wake);
  };
}
