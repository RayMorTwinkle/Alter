import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { encodeStreamFrame, type StreamDeclaration } from "@alter/node-protocol";

// bufferedAmount only sees the first hop. Ping markers also bound bytes already
// handed to the gateway tunnel, without requiring application-level receipts.
// The window must cover the round trip: through the hub and Cloudflare that is ~1 s,
// and a 20-frame (400 ms) window let through only a quarter of the audio.
const WINDOW = 100, PING_EVERY = 5;
function writer(ws: WebSocket, id: string) {
  const queue: { at: number; bytes: Uint8Array }[] = [];
  let sent = 0, confirmed = 0;
  let seen = Date.now();
  function ping() { ws.ping(id + "/" + sent); }
  function pong(data: Buffer) {
    const marker = data.toString();
    if (!marker.startsWith(id + "/")) return;
    const seq = Number(marker.slice(id.length + 1));
    if (!Number.isSafeInteger(seq) || seq < confirmed || seq > sent) return;
    seen = Date.now();
    confirmed = seq;
    flush();
  }
  function flush() {
    while (queue.length && sent - confirmed < WINDOW && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 4096) {
      const frame = queue.shift()!;
      if (Date.now() - frame.at > 1000) continue;
      ws.send(frame.bytes);
      if (++sent % PING_EVERY === 0) ping();
    }
  }
  ws.on("pong", pong);
  return {
    push(bytes: Uint8Array) {
      if (queue.length >= 30) queue.shift();
      queue.push({ at: Date.now(), bytes });
      flush();
    },
    alive() {
      if (ws.readyState !== WebSocket.OPEN || Date.now() - seen > 15_000) return false;
      ping();
      return true;
    },
    close() { ws.off("pong", pong); queue.length = 0; },
  };
}

export function binaryStream(node: WebSocket, client: WebSocket, { frameBytes, direction }: StreamDeclaration,
  finish: (reason: string, code: number, stop: boolean) => void) {
  const id = randomUUID();
  const up = writer(node, id), down = writer(client, id);
  let ready = false, closed = false;
  const startup = setTimeout(() => end("启动超时", 1011), 15_000).unref();
  const heartbeat = setInterval(() => {
    if (!up.alive() || !down.alive()) end("连接超时", 1011);
  }, 5000).unref();
  function end(reason: string, code = 1000, stop = true) {
    if (closed) return;
    closed = true;
    clearTimeout(startup);
    clearInterval(heartbeat);
    up.close();
    down.close();
    finish(reason, code, stop);
  }
  client.once("close", () => end("客户端断开"));
  client.on("message", (data, binary) => {
    if (closed) return;
    if (direction === "send" || !ready || !binary || !Buffer.isBuffer(data) || data.length !== frameBytes) return end("无效数据帧", 1003);
    up.push(encodeStreamFrame(id, data));
  });
  return {
    id, end, client,
    start() {
      if (closed || ready || client.readyState !== WebSocket.OPEN) return false;
      clearTimeout(startup);
      ready = true;
      return true;
    },
    receive(payload: Uint8Array) {
      if (!ready || closed) return;
      if (direction === "receive" || payload.length !== frameBytes) return end("节点数据帧错误", 1011);
      down.push(payload);
    },
  };
}
