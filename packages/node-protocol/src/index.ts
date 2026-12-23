// Wire contract between the Alter hub (a user's instance) and a node on that user's computer.
// Spec and rationale: docs/architecture/node-protocol.md, ADR-0026.

import type { BrowserRequest, BrowserState } from "./browser.ts";
export * from "./browser.ts";

export { cliEffectFor, validCliEffects, type CliEffectRules, type CliEffects } from "./cli-effects.ts";

import type { SettingsApply, SettingsResult, SettingsState } from "./settings.ts";
export * from "./settings.ts";
export * from "./connection.ts";
export * from "./notifications.ts";
export * from "./streams.ts";
import type { StreamDeclaration, StreamCommand, StreamEvent } from "./streams.ts";
import type { NotificationsSync } from "./notifications.ts";
import type { ArtifactRead, NodeService, ToolChunk } from "./node-service.ts";

export const protocolVersion = 1;
// Additive desktop capabilities. Brain advertises its minimum, independently of the socket protocol.
export const desktopPluginVersion = 1;
export const protocolVersionHeader = "x-alter-protocol-version";
export const protocolMismatchStatus = 426;
export const protocolMismatchCode = "PROTOCOL_VERSION_MISMATCH";
export type ProtocolUpgrade = "node" | "server";
export type ProtocolMismatch = {
  code: typeof protocolMismatchCode; error: string; upgrade?: ProtocolUpgrade;
  serverProtocolVersion: number; clientProtocolVersion: number | null;
};
export const protocolVersionNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const protocolUpgradeMessage = (upgrade?: ProtocolUpgrade) => upgrade === "node" ? "Alter 服务器版本较新，请升级节点" :
  upgrade === "server" ? "Alter 服务器版本较旧，请升级服务器" : "Alter 协议版本不兼容";

export function protocolMismatch(serverVersion: number, clientVersion: unknown): ProtocolMismatch {
  const client = protocolVersionNumber(clientVersion) ? clientVersion : null;
  const upgrade = client === null || client === serverVersion ? undefined : client < serverVersion ? "node" : "server";
  return {
    code: protocolMismatchCode, error: protocolUpgradeMessage(upgrade), ...(upgrade && { upgrade }),
    serverProtocolVersion: serverVersion, clientProtocolVersion: client,
  };
}
export const sessionsReadCapability = "sessions.read";
export const sessionTranscriptMaxBytes = 64 * 1024 * 1024;

/** Path the node opens a WebSocket to, relative to the gateway origin. */
export const connectPath = "/api/node/connect";
export const attachmentUploadPath = "/api/node/attachments";
export const nodeModelPath = "/api/node/llm/v1";
export const isNodeModelPath = (path: string) => path === nodeModelPath + "/models" || path === nodeModelPath + "/chat/completions";
export const hubPlanModelHeader = "x-alter-model-source";
export const maxToolAttachments = 32;
export const validNodeId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
export const validNodePluginId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9-]{1,48}$/.test(value);
export const validNodeAttachmentId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
export const nodeBearer = (authorization?: string) => /^Bearer ([^\s]+)$/i.exec(authorization ?? "")?.[1];

// Executor IDs are registered by the node and reported in hello.
export const harnessIdPattern = "^[a-z0-9][a-z0-9-]{0,47}$";
export type HarnessId = string;
export type HarnessState = "ready" | "needs_setup" | "missing";
export type Permission = "restricted" | "auto" | "full";
export type Effect = "read" | "write" | "irreversible";
export type TaskStatus = "completed" | "failed" | "interrupted";
export type ApprovalDecision = "once" | "capability" | "always" | "deny";

export type Harness = {
  id: HarnessId; version?: string; available: boolean; detail?: string;
  state: HarnessState;
  /** Higher values break automatic selection ties. Defaults to zero. */
  priority?: number;
  reason?: string;
  models?: string[];
  /** The node can list and continue this harness's existing conversations (the user's own, from its TUI or web UI). */
  sessions?: boolean;
  /** Model used for new sessions when the node owner pinned one (`alter-node harness model`). */
  model?: string;
};

/** One of the user's existing conversations inside a harness. */
export type NativeSession = { sessionId: string; cwd: string; title?: string; updatedAt?: number; inRoots?: boolean };
export type TranscriptItem =
  | { kind: "user" | "assistant" | "thinking" | "status"; text: string; at: number }
  | { kind: "tool_call"; tool: string; arguments: unknown; at: number }
  | { kind: "tool_result"; tool: string; text: string; isError: boolean; at: number };
export function isTranscriptItem(value: unknown): value is TranscriptItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.at !== "number" || !Number.isSafeInteger(item.at) || item.at < 0) return false;
  if (item.kind === "tool_call") return typeof item.tool === "string" && "arguments" in item;
  if (item.kind === "tool_result") return typeof item.tool === "string" && typeof item.text === "string" && typeof item.isError === "boolean";
  return (item.kind === "user" || item.kind === "assistant" || item.kind === "thinking" || item.kind === "status") && typeof item.text === "string";
}

