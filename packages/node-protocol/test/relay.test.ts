import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as httpServer, request } from "node:http";
import { connect, createServer as tcpServer, type AddressInfo, type Server } from "node:net";
import { Duplex } from "node:stream";
import { expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { relayClient, relayMaxPayload, relayServer } from "../src/relay.ts";

async function listen(server: Server, cleanup: (fn: () => void | Promise<void>) => void) {
  server.listen(0, "127.0.0.1");
  cleanup(() => { server.close(); });
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function pair(connectUpstream: () => Duplex, cleanup: (fn: () => void) => void) {
  const http = httpServer();
  const server = new WebSocketServer({ server: http, maxPayload: relayMaxPayload });
  const port = await listen(http, cleanup);
  const incoming = once(server, "connection");
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { maxPayload: relayMaxPayload });
  relayClient(ws, connectUpstream);
  await once(ws, "open");
  const relay = relayServer((await incoming)[0]);
  cleanup(() => { relay.close(); ws.terminate(); server.close(); });
  return { relay, ws };
}

async function exchange(stream: Duplex, payload: Buffer) {
  const received = stream.toArray();
  stream.end(payload);
  return Buffer.concat(await received);
}

it("multiplexes independent and half-closed streams with a payload larger than 10 MiB", async ({ onTestFinished }) => {
  const echo = tcpServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => {});
    socket.pipe(socket, { end: false });
    socket.on("end", () => socket.end("eof"));
  });
  const port = await listen(echo, onTestFinished);
  const { relay } = await pair(() => connect({ port, host: "127.0.0.1", allowHalfOpen: true }), onTestFinished);
  const data = [randomBytes(11 * 1024 * 1024 + 97), randomBytes(189), randomBytes(144 * 1024)];
  const replies = await Promise.all(data.map(body => exchange(relay.open(), body)));
  for (const [i, body] of data.entries()) expect(replies[i]!.equals(Buffer.concat([body, Buffer.from("eof")]))).toBe(true);
});

it("resets refused and failed streams without closing siblings, and destroys both sides on disconnect", async ({ onTestFinished }) => {
  const upstream: Duplex[] = [];
  let refused = false;
  const { relay, ws } = await pair(() => {
    if (!refused) { refused = true; throw new Error("refused"); }
    const stream = new Duplex({ read() {}, write(_chunk, _encoding, cb) { cb(); } });
    upstream.push(stream);
    return stream;
  }, onTestFinished);
  const rejected = relay.open();
  expect((await once(rejected, "error"))[0].message).toContain("reset");
  const first = relay.open(), second = relay.open(), third = relay.open();
  await expect.poll(() => upstream.length).toBe(3);
  upstream[0]!.destroy(new Error("upstream failed"));
  expect((await once(first, "error"))[0].message).toContain("reset");
  second.destroy(new Error("request failed"));
  await expect.poll(() => upstream[1]!.destroyed).toBe(true);
  const closed = new Promise<void>(resolve => relay.onClose(resolve));
  ws.terminate();
  await closed;
  expect(third.destroyed).toBe(true);
  await expect.poll(() => upstream[2]!.destroyed).toBe(true);
  expect(() => relay.open()).toThrow("disconnected");
});

it("transports real HTTP with SSE and a WebSocket upgrade through createConnection", async ({ onTestFinished }) => {
  let continueSse!: () => void;
  const finishSse = new Promise<void>(resolve => { continueSse = resolve; });
  const app = httpServer(async (req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      await finishSse;
      res.end("data: second\n\n");
    } else res.end(Buffer.concat(await req.toArray()));
  });
  const remote = new WebSocketServer({ server: app });
  remote.on("connection", ws => ws.on("message", (data, binary) => ws.send(data, { binary })));
  onTestFinished(() => { for (const ws of remote.clients) ws.terminate(); remote.close(); });
  const port = await listen(app, onTestFinished);
  const { relay } = await pair(() => connect({ port, host: "127.0.0.1", allowHalfOpen: true }), onTestFinished);
  const options = { hostname: "127.0.0.1", port, createConnection: relay.open };
  const req = request({ ...options, method: "POST", path: "/echo" });
  const reply = once(req, "response");
  req.end("http body");
  expect(Buffer.concat(await (await reply)[0].toArray()).toString()).toBe("http body");

  const events = request({ ...options, path: "/events" });
  const response = once(events, "response");
  events.end();
  const [sse] = await response;
  expect(sse.headers["content-type"]).toBe("text/event-stream");
  const data = sse.iterator({ destroyOnReturn: false });
  expect((await data.next()).value.toString()).toBe("data: first\n\n");
  continueSse();
  expect((await data.next()).value.toString()).toBe("data: second\n\n");

  const client = new WebSocket(`ws://127.0.0.1:${port}/echo`, { createConnection: relay.open as never });
  onTestFinished(() => { client.terminate(); });
  await once(client, "open");
  const echoed = once(client, "message");
  client.send("websocket");
  expect((await echoed)[0].toString()).toBe("websocket");
});
