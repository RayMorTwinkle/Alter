import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { binaryStream } from "../src/binary-stream.ts";

class Peer extends EventEmitter {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  frames: number[] = [];
  send(bytes: Uint8Array) { this.frames.push(bytes.at(-1)!); }
  ping = vi.fn();
  socket() { return this as unknown as WebSocket; }
}

it("bounds tunnel traffic, drops oldest frames, and expires stalled audio in both directions", () => {
  vi.useFakeTimers();
  try {
    const node = new Peer(), client = new Peer(), finish = vi.fn();
    const stream = binaryStream(node.socket(), client.socket(), { id: "data", codec: "raw", direction: "duplex", frameBytes: 1 }, finish);
    expect(stream.start()).toBe(true);
    for (let i = 0; i < 200; i++) {
      stream.receive(Buffer.of(i));
      client.emit("message", Buffer.of(i), true);
    }
    for (const peer of [node, client]) {
      expect(peer.frames).toHaveLength(100);
      // Confirming the first 20 frames frees 20 slots; the queue kept only the newest 30.
      peer.emit("pong", Buffer.from(peer.ping.mock.calls[3]![0]));
      expect(peer.frames.slice(100)).toEqual(Array.from({ length: 20 }, (_, i) => i + 170));
    }
    vi.advanceTimersByTime(1100);
    client.emit("pong", Buffer.from(client.ping.mock.calls.at(-1)![0]));
    expect(client.frames).toHaveLength(120);
    vi.advanceTimersByTime(20_000);
    expect(finish).toHaveBeenCalledWith("连接超时", 1011, true);
    client.emit("close");
    expect(finish).toHaveBeenCalledTimes(1);
    expect(node.listenerCount("pong")).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("stops a pending stream once if the node never acknowledges start", () => {
  vi.useFakeTimers();
  try {
    const finish = vi.fn();
    const stream = binaryStream(new Peer().socket(), new Peer().socket(), { id: "data", codec: "raw", direction: "send", frameBytes: 160 }, finish);
    vi.advanceTimersByTime(15_000);
    expect(finish).toHaveBeenCalledWith("启动超时", 1011, true);
    expect(stream.start()).toBe(false);
  } finally { vi.useRealTimers(); }
});

it.each(["send", "receive"] as const)("enforces node direction %s", direction => {
  const node = new Peer(), client = new Peer(), finish = vi.fn();
  const stream = binaryStream(node.socket(), client.socket(), { id: "data", codec: "raw", direction, frameBytes: 1 }, finish);
  stream.start();
  if (direction === "send") client.emit("message", Buffer.of(1), true);
  else stream.receive(Buffer.of(1));
  expect(finish).toHaveBeenCalledOnce();
  expect([...node.frames, ...client.frames]).toEqual([]);
});
