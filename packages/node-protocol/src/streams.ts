export type StreamDeclaration = {
  id: string; codec: string; direction: "send" | "receive" | "duplex"; frameBytes: number;
};

export type StreamCommand =
  | { type: "stream.start"; streamId: string; pluginId: string; stream: string; codec: string }
  | { type: "stream.stop"; streamId: string };
export type StreamEvent =
  | { type: "stream.started"; streamId: string; ok: boolean; error?: string; codec: string }
  | { type: "stream.ended"; streamId: string; reason: string };
export type StreamMessage =
  | { type: "stream.ready"; streamId: string; codec: string }
  | { type: "stream.ended"; reason: string };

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
