// G.711 μ-law, 8 kHz mono, 20 ms per frame (160 bytes). 16 kHz PCM16 was four times this and choked the hub link.
export const phoneAudioCodec = "pcmu/8000";
export const phoneAudioFrameBytes = 160;
type Codec = typeof phoneAudioCodec;

export type PhoneAudioCommand =
  | { type: "phone.audio.start"; streamId: string; codec: Codec; answer: boolean }
  | { type: "phone.audio.stop"; streamId: string };
export type PhoneAudioEvent =
  | { type: "phone.audio.started"; streamId: string; ok: boolean; error?: string; codec: string }
  | { type: "phone.audio.ended"; streamId: string; reason: string };
export type PhoneAudioMessage =
  | { type: "ready"; streamId: string; codec: Codec }
  | { type: "ended"; reason: string };

export const validStreamId = (id: unknown): id is string =>
  typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

export function encodeStreamFrame(streamId: string, payload: Uint8Array) {
  if (!validStreamId(streamId)) throw new Error("Invalid stream ID");
  const frame = new Uint8Array(37 + payload.length);
  frame[0] = 0x53;
  for (let i = 0; i < 36; i++) frame[i + 1] = streamId.charCodeAt(i);
  frame.set(payload, 37);
  return frame;
}

export function decodeStreamFrame(frame: Uint8Array) {
  if (frame[0] !== 0x53 || frame.length <= 37) return;
  const streamId = String.fromCharCode(...frame.subarray(1, 37));
  if (validStreamId(streamId)) return { streamId, payload: frame.subarray(37) };
}