export type Report = {
  summary: string; refs: { kind: string; ref: string }[];
  artifacts?: string[]; artifactOmitted?: number; artifactScanFailed?: true;
  fullReportPath?: string;
};
export type Usage = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; costUsd?: number };

// ---- node → hub ----------------------------------------------------------

export type NodeAdapterToolSummary = { name: string; description: string; effect: Effect; defaultEffect: Effect; inputSchema?: Record<string, unknown> };
export type NodePluginToolReport = {
  directCallers?: ("user" | "adapter")[];
  name: string; description?: string; effect?: Effect; defaultEffect?: Effect; explicitApproval?: boolean; inputSchema?: Record<string, unknown>;
};
export function validNodePluginTool(value: unknown): value is NodePluginToolReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const tool = value as Record<string, unknown>;
  const effect = (v: unknown) => v === "read" || v === "write" || v === "irreversible";
  const fields: Record<keyof NodePluginToolReport, boolean> = {
    name: typeof tool.name === "string" && /^[a-z0-9_]{1,63}$/.test(tool.name),
    description: tool.description === undefined || typeof tool.description === "string",
    effect: tool.effect === undefined || effect(tool.effect),
    defaultEffect: tool.defaultEffect === undefined || effect(tool.defaultEffect),
    explicitApproval: tool.explicitApproval === undefined || typeof tool.explicitApproval === "boolean",
    inputSchema: tool.inputSchema === undefined || !!tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema),
    directCallers: tool.directCallers === undefined || Array.isArray(tool.directCallers) &&
      tool.directCallers.every(source => source === "user" || source === "adapter"),
  };
  return Object.values(fields).every(Boolean) && Object.keys(tool).every(key => Object.hasOwn(fields, key));
}
export * from "./host-capabilities.ts";
export * from "./node-service.ts";
export type NodePluginReport = {
  /** Excludes `tools`: a plugin either offers tools to the model or serves its Brain half. */
  service?: NodeService;
  hostCapabilities?: import("./host-capabilities.ts").HostDeclaration[];
  streams?: StreamDeclaration[];
  id: string; name: string; enabled: boolean;
  state: "off" | "connecting" | "ok" | "error"; detail?: string; tools: NodePluginToolReport[];
};
/** `size` is the byte count of the preceding `tool.chunk` frames, which then replace `content`. */
export type ToolResult = { type: "tool.result"; callId: string; ok: boolean; content?: string; size?: number; isError?: boolean; error?: string; attachmentIds?: string[] };
export type NodeAttachment = { id: string; name: string; type: string; size: number; sha256: string; source: string };

export type NodeSource = { id: string; name: string; adapterId: string; defaultEnabled?: false };
export type SourceItem = { id: string; title: string; body?: string; url?: string; ref?: string; publishedAt?: string; repo?: string; type?: string };
export type SourceEvent = { type: "source.event"; seq: number; sourceId: string; at: number; item: SourceItem };
export type SourceAck = { type: "source.ack"; seq: number; error?: {
  code: "duplicate_sequence" | "duplicate_item" | "unknown_source" | "source_disabled" | "capability_denied"; message: string;
} };
export type SourceSequenceError = { type: "source.error"; seq: number; expectedSeq: number; code: "sequence_gap"; message: string };

export const browserTimeoutMs = 1_890_000;
export const browserOutputLimit = 10 * 1024 * 1024;
export const browserFilesCapability = "browser.files";
export const browserFileMaxBytes = 25 * 1024 * 1024;
export const browserFileOutputLimit = Math.ceil(browserFileMaxBytes / 3) * 4;
export type BrowserOperation =
  | { command: "manage"; request: BrowserRequest }
  | { command: "mcp"; name: string; args: Record<string, unknown>; revision: string; effect: "read" | "write" }
  | { command: "read_output"; path: string }
  | { command: "nodejs" | "skill"; script: string }
  | { command: "screenshot"; name: string; id: number; label: string; limit: number };
export type BrowserCall = { type: "browser.call"; callId: string; timeoutMs: number; operation: BrowserOperation };
export type BrowserResult = { type: "browser.result"; callId: string } &
  ({ output: string; more?: true } | { error: string });

export type Hello = {
  desktopPluginVersion?: number;
  browser?: BrowserState;
  browserTokenWrite?: true;
  plugins?: NodePluginReport[];
  sources?: NodeSource[];
  capabilities?: string[];
  cloud?: boolean;
  type: "hello"; protocol: number; nodeId: string; name: string;
  platform: "darwin" | "win32" | "linux" | "android"; nodeVersion: string; harnesses: Harness[];
  /** Workspace roots the user allowed this node to work in. */
  roots: string[];
  /** Tasks still running or finished while disconnected, so the hub can reconcile. */
  tasks: { taskId: string; state: "running" | "ended"; lastSeq: number }[];
};

export type TaskEventKind = "text" | "thinking" | "tool_call" | "tool_result" | "status";
export type TaskEvent = {
  type: "task.event"; taskId: string; seq: number; at: number; kind: TaskEventKind;
  text?: string; tool?: string; args?: unknown; isError?: boolean;
  /** Large sets of artifact paths can be sent in status events before task.end. */
  artifacts?: string[];
  /** Published as a status event once the harness opens its native session. */
  nativeSessionId?: string; cwd?: string;
};

