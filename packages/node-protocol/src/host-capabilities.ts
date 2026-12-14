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
export type AgentInput = { brief: string; tools?: "none" };
export type AgentResult = { taskId: string; summary: string };
export type HostCall = { type: "host.call"; callId: string; pluginId: string } & (
  | { capability: "model"; input: ModelInput }
  | { capability: "agent"; input: AgentInput }
);
export type HostResult = { type: "host.result"; callId: string } & (
  | { ok: true; result: string | AgentResult }
  | { ok: false; error: string }
);

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 128_000;
}
export function validModelInput(value: unknown): value is ModelInput {
  return !!value && typeof value === "object" && Object.keys(value).every(key => ["chain", "prompt", "instructions"].includes(key)) &&
    (!("instructions" in value) || text(value.instructions) && value.instructions.length <= 4096) &&
    "chain" in value && (value.chain === "main" || value.chain === "task") && "prompt" in value && text(value.prompt);
}
export function validAgentInput(value: unknown): value is AgentInput {
  return !!value && typeof value === "object" && Object.keys(value).every(k => k === "brief" || k === "tools") &&
    (!("tools" in value) || value.tools === "none") && "brief" in value && text(value.brief);
}
