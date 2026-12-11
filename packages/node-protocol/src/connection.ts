export const brainOfflineCode = "BRAIN_OFFLINE";
export const brainOfflineCloseCode = 4410;
export const pairingRejectedCode = "PAIRING_REJECTED";
export const hubUnreachableCode = "HUB_UNREACHABLE";
export const connectionErrorCode = "CONNECTION_ERROR";

// Only an authenticated upgrade from a Brain may assert this proxy header.
export const nodeAuthenticatedHeader = "x-alter-node-authenticated";
export const brainNameHeader = "x-alter-brain-name";
export const brainPlatformHeader = "x-alter-brain-platform";

export type BrainPlatform = "darwin" | "linux" | "win32";
export type BrainConnection = {
  location: "none" | "local" | "cloud";
  online: boolean;
  name?: string;
  platform?: BrainPlatform;
  lastSeenAt?: number;
};
export type BrainOffline = { code: typeof brainOfflineCode; error: string; brain?: BrainConnection };

export function brainOfflinePayload(brain?: BrainConnection): BrainOffline {
  return { code: brainOfflineCode, error: "Brain offline", ...(brain && { brain: { ...brain, online: false } }) };
}

export function brainPlatform(value: unknown): BrainPlatform | undefined {
  return value === "darwin" || value === "linux" || value === "win32" ? value : undefined;
}

export function brainCloseReason(brain?: BrainConnection) {
  // The close code identifies the error, leaving the 123-byte reason for status data.
  // Keep the full name in HTTP responses. Slice by code point for a valid UTF-8 close frame.
  if (!brain) return "{}";
  const { name, location, platform, lastSeenAt } = brain;
  const details = { location, platform, lastSeenAt };
  const chars = [...(name ?? "")];
  const encoder = new TextEncoder();
  while (chars.length) {
    const reason = JSON.stringify({ ...details, name: chars.join("") });
    if (encoder.encode(reason).length <= 123) return reason;
    chars.pop();
  }
  return JSON.stringify(details);
}

export function parseBrainClose(code: number, reason: string): BrainOffline | undefined {
  if (code !== brainOfflineCloseCode) return;
  try {
    const { location, platform, lastSeenAt, name } = JSON.parse(reason);
    if (location === "none" || location === "local" || location === "cloud") {
      return brainOfflinePayload({ location, online: false, platform: brainPlatform(platform),
        ...(typeof name === "string" && name && { name }),
        ...(Number.isSafeInteger(lastSeenAt) && lastSeenAt > 0 && { lastSeenAt }) });
    }
  } catch { /* The dedicated close code still identifies the outage. */ }
  return brainOfflinePayload();
}
