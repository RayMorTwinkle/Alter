import type { IncomingMessage } from "node:http";
import { protocolMismatch, protocolMismatchCode, protocolMismatchStatus, protocolUpgradeMessage, protocolVersion,
  protocolVersionNumber, type ProtocolUpgrade } from "@alter/node-protocol";

export class ProtocolVersionError extends Error {
  readonly upgrade?: ProtocolUpgrade;
  constructor(upgrade?: ProtocolUpgrade) {
    super(protocolUpgradeMessage(upgrade));
    this.upgrade = upgrade;
  }
}

export function incompatibleProtocol(serverVersion: unknown) {
  if (protocolVersionNumber(serverVersion) && serverVersion !== protocolVersion) {
    return new ProtocolVersionError(protocolMismatch(serverVersion, protocolVersion).upgrade);
  }
}

export function rejectedProtocol(payload: { code?: unknown; upgrade?: unknown; serverProtocolVersion?: unknown }) {
  if (payload.code !== protocolMismatchCode) return;
  if (payload.upgrade === "node" || payload.upgrade === "server") return new ProtocolVersionError(payload.upgrade);
  // #288 sent the versions without an explicit upgrade target.
  return incompatibleProtocol(payload.serverProtocolVersion) ?? new ProtocolVersionError();
}

export function closedProtocol(code: number, reason: string) {
  if (code !== 1008) return;
  const [kind, upgrade] = reason.split(":");
  return rejectedProtocol({ code: kind, upgrade });
}

export function networkErrorCode(error: Error) {
  const code = (error as NodeJS.ErrnoException).code;
  if (error.message === "Opening handshake has timed out") return "ETIMEDOUT";
  return code && /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EPIPE|ENETDOWN|ENETUNREACH|EHOSTDOWN|EHOSTUNREACH|ETIMEDOUT)$/.test(code)
    ? code : undefined;
}

export async function upgradeProtocolError(response: IncomingMessage) {
  if (response.statusCode !== protocolMismatchStatus) { response.resume(); return; }
  response.setTimeout(5000, () => response.destroy());
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 2048) return;
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (payload && typeof payload === "object") return rejectedProtocol(payload);
  } catch { /* Treat a malformed rejection as a regular connection failure. */ }
}
