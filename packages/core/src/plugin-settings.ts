export type PluginField = {
  key: string; label: string; type: "text" | "secret" | "toggle" | "select";
  required: boolean; help: string; options?: string[]; default?: string | boolean;
};
export type PluginDescription = {
  id: string; name: string; provides: { channels: string[]; capabilities: string[]; sources: string[]; skills: string[] }; settings: PluginField[];
};
export type NativePluginDescription = Omit<PluginDescription, "provides"> & {
  provides: Omit<PluginDescription["provides"], "skills">;
  /** Absolute directories in the plugin package, one per skill. Available during setup. */
  skills?: readonly string[];
};
export type PluginCheck = { id: string; label: string; ok: boolean; detail?: string };
export type PluginStatus = { state: "off" | "needs-config" | "connecting" | "ok" | "error"; detail?: string; checks?: PluginCheck[]; hint?: string };
export type PluginView = PluginDescription & {
  enabled: boolean; values: Record<string, string | boolean | null | { set: boolean }>; status: PluginStatus;
};
export type CatalogItem = {
  id: string; name: string; description?: string;
  kind: "builtin" | "source" | "mcp" | "cli" | "http" | "native" | "community";
  placement: { type: "brain" } | { type: "node"; nodeId: string; nodeName: string };
  registers: { mainTools: number; taskTools: number; sources: number; channels: number; skills: number };
  enabled: boolean; state: "ok" | "needs-config" | "error" | "off" | "pending"; detail?: string;
  online?: boolean; adapterId?: string;
};
export type CapabilityTool = {
  name: string; description: string; parameters: Record<string, unknown>;
  effect?: string; usedBy: ("main" | "task")[];
};
export type CapabilityTools = { id: string; tools: CapabilityTool[] };

/** A configuration error whose message is safe to display in settings. */
export class PluginConfigError extends Error {}

export function isPrivatePluginField(field: PluginField) {
  return field.type === "secret" ||
    /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|AUTH_?CODE|CREDENTIAL)/i.test(field.key);
}

export function pluginFieldValue(field: PluginField, value: unknown) {
  if (value === null) return null;
  if (field.type === "toggle") return typeof value === "boolean" ? value : undefined;
  if (typeof value !== "string" || !value.trim() || field.type === "select" && !field.options?.includes(value)) return;
  return isPrivatePluginField(field) ? value : value.trim();
}
