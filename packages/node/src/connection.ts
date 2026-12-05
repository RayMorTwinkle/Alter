import { nodeAdapters } from "./node-adapters.ts";
import { serveAdapterCli } from "./adapter-cli.ts";
import path from "node:path";
import WebSocket from "ws";
import { connectPath, parseNodeToken, protocolVersion, type HubMessage, type NodeMessage } from "@alter/node-protocol";
import { atomicWrite, loadConfig, lock, type Platform } from "./config.ts";
import type { Detected } from "./spawn.ts";
import { listSessions } from "./sessions.ts";
import { Tasks } from "./tasks.ts";

// A revoked or unknown token never recovers by retrying, so callers treat it as a final state.
export class PairingRejected extends Error {}

export function runNode(dir: string, harnesses: Detected[], options: { retryMs?: number; idleMs?: number; timeoutMs?: number; listTimeoutMs?: number } = {}) {
  const release = lock(dir, "run");
  let socket: WebSocket | undefined, online = false, closing = false, retry: NodeJS.Timeout | undefined, idle: NodeJS.Timeout | undefined;
  const initial = options.retryMs ?? 1000;
  let delay = initial;
  const done = Promise.withResolvers<void>();
  const status = (state: string) => atomicWrite(path.join(dir, "status.json"), JSON.stringify({ state, pid: process.pid, at: Date.now() }));
  const send = (m: NodeMessage) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m)); };
  const requests = new Set<Promise<void>>();
  const shutdown = new AbortController();
  let tasks: Tasks;
  let adapters: ReturnType<typeof nodeAdapters>;
  let localCli: Promise<() => void>;
  let reportAdapters = false;
  const report = () => { if (online && reportAdapters) send({ type: "adapters.state", adapters: adapters.list() }); };
  async function stop(error?: Error) {
    if (closing) return done.promise;
    closing = true;
    clearTimeout(retry); clearTimeout(idle);
    try {
      shutdown.abort();
      await localCli?.then(close => close(), () => {});
      await Promise.all([tasks.shutdown(), adapters.close(), ...requests]);
      status(error ? "配对被拒绝" : "已停止");
    } catch (err) {
      done.reject(err);
    } finally {
      socket?.terminate(); online = false; release();
    }
    if (error) done.reject(error); else done.resolve();
    return done.promise;
  }
  function connect() {
    const config = loadConfig(dir);
    const url = new URL(connectPath, config.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    status("正在连接");
    const ws = new WebSocket(url, { headers: { Authorization: "Bearer " + config.token }, handshakeTimeout: 15000 });
    socket = ws;
    const disconnected = new AbortController();
    const calls = new Map<string, AbortController>();
    // Remote management carries credentials. Advertise it only over TLS or local loopback.
    const supportsAdapters = url.protocol === "wss:" || ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    function heartbeat() {
      clearTimeout(idle);
      idle = setTimeout(() => ws.terminate(), options.idleMs ?? 60000);
    }
    ws.on("open", () => {
      heartbeat();
      send({ type: "hello", protocol: protocolVersion, nodeId: config.nodeId, name: config.name, platform: process.platform as Platform,
        ...(supportsAdapters && { adapters: adapters.list() }), nodeVersion: process.version, roots: config.roots, tasks: tasks.box.tasks(),
        harnesses: harnesses.map(({ executable: _, ...h }) => ({ ...h, model: config.models?.[h.id] })) });
    });
    ws.on("message", raw => {
      if (closing) return;
      let m: HubMessage;
      try { m = JSON.parse(raw.toString()); } catch { ws.close(1002); return; }
      if (!m || typeof m !== "object") { ws.close(1002); return; }
      heartbeat();
      if (m.type === "rejected") { void stop(new PairingRejected("网关拒绝了节点配对")).catch(() => {}); return; }
      if (m.type === "ping") { send({ type: "pong", at: m.at }); return; }
      if (m.type === "welcome" && !online) {
        if (m.protocol !== protocolVersion || m.userId !== parseNodeToken(config.token)?.userId ||
          !m.ackSeq || typeof m.ackSeq !== "object" || Array.isArray(m.ackSeq)) {
          void stop(new Error("welcome 的协议、用户或确认序号无效")).catch(() => {}); return;
        }
        online = true; delay = initial; status("在线"); tasks.replay(m.ackSeq);
        reportAdapters = supportsAdapters && m.adapterRpc === true; report(); return;
      }
      if (!online) { ws.close(1002); return; }
      switch (m.type) {
        case "tool.cancel": calls.get(m.callId)?.abort(); break;
        case "tool.call":
        case "adapters.manage": {
          if (!supportsAdapters) { ws.close(1008); return; }
          reportAdapters = true;
          const controller = new AbortController();
          if (m.type === "tool.call") {
            if (calls.has(m.callId)) { ws.close(1002); return; }
            calls.set(m.callId, controller);
          }
          const signal = AbortSignal.any([shutdown.signal, disconnected.signal, controller.signal, AbortSignal.timeout(120_000)]);
          const work = (m.type === "tool.call" ? adapters.call(m, signal) : adapters.managementResult(m, signal)).then(result => {
            if (!closing && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result));
          });
          requests.add(work);
          void work.finally(() => { requests.delete(work); if (m.type === "tool.call") calls.delete(m.callId); }).catch(() => {});
          break;
        }
        case "sessions.list": {
          const signal = AbortSignal.any([shutdown.signal, disconnected.signal, AbortSignal.timeout(options.listTimeoutMs ?? 20000)]);
          const query = listSessions(dir, harnesses, m, signal).then(result => {
            if (!closing && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result));
          });
          requests.add(query);
          void query.finally(() => requests.delete(query)).catch(() => {});
          break;
        }
        case "task.start": tasks.start(m); break;
        case "task.stop": void tasks.active.get(m.taskId)?.stop({ status: "interrupted", reason: m.reason || "用户停止任务" }); break;
        case "task.message": if (typeof m.text === "string") tasks.active.get(m.taskId)?.queue.push(m.text); break;
        case "approval.answer": tasks.answer(m); break;
        case "ack": tasks.box.ack(m.taskId, m.seq); break;
      }
    });
    ws.on("error", () => {}); // close drives reconnect; never log request headers.
    ws.on("unexpected-response", (_req, res) => {
      res.resume(); ws.terminate();
      if (res.statusCode === 401 || res.statusCode === 403) void stop(new Error("节点身份验证失败")).catch(() => {});
    });
    ws.on("close", () => {
      disconnected.abort(); online = false; clearTimeout(idle);
      if (closing) return;
      status("等待重连");
      retry = setTimeout(() => {
        try { connect(); } catch { void stop(new Error("无法根据本地配置重连")).catch(() => {}); }
      }, delay);
      delay = Math.min(delay * 2, 60000);
    });
  }
  try {
    tasks = new Tasks(dir, harnesses, entry => { if (online) send(entry); }, options.timeoutMs);
    adapters = nodeAdapters(dir);
    adapters.subscribe(report);
    void tasks.ready.then(() => { if (!closing) connect(); }).catch(error => stop(error).catch(() => {}));
    void adapters.start().catch(() => {});
    localCli = serveAdapterCli(dir, adapters);
    void localCli.catch(() => console.warn("Local adapter CLI socket unavailable. Use the web API or stop the daemon before editing."));
  } catch (err) { release(); throw err; }
  return { stop: () => stop(), done: done.promise };
}
