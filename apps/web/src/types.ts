// Mirrors docs/architecture/web-api.md (v1.30).

import type { HostCapability, HostDeclaration, BrowserDetection as NodeBrowserDetection, Hello, HarnessId, NodeAdapterToolSummary, NodePluginReport, NodeSettings, TaskEnd } from "@alter/node-protocol";

export type { StreamMessage, StreamTarget, NativeNotificationAction } from "@alter/node-protocol";
export type { PhoneRecordingInfo, PhoneRecording, PhoneSms, PhoneCall, PhoneContact, ContactQuery, PhoneOperation, PhoneReceipt, PhoneSendSms, PhoneCategory, PhonePage, PhoneQuery, SmsQuery } from "@alter/plugin-phone/types";
export type { HarnessId, NativeSession, NodeAdapterToolSummary, NodeSettings, SettingGroup, SettingItem, SettingAction, SettingsChange } from "@alter/node-protocol";
export type BrowserDetection = NodeBrowserDetection;
export type BrowserPatch = { backend: "ego" | "off" } | { backend: "existing"; browser: string; extensionToken?: string | null } | { backend: "profile"; browser: string };
export type SettingsHistoryEntry = { id: string; at: number; source: "api" | "bash" | "manual" | "restore" | "migration"; path: string; diff: string; truncated?: boolean };
export type NodeRunner = { node: string; harness: HarnessId; session?: string; reason?: string };
export type Node = Pick<Hello, "name" | "roots" | "harnesses" | "cloud" | "ghVersion" | "capabilities"> & {
  id: string; platform: Hello["platform"] | null; online: boolean; createdAt: number; lastSeen: number | null;
  // Plugins running on the node itself (the HIT plugin on Android), with their tools and state.
  plugins?: (NodePluginReport & { capabilityId?: string })[];
  settings?: NodeSettings;
  settingsAt?: number;
};
export type CreatedNode = {
  id: string; token: string; installCommandPowerShell: string; installCommandUnix: string;
};

export type TimelineItem = {
  id: string;
  kind: "user" | "assistant" | "thinking" | "tool" | "message" | "report" | "permission" | "notice";
  text: string;
  at: number;
  tool?: string;
  args?: string;
  isError?: boolean;
  errorDetail?: string;
  silent?: true;
  reason?: string;
  taskId?: string;
  runner?: NodeRunner;
  status?: "queued";
  model?: string;
  source?: string;
  sourceLabel?: string;
  attachments?: Attachment[];
};

export type Attachment = { name: string; type: string; size: number; sha256: string; source: string; path?: string; url?: string };

export type AlwaysAllowedCapabilities = { capabilities: string[] };
export type ApprovalDecision = "once" | "capability" | "always" | "deny" | "window";
export type HeartbeatSettings = { enabled: boolean; start: string; end: string };
// User overrides from config/user.yaml; null means the Brain's computed cadence applies.
export type HeartbeatCadence = { intervalHours: number | null; frequency: "more" | "default" | "less" | null };
export type ModelOverrides = {
  contextWindow?: number; maxTokens?: number; input?: ("text" | "image")[]; reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | null>>;
};
type ModelCapabilitySource = "provider" | "catalog" | "modelsdev" | "manual" | "default";
export type ModelCapabilities = Omit<Required<ModelOverrides>, "thinkingLevelMap"> & {
  id: string; thinkingLevelMap: NonNullable<ModelOverrides["thinkingLevelMap"]> | null;
  sources: Record<Exclude<keyof ModelOverrides, "input">, ModelCapabilitySource> & { input: ModelCapabilitySource | "learned" };
};
export type PoolModel = { id: string; enabled: boolean; thinkingLocked?: true; capabilities: ModelCapabilities;
  cooldown?: { until: number; durationMs: number; reason: "auth" | "quota" } };
export type ModelProvider = { id: string; name: string; baseUrl: string; readonly: boolean; opaque?: true; key: { set: boolean; last4?: string };
  models: PoolModel[]; fetchedAt?: number; error?: string };
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ChainEntry = { provider: string; model: string; thinking?: ThinkingLevel };
export type ModelPool = { providers: ModelProvider[]; chains: { main: ChainEntry[]; task: ChainEntry[] } };
export type ServiceState = { supported: boolean; autostart: boolean; keepAlive: boolean; preventSleep: boolean; managed: boolean; runtime?: "container"; failedNode?: string };
export type ServiceFlag = "autostart" | "keepAlive" | "preventSleep";
export type Settings = { compactAtTokens: number; approvalModel: "on" | "off"; heartbeat: HeartbeatSettings & Partial<HeartbeatCadence>; workspaceRoot: string;
  config?: { systemPath: string; userPath: string }; configError?: string };
