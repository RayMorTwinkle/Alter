export const speechUsageHeader = "x-alter-speech-usage";
export const hostCapabilities = ["notify", "notify.live", "stream", "speech.asr", "speech.tts", "model", "sync", "records", "schedule"] as const;
export type HostCapability = typeof hostCapabilities[number];
export type HostDeclaration = { capability: HostCapability; purpose: string };

export function validHostDeclarations(value: unknown): value is HostDeclaration[] {
  return Array.isArray(value) && value.length <= hostCapabilities.length &&
    value.every(item => item && typeof item === "object" && Object.keys(item).length === 2 &&
      hostCapabilities.includes(item.capability) && typeof item.purpose === "string" &&
      item.purpose.trim().length > 0 && item.purpose.length <= 256) &&
    new Set(value.map(item => item.capability)).size === value.length;
}

export type HostErrorCode = "quota" | "revoked" | "unavailable" | "invalid" | "timeout" | "upstream";
export type ModelInput = { chain: "main" | "task"; instructions?: string; thread?: string } & (
  | { prompt: string; messages?: never }
  | { messages: { role: "user" | "assistant"; content: string }[]; prompt?: never }
);
export function validThread(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
}
function validMessages(value: unknown) {
  return Array.isArray(value) && value.length > 0 && value.length <= 1024 &&
    value.every(m => m && Object.keys(m).length === 2 && (m.role === "assistant" || m.role === "user") && text(m.content)) &&
    value.reduce((n, m) => n + m.content.length, 0) <= 128000;
}
export type StructuredInput = ModelInput & { schema: Record<string, unknown> };
export type HostJson = null | boolean | number | string | HostJson[] | { [key: string]: HostJson };
export type SyncInput = { op: "read" | "subscribe" } | { op: "set"; key: string; value: HostJson } | { op: "delete"; key: string };
export type SyncSnapshot = { version: number; documents: Record<string, HostJson> };
export function validSyncInput(input: unknown): input is SyncInput {
  if (!input || typeof input !== "object" || !("op" in input)) return false;
  const count = Object.keys(input).length;
  if (input.op === "read" || input.op === "subscribe") return count === 1;
  if (!("key" in input) || typeof input.key !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(input.key)) return false;
  return input.op === "delete" && count === 2 || input.op === "set" && count === 3 && "value" in input && input.value !== undefined;
}

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 128_000;
}
export function validModelInput(value: unknown): value is ModelInput & { stream?: true; schema?: Record<string, unknown> } {
  return !!value && typeof value === "object" && Object.keys(value).every(key => ["chain", "prompt", "messages", "thread", "instructions", "stream", "schema"].includes(key)) &&
    (!("stream" in value) || value.stream === true && !("schema" in value)) &&
    (!("schema" in value) || !!value.schema && typeof value.schema === "object" && !Array.isArray(value.schema)) &&
    (!("instructions" in value) || text(value.instructions) && value.instructions.length <= 4096) &&
    "chain" in value && (value.chain === "main" || value.chain === "task") &&
    (!("thread" in value) || validThread(value.thread)) &&
    ("prompt" in value ? !("messages" in value) && text(value.prompt) : "messages" in value && validMessages(value.messages));
}
