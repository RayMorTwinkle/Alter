export type StreamDeclaration = {
  id: string; kind: "audio"; direction: "send" | "receive" | "duplex";
};

export type IceServer = { urls: string | string[]; username?: string; credential?: string };
export type RtcSignal =
  | { type: "offer" | "answer"; sdp: string }
  | { type: "candidate"; candidate: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null } | null };
type SignalMessage = { type: "rtc.signal"; signal: RtcSignal };
type NodeSignal = SignalMessage & { streamId: string };
export type StreamCommand =
  | NodeSignal
  | { type: "stream.start"; streamId: string; pluginId: string; stream: string; iceServers: IceServer[] }
  | { type: "stream.stop"; streamId: string };
export type StreamEvent =
  | NodeSignal
  | { type: "stream.started"; streamId: string; ok: boolean; error?: string }
  | { type: "stream.ended"; streamId: string; reason: string };
export type StreamRequest = SignalMessage | { type: "stream.start"; iceServers: IceServer[] };
export type StreamMessage =
  | SignalMessage
  | { type: "stream.ready"; streamId: string }
  | { type: "stream.ended"; reason: string };

export const validStreamId = (id: unknown): id is string =>
  typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k));
}
const text = (v: unknown, max: number) => typeof v === "string" && v.length <= max;

export function validIceServers(value: unknown): value is IceServer[] {
  return Array.isArray(value) && value.length <= 16 && value.every(server => {
    if (!fields(server, "urls", "username", "credential")) return false;
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.length > 0 && urls.length <= 32 &&
      urls.every(url => typeof url === "string" && url.length <= 2048 && /^(stuns?|turns?):[^\s]+$/i.test(url)) &&
      (server.username === undefined || text(server.username, 1024)) &&
      (server.credential === undefined || text(server.credential, 4096));
  });
}

export function validRtcSignal(value: unknown): value is RtcSignal {
  if (fields(value, "type", "sdp") && (value.type === "offer" || value.type === "answer"))
    return text(value.sdp, 65536) && !!value.sdp;
  if (!fields(value, "type", "candidate") || value.type !== "candidate") return false;
  const c = value.candidate;
  return c === null || fields(c, "candidate", "sdpMid", "sdpMLineIndex") && text(c.candidate, 4096) &&
    (c.sdpMid === null || text(c.sdpMid, 256)) &&
    (c.sdpMLineIndex === null || typeof c.sdpMLineIndex === "number" && Number.isInteger(c.sdpMLineIndex) &&
      c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 65535);
}

export function validStreamRequest(value: unknown): value is StreamRequest {
  return fields(value, "type", "iceServers") && value.type === "stream.start" && validIceServers(value.iceServers) ||
    fields(value, "type", "signal") && value.type === "rtc.signal" && validRtcSignal(value.signal);
}