export type SettingsPatch = { compactAtTokens?: number; approvalModel?: Settings["approvalModel"]; heartbeat?: Partial<HeartbeatSettings & HeartbeatCadence>; workspaceRoot?: string };
export type ApprovalStats = { modelAllowed: number; askedUser: number; userApproved: number; userDenied: number };
export type PermissionItem = { tool: string; target: string; purpose: string; isNew: boolean };

export type PermissionRequest = {
  source: "command" | "node" | "tool";
  scope: "command-window" | "lease" | "task" | "main";
  id: string;
  taskId: string;
  audience: "main" | "user";
  capability: string;
  tool: string;
  arguments: unknown;
  reason: string;
  expiresAt: number;
  defaultAt?: number;
  deferred?: true;
  statement?: PermissionItem[];
  choices?: ApprovalDecision[];
  title?: string;
  commandLine?: string;
  // Edits to user.yaml can only be approved once, by the user, after reading the diff.
  onceOnly?: true;
  preview?: { kind: "settings"; path: string; diff: string; fromLastValid?: boolean };
};

export type Task = {
  taskId: string;
  brief: string;
  context: "fork" | "fresh";
  heartbeatAt?: number; heartbeatId?: string;
  pluginId?: string; headline?: string; source?: "plugin" | "heartbeat" | "scheduled" | "user"; // Available from the Brain that writes task headlines.
  originSilent?: true;
  continuedFrom?: string;
  triggerSource?: "scheduled";
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  permission: "restricted" | "auto" | "full";
  allow: string[]; // v1.10 compatibility field. The server sends [].
  runner?: NodeRunner;
  cwd?: string;
  nativeSessionId?: string;
  reportSource?: TaskEnd["reportSource"];
  status: "queued" | "running" | "completed" | "failed" | "interrupted";
  stage?: TaskStage;
  failure?: string;
  conversationId: string;
  createdAt: number;
  endedAt?: number;
  pending: PermissionRequest[];
};

export type ScheduleTrigger =
  | { kind: "at"; at: string }
  | { kind: "every"; minutes: number }
  | { kind: "daily"; time: string; weekdays?: number[] }
  | { kind: "event"; eventId: string; offsetMinutes: number; anchor: "start" | "end" };

export type ScheduledTask = {
  // v1.13 snapshots only have action. v1.21 returns both fields.
  id: string; brief: string; trigger: ScheduleTrigger; eventSource?: string; type?: "reminder" | "task" | "wake"; action: "reminder" | "task" | "wake";
  continue_from?: string; thinking?: "low" | "medium" | "high" | "max";
  createdAt: number; nextAt: number | null; paused: boolean;
  lastRun?: { dueAt: number; at: number; missed: boolean; skipped?: string; taskId?: string };
};

export type Notification = {
  category?: string; // v1.20 external event kind.
  ongoing?: boolean; dismissed?: boolean; expiresAt?: number;
  state?: import("@alter/node-protocol").NativeNotification["state"]; expiredTitle?: string; nativePush?: true;
  nodeId?: string; actions?: import("@alter/node-protocol").NativeNotificationAction[];
  id: string; at: number; kind: "reminder" | "event" | "digest" | "goal" | "notify" | "message"; channel?: string; level: "now" | "digest" | "silent";
  title: string; body?: string; source: string; ref?: string; filtered?: "duplicate" | "mute" | "marketing";
  status: "unread" | "read"; feedback?: "useful" | "useless"; pushedAt?: number; heartbeatAt?: number; heartbeatId?: string;
  askFeedback?: true;
};

export type Funnel = {
  timeZone: string;
  days: { date: string; triggered: number; passed: number; pushed: number; read: number;
    useful: number; useless: number; digests: number; reminders: number; acted?: number; ignored?: number }[];
  precision: number | null;
};