export type ApprovalRequest = {
  reviewable?: true;
  type: "approval.request"; taskId: string; requestId: string; seq: number; at: number;
  /** Harness-native tool name, e.g. "Bash", "Edit", "exec_command". */
  tool: string; args: unknown; effect: Effect; summary: string;
};

export type TaskEnd = {
  type: "task.end"; taskId: string; seq: number; at: number; status: TaskStatus; report: Report;
  /** Where the report came from: the finish tool, the last assistant message, or the failure. */
  reportSource: "finish" | "last_message" | "failure";
  nativeSessionId?: string; usage?: Usage; cwd?: string;
};

export type Pong = { type: "pong"; at: number };

/** Reply to sessions.list. Not sequenced: the hub times out and asks again if the connection drops. */
export type SessionsResult = { type: "sessions.result"; requestId: string; harness: HarnessId; sessions: NativeSession[]; error?: string };
/** Unsequenced transcript reply. A large history streams its JSON items before the final result. */
export type SessionsReadResult = { type: "sessions.read.result"; requestId: string; harness: HarnessId; items: TranscriptItem[];
  cwd?: string; inRoots?: boolean; error?: string };
export type SessionsReadChunk = { type: "sessions.read.chunk"; requestId: string; harness: HarnessId; data: string };
export type NodeMessage = StreamEvent | { type: "browser.state"; browser: BrowserState } | { type: "plugins.state"; plugins: NodePluginReport[] } | ToolResult | ToolChunk | BrowserResult | Hello | SourceEvent | TaskEvent | ApprovalRequest | TaskEnd | Pong | SessionsResult | SessionsReadResult | SessionsReadChunk | SettingsState | SettingsResult;

// ---- hub → node ----------------------------------------------------------

export type Welcome = { requiredDesktopPluginVersion?: number; type: "welcome"; browserRpc?: boolean; protocol: number; userId: string;
  /** Brain pairing record ID, also used by /api/nodes. */
  nodeId: string;
  ackSeq: Record<string, number>; sourceAckSeq?: number };

export type TaskStart = {
  type: "task.start"; taskId: string; harness: HarnessId; brief: string; permission: Permission;
  /** Absolute path inside one of the node's roots; the node rejects anything else. */
  cwd?: string;
  /** Continue a native session: the previous task's (continue_from) or one of the user's own (sessions.list). */
  resume?: string;
  /** A direct user message, forwarded verbatim. */
  userMessage?: true;
  thinking?: "low" | "medium" | "high" | "max";
};

export type TaskMessage = { type: "task.message"; taskId: string; text: string };
export type TaskStop = { type: "task.stop"; taskId: string; reason?: string };
export type ApprovalAnswer = { type: "approval.answer"; taskId: string; requestId: string; decision: ApprovalDecision; note?: string };
export type Ack = { type: "ack"; taskId: string; seq: number };
export type Ping = { type: "ping"; at: number };
export type Rejected = { type: "rejected"; reason: string } & Partial<ProtocolMismatch>;
/** Newest first; cwd filters to one directory, otherwise all directories on the node. */
export type SessionsList = { type: "sessions.list"; requestId: string; harness: HarnessId; cwd?: string; limit?: number };
/** Oldest first. since is an exclusive Unix-millisecond cursor; limit selects the newest matches. */
export type SessionsRead = { type: "sessions.read"; requestId: string; harness: HarnessId; sessionId: string; since?: number; limit?: number };
export type ToolCall = { type: "tool.call"; callId: string; adapterId: string; toolName: string; args: unknown; expectedEffect?: Effect;
  /** Present for a service operation. A revision pins the capabilities the caller chose the operation from. */
  service?: { revision?: string; timeoutMs: number } };
export type HubMessage = StreamCommand | NotificationsSync | ToolCall | ArtifactRead | { type: "tool.cancel"; callId: string } | BrowserCall | { type: "browser.cancel"; callId: string } | Welcome | TaskStart | TaskMessage | TaskStop | ApprovalAnswer | Ack | SourceAck | SourceSequenceError | Ping | Rejected | SessionsList | SessionsRead | SettingsApply;

/** Node tokens are `<userId>.<secret>`; the gateway routes by userId, the instance verifies the secret. */
export function parseNodeToken(token: string): { userId: string; secret: string } | undefined {
  const at = token.indexOf(".");
  if (at <= 0 || at === token.length - 1) return undefined;
  return { userId: token.slice(0, at), secret: token.slice(at + 1) };
}

export const nodeStreamRoute = /^\/api\/nodes\/([\w-]+)\/streams\/([a-z0-9-]{1,48})\/([a-z0-9-]{1,48})$/;

export const nodeToolRoute = /^\/api\/nodes\/([^/]+)\/plugins\/([^/]+)\/tools\/([^/]+)$/;

export const nodePluginRoute = /^\/api\/node\/plugins\/([a-z0-9_-]+)\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i;
