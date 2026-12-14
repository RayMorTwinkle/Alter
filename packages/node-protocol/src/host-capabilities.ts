export const hostCapabilities = ["notify", "notify.live", "stream", "model", "agent", "sync"] as const;
export type HostCapability = typeof hostCapabilities[number];
export type HostDeclaration = { capability: HostCapability; purpose: string };

export function validHostDeclarations(value: unknown): value is HostDeclaration[] {
  return Array.isArray(value) && value.length <= hostCapabilities.length &&
    value.every(item => item && typeof item === "object" && Object.keys(item).length === 2 &&
      hostCapabilities.includes(item.capability) && typeof item.purpose === "string" &&
      item.purpose.trim().length > 0 && item.purpose.length <= 256) &&
    new Set(value.map(item => item.capability)).size === value.length;
}