export type MemoryEntry = {
  id: string; title: string; type: "user" | "preference" | "goal" | "reference"; body: string; source: string;
  dueAt?: number; status: "active" | "done" | "pending"; createdAt: number; updatedAt: number; supersededBy?: string;
};
export type MemoryPatch = Partial<Pick<MemoryEntry, "title" | "type" | "body" | "source" | "status">> & {
  dueAt?: number | null; text?: string; due?: number | null;
};
export type MemoryView = { index: string; entries: MemoryEntry[]; needsConsolidation: boolean };
export type MemoryChange = {
  id: string; at: number; kind: "write" | "consolidate" | "undo" | "expire"; undoneBy?: string;
  operations: { op: "add" | "modify" | "supersede" | "keep" | "delete" | "restore"; ids: string[] }[];
  snapshots: { id: string; before: MemoryEntry | null; after: MemoryEntry | null }[];
};

export type MemoryItem = {
  id: string;
  kind: "profile" | "goal" | "fact";
  text: string;
  due?: number;
  status: "active" | "done" | "pending";
  createdAt: number;
  updatedAt: number;
};

export type LedgerEntry = { taskId: string; summary: string; refs: { kind: string; ref: string }[]; at: number };

export type Lease = { capability: string; idleTurns: number; window: number };

export type TranscriptItem =
  | { kind: "user" | "assistant" | "thinking" | "status"; text: string; at: number }
  | { kind: "tool_call"; tool: string; arguments: unknown; at: number }
  | { kind: "tool_result"; tool: string; text: string; isError: boolean; at: number };

export type TaskStage = "needs-you" | "failed" | "queued" | "running" | "done" | "stopped";
export type SessionSummary = {
  key: string; node: string | null; harness: HarnessId | "brain"; sessionId?: string;
  title: string; cwd?: string; updatedAt: number; inRoots?: boolean; managed?: boolean;
  taskId?: string; stage?: TaskStage; pending?: number;
  pluginId?: string; headline?: string; source?: "plugin" | "heartbeat" | "scheduled" | "user";
};
export type SessionsOverview = { computers: Array<{
  node: string | null; name: string; online: boolean;
  harnesses: Array<{ harness: HarnessId | "brain"; available: boolean; error?: string; sessions: SessionSummary[] }>;
}> };
export type SessionTranscript = { items: TranscriptItem[]; running: boolean; taskId?: string };

export type Watch = {
  id: string; brief: string; where: { channel: string; chatId?: string; contact?: string };
  createdAt: number; until: number; keywords: string[]; thinking: NonNullable<Task["thinking"]>;
  status: "running" | "completed" | "cancelled" | "failed"; wakes: number; pollError?: string;
};

export type HistoryItems = { timeline: TimelineItem; tasks: Task; ledger: LedgerEntry; notifications: Notification };
export type HistoryKind = keyof HistoryItems;
export type HistoryPage<K extends HistoryKind> = { items: HistoryItems[K][]; more?: string };

export type Snapshot = {
  schedules?: ScheduledTask[]; // Available from v1.13.
  watches?: Watch[]; // Available from v1.14.
  notifications?: Notification[]; // Absent in v1.6 snapshots and before the first snapshot.
  timeline: TimelineItem[];
  tasks: Task[];
  pending: PermissionRequest[];
  ledger: LedgerEntry[];
  leases: Lease[];
  busy: boolean;
  more?: Partial<Record<HistoryKind, string>>;
};

export type FeishuPairing = ({ paired: true } | { paired: false; code: string; expiresAt: number })
  & { account: { connected: boolean; name?: string } };

export type AgendaEvent = { id: string; title: string; start: number; end: number; allDay: boolean; location?: string; notes?: string };

export type Agenda = { timeZone: string; events: AgendaEvent[] };

export type UsageRow = {
  model: string;
  calls: number;
  failureRate: string;
  aborted?: number;
  fallbacks: number;
  inputTokens: number;
  outputTokens: number;
  p50Ms: number;
  p95Ms: number;
};

export type StatsRange = "day" | "7d" | "30d" | "all";

export type StatsUsage = {
  calls: number; input: number; cacheRead: number; cacheWrite: number; output: number; tokens: number;
  cacheHitRate: number | null; costUsd: number | null;
  errors: number; aborted: number; fallbacks: number; retries: number;
};

export type StatsAudit = {
  borrower?: string;
  taskId: string; tool: string; capability: string; action: string;
  effect: "read" | "write" | "irreversible";
  decision: "park" | "allow" | "deny"; at: number;
};

