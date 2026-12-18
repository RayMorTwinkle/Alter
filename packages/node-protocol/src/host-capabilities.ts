export const speechUsageHeader = "x-alter-speech-usage";
export const hostCapabilities = ["notify", "notify.live", "stream", "speech.asr", "speech.tts", "model", "agent", "sync"] as const;
export type HostCapability = typeof hostCapabilities[number];
export type HostDeclaration = { capability: HostCapability; purpose: string };

export function validHostDeclarations(value: unknown): value is HostDeclaration[] {
  return Array.isArray(value) && value.length <= hostCapabilities.length &&
    value.every(item => item && typeof item === "object" && Object.keys(item).length === 2 &&
      hostCapabilities.includes(item.capability) && typeof item.purpose === "string" &&
      item.purpose.trim().length > 0 && item.purpose.length <= 256) &&
    new Set(value.map(item => item.capability)).size === value.length;
}

export type ModelInput = { chain: "main" | "task"; prompt: string; instructions?: string };
export type StructuredInput = ModelInput & { schema: Record<string, unknown> };
export type HostJson = null | boolean | number | string | HostJson[] | { [key: string]: HostJson };
export type SyncInput = { op: "read" | "subscribe" } | { op: "set"; key: string; value: HostJson } | { op: "delete"; key: string };
export type SyncSnapshot = { version: number; documents: Record<string, HostJson> };
export type HostCancel = { type: "host.cancel"; callId: string };
export type HostEvent = { type: "host.chunk"; callId: string; chunk: string }
  | { type: "host.snapshot"; callId: string; snapshot: SyncSnapshot };

export function validSyncInput(input: unknown): input is SyncInput {
  if (!input || typeof input !== "object" || !("op" in input)) return false;
  const count = Object.keys(input).length;
  if (input.op === "read" || input.op === "subscribe") return count === 1;
  if (!("key" in input) || typeof input.key !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(input.key)) return false;
  return input.op === "delete" && count === 2 || input.op === "set" && count === 3 && "value" in input && input.value !== undefined;
}

export type AgentInput = { brief: string; tools?: "none" };
export type AgentResult = { taskId: string; summary: string };
export type HostCall = { type: "host.call"; callId: string; pluginId: string } & (
  | { capability: "model"; input: ModelInput & { stream?: true; schema?: Record<string, unknown> } }
  | { capability: "sync"; input: SyncInput }
  | { capability: "agent"; input: AgentInput }
);
export type HostResult = { type: "host.result"; callId: string } & (
  | { ok: true; result: HostJson | AgentResult | SyncSnapshot }
  | { ok: false; error: string }
);

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 128_000;
}
export function validModelInput(value: unknown): value is ModelInput & { stream?: true; schema?: Record<string, unknown> } {
  return !!value && typeof value === "object" && Object.keys(value).every(key => ["chain", "prompt", "instructions", "stream", "schema"].includes(key)) &&
    (!("stream" in value) || value.stream === true && !("schema" in value)) &&
    (!("schema" in value) || !!value.schema && typeof value.schema === "object" && !Array.isArray(value.schema)) &&
    (!("instructions" in value) || text(value.instructions) && value.instructions.length <= 4096) &&
    "chain" in value && (value.chain === "main" || value.chain === "task") && "prompt" in value && text(value.prompt);
}
export function validAgentInput(value: unknown): value is AgentInput {
  return !!value && typeof value === "object" && Object.keys(value).every(k => k === "brief" || k === "tools") &&
    (!("tools" in value) || value.tools === "none") && "brief" in value && text(value.brief);
}
