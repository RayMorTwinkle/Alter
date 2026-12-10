import type { IncomingMessage } from "node:http";
import { protocolMismatch, protocolMismatchStatus, protocolVersion, protocolVersionNumber } from "@alter/node-protocol";

export class ProtocolVersionError extends Error {}

export function incompatibleProtocol(serverVersion: unknown) {
  if (protocolVersionNumber(serverVersion) && serverVersion !== protocolVersion) {
    return new ProtocolVersionError(protocolMismatch(serverVersion, protocolVersion).error);
  }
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
    if (payload?.code === "PROTOCOL_VERSION_MISMATCH") return incompatibleProtocol(payload.serverProtocolVersion);
  } catch { /* Treat a malformed rejection as a regular connection failure. */ }
}