export type StatsReview = {
  requestId: string; taskId?: string; tool?: string; user?: ApprovalDecision; userAt?: number;
  judgment?: { inScope: boolean; reason: string }; judgedAt?: number; judgeAllowedAt?: number;
  timeoutAt?: number; expiredAt?: number; ended?: "deferred" | "expired";
};

export type StatsTask = {
  triggerSource?: "scheduled";
  taskId: string; status: Task["status"] | "cancelled"; createdAt: number; continuedFrom: string | null;
  wakeId: string | null; thinking: string; models: string[]; usage: StatsUsage;
  usageSource: "ledger" | "transcript" | "none"; durationMs: number | null; rounds: number;
  tools: Record<string, number>; approvals: StatsAudit[]; reviews: StatsReview[]; result: string | null;
};

export type StatsWake = {
  wakeId: string; wakeSource: string; wakeAt: number; usage: StatsUsage; dispatchedTasks: number;
};

export type StatsLatency = { samples: number; p50Ms: number | null; p95Ms: number | null };

export type Stats = {
  mainSession: { brainBash: number; commandCalls: number; dispatchTask: number };
  silent: number;
  range: StatsRange; timeZone: string; at: number; total: StatsUsage;
  byRole: (StatsUsage & { role: string })[]; byModel: (StatsUsage & { model: string })[];
  leases: {
    count: number; byTool: Record<string, number>; dispatchAfterLeaseRate: number | null;
    items: { id: string; capability: string; tools: string[]; reason: string; at: number; wakeId?: string;
      approved: boolean; useWakeIds: string[]; calls: number; succeeded: number; failed: number; dispatched: boolean }[];
  };
  tasks: { count: number; completed: number; terminal: number; successRate: number | null; items: StatsTask[] };
  wakes: { count: number; bySource: Record<string, number>; items: StatsWake[] };
  approvals: ApprovalStats & {
    decisions: { park: number; allow: number; deny: number };
    pending: Pick<PermissionRequest, "id" | "taskId" | "audience" | "tool" | "expiresAt">[];
    byApprover: { approver: "user" | "judge" | "timeout"; count: number }[];
    userDecisions: Record<ApprovalDecision, number>; judgments: { inScope: number; outOfScope: number };
    timeouts: number; expired: number;
  };
  funnel: Funnel; watchWakeAccuracy: number | null; latency: { firstToken: StatsLatency; total: StatsLatency };
  topTasks: { taskId: string; costUsd: number }[];
  daily: { date: string; usage: StatsUsage; tasks: number; succeeded: number; wakes: number }[];
};
export type HeartbeatStats = { lastInspection?: number; adoptionRate: number; history: { at: number; intervalMs: number }[] };

export type HeartbeatReason = "inactive" | "disabled" | "outside-hours" | "busy" | "busy-timeout" | "recent-activity" | "unchanged" | "budget" | "offline";
export type HeartbeatRun = {
  id: string; at: number; finishedAt: number | null; status: "ran" | "skipped" | "deferred"; skipReason: HeartbeatReason | null;
  counts: { goals: number; memories: number; chat: number; agenda: number; tasks: number; digests: number };
  actions: { tool: string; id?: string; level?: "now" | "digest" }[];
  notified: boolean; finalReply: string; tokens: number; feedback: "useful" | "useless" | null;
};
type HeartbeatRunEvent = { type: "start" | "end"; id: string } | { type: "feedback"; id: string; feedback: "useful" | "useless" };
export type HeartbeatEvent = HeartbeatRunEvent | { type: "schedule"; nextAt: number | null } | { type: "report"; report: ReportView };
export type ReportView = { intervalDays: number; activeDays: number; time: string; nextAt: number | null; paused: boolean };
export type HeartbeatView = {
  report: ReportView;
  enabled: boolean; nextAt: number | null; intervalMs: number; adoption: number;
  signals: { dueGoals: number; backlog: number; userMessages24h: number };
  runs: HeartbeatRun[];
};

export type PluginField = {
  key: string; label: string; type: "text" | "secret" | "toggle" | "select";
  required: boolean; help: string; options?: string[]; default?: string | boolean;
};
export type PluginDescription = {
  id: string; name: string; provides: { channels: string[]; capabilities: string[]; sources: string[]; skills?: string[] }; settings: PluginField[];
};
export type PluginCheck = { id: string; label: string; ok: boolean; detail?: string };
export type PluginStatus = { state: "off" | "needs-config" | "connecting" | "ok" | "error"; detail?: string; hint?: string; checks?: PluginCheck[] };
export type PluginView = PluginDescription & {
  enabled: boolean; values: Record<string, string | boolean | null | { set: boolean }>; status: PluginStatus;
};
export type PluginGrant = { pluginId: string; capability: HostCapability; granted: boolean };
export type PluginGrants = {
  pluginId: string; name: string; enabled: boolean; hostCapabilities: (HostDeclaration & { granted: boolean })[];
};
export type PluginAIPolicy = { pluginId: string; dailyLimit: number; extraTools: string[] };
export type PluginAIUsage = {
  plugins: (PluginAIPolicy & { date: string; used: number; inputTokens: number; outputTokens: number })[];
  availableTools: string[];
};
export type PluginGrantLedger = {
  items: { id: number; at: number; pluginId: string; capability: HostCapability; nodeId: string | null;
    usage?: { date: string; used: number; dailyLimit: number; taskId?: string };
    result: "grant" | "revoke" | "allow" | "deny"; reason: string | null }[];
  nextBefore: number | null;
};
export type PluginPatch = { enabled?: boolean; settings?: Record<string, string | boolean | null> };
export type { CapabilityTool, CapabilityTools, CatalogItem } from "@alter/core";
export type FeishuGuide = { permissionsJson: string; redirectUri: string; eventsMode: "long-connection"; steps: string[] };

export type SourceItem = {
  id: string; title: string; url: string; body?: string; publishedAt?: string; repo?: string; type?: string;
};
type SecretSet = { set: boolean };
type SourceSpec<T> = { template: "rss"; params: { url: string } } | { template: "github"; params: { token: T } } |
  { template: "json"; params: { url: string; itemsPath?: string; idField: string; titleField: string; urlField: string;
    bodyField?: string; headers?: Record<string, T>; secrets?: Record<string, T> } };
export type SourceCreate = SourceSpec<string> & { name: string; enabled?: boolean; intervalMinutes?: number };
export type SourcePreview = SourceSpec<string> & Partial<Pick<SourceCreate, "name" | "enabled" | "intervalMinutes">>;
export type SourcePatch = Partial<Pick<SourceCreate, "name" | "enabled" | "intervalMinutes">> & { params?: Partial<SourceCreate["params"]> };
export type SourceView = SourceSpec<SecretSet> & {
  id: string; name: string; enabled: boolean; intervalMinutes: number;
  status: { lastPollAt: number; nextPollAt: number | null; todayCount: number; error: string | null };
};
export type SourceTemplate = { template: SourceCreate["template"]; name: string; fields: PluginField[] };
export type SourcePreviewResult = { samples: SourceItem[] };
export type SourceCreateResult = SourcePreviewResult & { source: SourceView };
export type SourcesEvent = { event: "sources"; data: SourceView[] };

export type ExtPluginEffect = "read" | "write" | "irreversible";
export type ExtPluginSchema = {
  type: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  description?: string; properties?: Record<string, ExtPluginSchema>; required?: string[]; additionalProperties?: boolean;
  items?: ExtPluginSchema; enum?: (string | number | boolean | null)[];
};
export type ExtPluginTool = {
  name: string; description: string; effect: ExtPluginEffect; inputSchema: ExtPluginSchema; outputSchema?: ExtPluginSchema;
};
export type ExtPluginManifest = {
  hostCapabilities?: HostDeclaration[];
  schemaVersion: 1; id: string; version: string; displayName: string; description: string;
  tools: ExtPluginTool[];
  sources: { name: string; minIntervalSeconds: number }[];
  requires?: string[];
  network?: { host: string; methods: string[]; pathPrefixes: string[] }[];
  secrets: { name: string; purpose: string }[]; borrows: string[];
  resources: { memoryMB: number; timeoutMs: number; storageKB: number };
};

export type ExtPluginProposal = { manifest: ExtPluginManifest; sha: string; directory: string; codeUrl: string; dependencies: Record<string, string>; permissions: string[]; removed: string[]; expanded: string[]; summary: string };
export type ExtPluginView = {
  id: string; status: "pending" | "enabled" | "disabled" | "paused" | "quarantined"; active: string | null;
  manifest: ExtPluginManifest; failures: number; sources: { name: string; paused: boolean; invalid: number; next: number;
    lastPollAt: number; nextPollAt: number | null; todayCount: number; error: string | null }[];
  versions: { sha: string; version: string }[]; pending: ExtPluginProposal | null;
};
export type ExtPluginsEvent = { event: "ext-plugins"; data: ExtPluginView[] };

// 反馈闭环（v1.20）
export type FeedbackQuestion = { id: string; prompt: string; options: string[]; allowOther: boolean; multi: boolean; why: string };
export type FeedbackSource = "mismatch" | "silent-proactive" | "feature" | "style";
export type FeedbackEffect = { kind: "memory"; entryId: string } | { kind: "metric"; name: string } |
  { kind: "param"; key: "heartbeatBias" | "triagePreference" | "reportFrequency" | "replyLength" | "permissionNotes";
    mapping: Record<string, string | number>; scope?: string };
export type FeedbackAnswer = { options: string[]; other?: string };
export type IssuedFeedback = FeedbackQuestion & {
  candidateId: string; source: FeedbackSource; effect: FeedbackEffect; outlet: "report" | "checkin"; batch: string;
  askedAt: number; status: "pending" | "applying" | "answered" | "skipped" | "expired"; at?: number;
  optionMap?: Record<string, string>; answer?: FeedbackAnswer; moreUsed?: true; changeIds: string[];
};
export type FeedbackValue = string | number | string[] | null;
export type FeedbackChange = { id: string; issueId: string; at: number; kind: "memory" | "param" | "metric" | "undo"; key: string;
  before: FeedbackValue; after: FeedbackValue; memoryChangeId?: string; memoryAction?: "confirm" | "correct" | "delete" | "add" | "modify" | "restore"; undoneBy?: string; undoOf?: string };
export type FeedbackView = { pending: IssuedFeedback[]; history: IssuedFeedback[]; changes: FeedbackChange[] };
export type FeedbackEvent = { event: "feedback"; data: FeedbackView };
export type FeedbackCounts = { asked: number; answered: number; skipped: number; answerRate: number | null; skipRate: number | null };
export type FeedbackWeek = FeedbackCounts & { week: string; changes: number; satisfaction: number | null; usefulness: number | null;
  productFeedback: { feature: string; answer: string[] }[] };
export type FeedbackStats = FeedbackCounts & {
  bySource: Record<FeedbackSource, FeedbackCounts>; byType: Record<"multi" | "single", FeedbackCounts>;
  changeCount: number;
  satisfaction: { at: number; value: number }[]; usefulness: { at: number; value: number }[];
  impacts: { changeId: string; metric: string; before: number | null; after: number | null; beforeSamples: number; afterSamples: number }[];
  weekly: FeedbackWeek[];
};

export type { AdapterConfig, AdapterCreate, AdapterEffect, AdapterKind, AdapterPatch, AdapterPreset, AdapterPresetAuth, AdapterPresetCreate, AdapterPresetVariant, AdapterStatus, AdapterTool, AdapterToolView, AdapterView,
  CliConfig, HttpConfig, McpConfig } from "@alter/brain/adapter-types";

export type DebugTraceQuery = { conversation?: string; trigger?: string; before?: string; limit?: number };
export type DebugTraceSummary = { skipped?: "cooldown";
  id: number; at: number; conversation: "main" | "task"; conversationId: string; trigger: string;
  entryId?: number; entryKind?: string; taskId?: string; wakeId?: string; wakeAt?: number; model: string; attempt: number; fallback: boolean; fallbackFrom?: string;
  tokens: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number };
  outcome: "pending" | "ok" | "error"; latencyMs: number | null; firstTokenMs?: number; toolCallCount: number; isError: boolean; error?: string;
};
export type DebugTracePage = { items: DebugTraceSummary[]; nextCursor: string | null };
export type DebugTool = { name: string; description: string; parameters: Record<string, unknown>; strict?: boolean };
export type DebugPrompt = { hash: string; kind: "system"; content: string } | { hash: string; kind: "tools"; content: DebugTool[] };
export type DebugOutputPart =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; redacted?: boolean; thinkingSignature?: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown>; argumentsError?: string };
export type DebugTrace = DebugTraceSummary & {
  format: "gateway" | "transcript"; promptHash: string; toolsHash: string; systemPrompt: string; tools: DebugTool[];
  messages: ({ role: string; content?: unknown } & Record<string, unknown>)[]; options: Record<string, unknown>;
  output: ({ role: "assistant"; content: DebugOutputPart[]; stopReason: string; errorMessage?: string } & Record<string, unknown>) | null;
  toolResults: { toolCallId: string; name: string; at: number; text: string; isError: boolean; truncated: boolean }[];
};
export type DebugInterval = {
  adoptionRate: number; dueGoals: number; digestCount: number; userMessages: number; bias: number; demand: number;
  factor: number; baseMs: number; rawMs: number; minMs: number; maxMs: number; clamped: "min" | "max" | null; intervalMs: number; reason: string;
};
export type DebugSchedule = {
  timeZone: string;
  heartbeat: HeartbeatSettings & { configured: boolean; lastAt: number | null; nextAt: number | null; intervalMs: number;
    lastDecision: DebugInterval | null; current: DebugInterval; reason: string };
  report: ReportView & { lastCheck: number | null; reason: string };
  scheduledTasks: (Pick<ScheduledTask, "id" | "brief" | "type" | "trigger" | "paused" | "nextAt"> & { reason: string })[];
  memory: { turns: number; threshold: number; idleMs: number; nextAt: number | null; reason: string };
  watch: { pollMs: number; batchMs: number; active: { id: string; until: number; nextPollAt: number | null; batchDueAt: number | null }[]; reason: string };
  feedback: { paused: boolean; nextAt: number | null; reason: string };
};

export type GatewayRole = "admin" | "user";
export type BrainLocation = { location: "none" | "cloud" | "local"; online: boolean };
export type GatewayUser = { id: string; username: string; role: GatewayRole; brain?: BrainLocation };
export type GatewayMode = "single" | "multi";
export type GatewayInfo = {
  mode: GatewayMode; needsAdmin: boolean; protocolVersion: number; version: string; official: boolean; openRegistration: boolean;
};
export type PlanStage = { hours: number | null; window: "stage" | "day" | "month"; limit: number | null };
export type GatewayPlan = { id: string; name: string; stages: PlanStage[] };
export type GatewaySettings = { registration: "open" | "invite"; defaultPlanId: string };
export type GatewayInstance = {
  port: number | null; managed: boolean; rss: number | null;
  status: "starting" | "running" | "backoff" | "stopping" | "stopped" | "unavailable";
};
export type GatewayAdminUser = Omit<GatewayUser, "brain"> & {
  disabled: boolean; createdAt: number; lastLoginAt: number | null; port: number | null; planId: string | null; instance: GatewayInstance;
  brain?: BrainLocation["location"];
};
export type GatewayUserPatch = {
  disabled?: boolean; role?: GatewayRole; password?: string; planId?: string | null;
};
export type ModelUsage = { inputTokens: number; outputTokens: number; requests: number };
export type GatewayModel = {
  mode: "plan" | "own"; own: { baseUrl: string; model: string; keyHint: string } | null;
  usage: ModelUsage & { month: string; byModel: (ModelUsage & { model: string })[] }; quota: number | null;
  allowance: Allowance;
};
export type Allowance = {
  plan: "trial-first-day" | "trial-daily" | "stage" | "daily" | "monthly" | "unlimited";
  planId: string | null; planName: string; stageLabel: string;
  limit: number | null; used: number; remaining: number | null; resetsAt: number | null; timeZone: string;
};
export type GatewayUsage = { month: string; users: (ModelUsage & {
  id: string; username: string; role: GatewayRole; mode: "plan" | "own"; quota: number | null; allowance: Allowance;
})[] };
export type GatewayInvite = {
  code: string; createdBy: string; createdAt: number; expiresAt: number; usedBy: string | null; usedAt: number | null; revoked: boolean; uses: number; maxUses: number;
};

export type SkillSummary = {
  name: string; description: string; source: "builtin" | "plugin" | "mine"; pluginId?: string; readonly: boolean; enabled: boolean; locked: boolean;
  files: string[]; updatedAt: number | null; updatedBy: "user" | "alter" | null; error?: string;
};
export type SkillDetail = SkillSummary & { content: string };
export type SkillHistoryEntry = { id: string; at: number; by: "user" | "alter" };
