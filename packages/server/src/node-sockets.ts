import type { Server, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { posix, win32 } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { parseNodeStreamRoute } from "./node-routes.ts";
import { nodeStreams, type StreamAccess } from "./streams.ts";
import { decodeStreamFrame, validStreamId, browserToolName, connectPath, isExistingBrowser, isPlaywrightBackend, isTranscriptItem, maxToolAttachments, nodeAuthenticatedHeader, nodeBearer, protocolMismatch,
  validBrowserToolName, protocolVersion, validNodePluginId, validNodeAttachmentId, validNodeId, validSettingsResult, validSettingsState,
  type HubMessage, type NodeMessage, type NodePluginReport } from "@alter/node-protocol";
import { PairingError, validHarness, type AlterApp } from "@alter/core";

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === "string";
const absolute = (v: unknown): v is string => string(v) && !v.includes("\0") && (posix.isAbsolute(v) || win32.isAbsolute(v));
const id = (v: unknown): v is string => string(v) && !!v && v.length <= 256;
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const oneOf = (v: unknown, ...choices: string[]) => string(v) && choices.includes(v);
const bounded = (v: unknown, length: number) => v === undefined || string(v) && v.length <= length;
function validSources(value: unknown) {
  return Array.isArray(value) && value.length <= 128 && value.every(source => record(source) && id(source.id) &&
    id(source.name) && !!source.name.trim() && validNodePluginId(source.adapterId) && (source.defaultEnabled === undefined || source.defaultEnabled === false)) &&
    new Set(value.map(source => source.id)).size === value.length;
}
const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const effect = (v: unknown) => oneOf(v, "read", "write", "irreversible");
function validPlugins(value: unknown): value is NodePluginReport[] {
  return Array.isArray(value) && value.every(plugin => record(plugin) &&
    only(plugin, ["id", "name", "enabled", "state", "detail", "tools", "streams"]) &&
    (plugin.streams === undefined || Array.isArray(plugin.streams) && plugin.streams.length <= 16 &&
      plugin.streams.every(s => record(s) && only(s, ["id", "codec", "direction", "frameBytes"]) &&
        validNodePluginId(s.id) && string(s.codec) && !!s.codec.trim() && s.codec.length <= 64 &&
        oneOf(s.direction, "send", "receive", "duplex") && integer(s.frameBytes) && s.frameBytes > 0 && s.frameBytes <= 4096) &&
      new Set(plugin.streams.map(s => s.id)).size === plugin.streams.length) &&
    validNodePluginId(plugin.id) && id(plugin.name) && !!plugin.name.trim() && typeof plugin.enabled === "boolean" &&
    oneOf(plugin.state, "off", "connecting", "ok", "error") && (plugin.detail === undefined || string(plugin.detail)) &&
    Array.isArray(plugin.tools) && plugin.tools.every(tool => record(tool) &&
      only(tool, ["name", "description", "effect", "defaultEffect", "inputSchema"]) &&
      string(tool.name) && /^[a-z0-9_]{1,63}$/.test(tool.name) &&
      (tool.description === undefined || string(tool.description)) &&
      (tool.effect === undefined || effect(tool.effect)) && (tool.defaultEffect === undefined || effect(tool.defaultEffect)) &&
      (tool.inputSchema === undefined || record(tool.inputSchema))) && new Set(plugin.tools.map(tool => tool.name)).size === plugin.tools.length) &&
    new Set(value.map(plugin => plugin.id)).size === value.length;
}

// Protocol 1 Android builds used the adapter envelope for their compiled-in plugins.
function legacyPlugins(value: unknown) {
  if (!Array.isArray(value)) return value;
  return value.filter(entry => record(entry) && entry.kind === "native")
    .map(({ id, name, enabled, state, detail, tools }) => ({ id, name, enabled, state, ...(detail !== undefined && { detail }), tools }));
}

function validBrowser(value: unknown) {
  if (!record(value) || !oneOf(value.backend, "ego", "existing", "profile", "off") || !id(value.revision) || typeof value.available !== "boolean" ||
      (isPlaywrightBackend(value.backend) ? !isExistingBrowser(value.browser) : value.browser !== undefined && (value.backend === "off" || !isExistingBrowser(value.browser))) ||
      (value.override !== undefined && typeof value.override !== "boolean") || value.backend === "off" && value.available ||
      !Array.isArray(value.checks) || value.checks.length > 8 || !value.checks.every(check => record(check) &&
        id(check.id) && string(check.label) && typeof check.ok === "boolean" && (check.detail === undefined || string(check.detail))) ||
      !Array.isArray(value.tools) || value.tools.length > 128 ||
      (!isPlaywrightBackend(value.backend) || !value.available) && value.tools.length !== 0) return false;
  const names = new Set<string>();
  return value.tools.every(tool => {
    if (!record(tool) || !string(tool.name) || !validBrowserToolName(tool.name) || !string(tool.description) ||
        !record(tool.inputSchema) || tool.inputSchema.type !== "object" || !oneOf(tool.effect, "read", "write")) return false;
    const name = browserToolName(tool.name);
    if (names.has(name)) return false;
    names.add(name);
    return true;
  });
}

function valid(m: unknown): m is NodeMessage {
  if (!record(m)) return false;
  if (m.type === "stream.started") return validStreamId(m.streamId) && typeof m.ok === "boolean" &&
    string(m.codec) && m.codec.length <= 64 && bounded(m.error, 1024);
  if (m.type === "stream.ended") return validStreamId(m.streamId) && string(m.reason) && m.reason.length <= 1024;
  if (m.type === "hello") return m.protocol === protocolVersion && validNodeId(m.nodeId) && id(m.name) && (m.plugins === undefined || validPlugins(m.plugins)) &&
    (m.browser === undefined || validBrowser(m.browser)) &&
    (m.browserProfile === undefined || m.browserProfile === true && m.browser !== undefined) &&
    (m.browserTokenWrite === undefined || m.browserTokenWrite === true && m.browser !== undefined) && (m.ghVersion === undefined || id(m.ghVersion)) &&
    (m.cloud === undefined || typeof m.cloud === "boolean") &&
    (m.capabilities === undefined || Array.isArray(m.capabilities) && m.capabilities.length <= 128 && m.capabilities.every(id)) &&
    (m.sources === undefined || validSources(m.sources)) &&
    oneOf(m.platform, "darwin", "linux", "win32", "android") && string(m.nodeVersion) &&
    Array.isArray(m.roots) && m.roots.every(string) && Array.isArray(m.harnesses) && m.harnesses.every(h =>
      record(h) && validHarness.check(h.id) && typeof h.available === "boolean" &&
      (h.state === undefined || oneOf(h.state, "ready", "needs_setup", "missing")) &&
      (h.reason === undefined || string(h.reason)) && (h.models === undefined || Array.isArray(h.models) && h.models.every(string)) &&
      (h.version === undefined || string(h.version)) && (h.detail === undefined || string(h.detail)) &&
      (h.sessions === undefined || typeof h.sessions === "boolean") && (h.model === undefined || string(h.model))) &&
    Array.isArray(m.tasks) && m.tasks.every(t => record(t) && id(t.taskId) && integer(t.lastSeq) && oneOf(t.state, "running", "ended")) &&
    (m.platform !== "android" || !m.harnesses.length && !m.tasks.length);
  if (m.type === "sessions.result") return id(m.requestId) && validHarness.check(m.harness) &&
    (m.error === undefined || string(m.error)) && Array.isArray(m.sessions) && m.sessions.every(s =>
      record(s) && id(s.sessionId) && string(s.cwd) && (s.title === undefined || string(s.title)) &&
      (s.updatedAt === undefined || integer(s.updatedAt)) && (s.inRoots === undefined || typeof s.inRoots === "boolean"));
  if (m.type === "sessions.read.result") return id(m.requestId) && validHarness.check(m.harness) &&
    (m.error === undefined || string(m.error)) && (m.cwd === undefined || absolute(m.cwd)) &&
    (m.inRoots === undefined || typeof m.inRoots === "boolean") &&
    Array.isArray(m.items) && m.items.every(isTranscriptItem);
  if (m.type === "sessions.read.chunk") return id(m.requestId) && validHarness.check(m.harness) && string(m.data);
  if (m.type === "plugins.state") return validPlugins(m.plugins);
  if (m.type === "tool.result") return id(m.callId) && typeof m.ok === "boolean" && (m.content === undefined || string(m.content)) &&
    (m.isError === undefined || typeof m.isError === "boolean") && (m.error === undefined || string(m.error)) &&
    (m.attachmentIds === undefined || m.ok && Array.isArray(m.attachmentIds) &&
      m.attachmentIds.length <= maxToolAttachments && m.attachmentIds.every(validNodeAttachmentId));
  if (m.type === "browser.state") return validBrowser(m.browser);
  if (m.type === "settings.state") return validSettingsState(m);
  if (m.type === "settings.result") return validSettingsResult(m);
  if (m.type === "browser.result") return id(m.callId) && (string(m.error)
    ? m.output === undefined && m.more === undefined
    : m.error === undefined && string(m.output) && (m.more === undefined || m.more === true && m.output.length > 0));
  if (!integer(m.at)) return false;
  if (m.type === "pong") return true;
  if (m.type === "source.event") return integer(m.seq) && m.seq > 0 && id(m.sourceId) && record(m.item) &&
    id(m.item.id) && string(m.item.title) && m.item.title.length <= 512 && !!m.item.title.trim() &&
    bounded(m.item.body, 16_000) && bounded(m.item.url, 2048) && bounded(m.item.ref, 2048) &&
    bounded(m.item.repo, 256) && bounded(m.item.type, 256) && bounded(m.item.publishedAt, 128);
  if (!id(m.taskId) || !integer(m.seq) || m.seq < 1) return false;
  if (m.type === "task.event") return oneOf(m.kind, "text", "thinking", "tool_call", "tool_result", "status") &&
    (m.text === undefined || string(m.text)) && (m.tool === undefined || string(m.tool)) &&
    (m.isError === undefined || typeof m.isError === "boolean") &&
    (m.nativeSessionId === undefined || m.kind === "status" && id(m.nativeSessionId)) &&
    (m.cwd === undefined || m.kind === "status" && absolute(m.cwd)) &&
    (m.artifacts === undefined || m.kind === "status" && Array.isArray(m.artifacts) && m.artifacts.every(absolute));
  if (m.type === "approval.request") return id(m.requestId) && id(m.tool) && "args" in m &&
    oneOf(m.effect, "read", "write", "irreversible") && string(m.summary);
  return m.type === "task.end" && oneOf(m.status, "completed", "failed", "interrupted") &&
    oneOf(m.reportSource, "finish", "last_message", "failure") && (m.nativeSessionId === undefined || string(m.nativeSessionId)) &&
    (m.cwd === undefined || absolute(m.cwd)) &&
    record(m.report) && string(m.report.summary) && Array.isArray(m.report.refs) &&
    m.report.refs.every(ref => record(ref) && string(ref.kind) && string(ref.ref)) &&
    (m.report.artifacts === undefined || Array.isArray(m.report.artifacts) && m.report.artifacts.every(absolute)) &&
    (m.report.artifactOmitted === undefined || integer(m.report.artifactOmitted)) &&
    (m.report.artifactScanFailed === undefined || m.report.artifactScanFailed === true) &&
    (m.report.fullReportPath === undefined || absolute(m.report.fullReportPath));
}

export function attachNodeSockets(server: Server, nodes: AlterApp["nodes"],
  session: (req: IncomingMessage) => string | number, allowed?: StreamAccess) {
  const streams = nodeStreams(nodes, allowed);
  const clients = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  const online = new Set<WebSocket>();
  const draining = new Set<Promise<void>>();
  const authenticated = new WeakSet<IncomingMessage>();
  wss.on("headers", (headers, req) => {
    headers.push(`${nodeAuthenticatedHeader}: ${authenticated.has(req) ? 1 : 0}`);
  });
  function connected(ws: WebSocket, node: string | undefined) {
    const idle = setTimeout(() => ws.terminate(), 60_000).unref();
    const peer = {
      open: () => ws.readyState === WebSocket.OPEN,
      send: (message: HubMessage) => { if (peer.open()) ws.send(JSON.stringify(message)); },
      close: () => { streams.disconnect(ws); ws.close(1008); },
    };
    streams.sockets.set(peer, ws);
    function reject(reason: string) {
      if (peer.open()) { peer.send({ type: "rejected", reason }); peer.close(); }
    }
    let ready = false;
    let legacyAndroid = false;
    if (!node) reject("Invalid node token");
    let pending = Promise.resolve();
    let queued = 0;
    ws.on("message", (raw, binary) => {
      idle.refresh();
      if (binary) {
        const frame = ready && Buffer.isBuffer(raw) && decodeStreamFrame(raw);
        if (!frame) ws.close(1003);
        else streams.frame(ws, frame.streamId, frame.payload);
        return;
      }
      if (++queued === 32) ws.pause();
      pending = pending.then(async () => {
        if (!node) return;
        let msg: unknown = JSON.parse(raw.toString());
        // A settings change can require a new hello. Keep its reply and snapshot
        // even if the close frame arrives before the message queue has drained.
        if (!peer.open() && !(ready && record(msg) && (msg.type === "settings.result" || msg.type === "settings.state"))) return;
        if (record(msg) && !ready && msg.type === "hello" && msg.platform === "android" &&
            msg.plugins === undefined && msg.adapters !== undefined) {
          legacyAndroid = true;
          msg = { ...msg, plugins: legacyPlugins(msg.adapters) };
        } else if (ready && record(msg) && msg.type === "adapters.state") {
          // Desktop adapter snapshots from older nodes have no runtime meaning now.
          if (!legacyAndroid) return;
          msg = { type: "plugins.state", plugins: legacyPlugins(msg.adapters) };
        }
        if (!valid(msg)) {
          if (record(msg) && msg.type === "hello" && msg.protocol !== protocolVersion) {
            const mismatch = protocolMismatch(protocolVersion, msg.protocol);
            peer.send({ type: "rejected", reason: mismatch.error, ...mismatch });
            ws.close(1008, mismatch.upgrade ? mismatch.code + ":" + mismatch.upgrade : mismatch.code);
          }
          else ws.close(1002);
          return;
        }
        if (msg.type === "hello" && !ready) {
          await nodes.hello(node, peer, msg);
          ready = true;
          if (peer.open()) online.add(ws);
        } else if (msg.type === "stream.started" || msg.type === "stream.ended") {
          if (!ready) throw new Error("Expected hello");
          streams.event(ws, msg);
        } else if (ready && msg.type !== "hello") {
          await nodes.receive(node, peer, msg);
          if (msg.type === "plugins.state") streams.refresh(ws);
        }
        else throw new Error("Expected hello");
      }).catch(error => {
        if (error instanceof PairingError) reject(error.message);
        else ws.close(1002);
      }).finally(() => { if (--queued === 8 && peer.open()) ws.resume(); });
    });
    ws.on("error", () => ws.terminate());
    const closed = new Promise<void>(resolve => ws.once("close", () => {
      clearTimeout(idle);
      online.delete(ws);
      streams.disconnect(ws);
      void pending.then(() => node ? nodes.disconnect(node, peer) : undefined)
        .catch(err => console.error("Node disconnect failed", err)).finally(resolve);
    }));
    draining.add(closed);
    void closed.then(() => draining.delete(closed));
  }
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    if (req.url?.split("?")[0] !== connectPath) {
      const match = parseNodeStreamRoute(req.url);
      const owner = match ? session(req) : 400;
      if (!match || typeof owner === "number") {
        socket.end(`HTTP/1.1 ${owner} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
        return;
      }
      clients.handleUpgrade(req, socket, head, ws => streams.connect(ws, owner, match));
      return;
    }
    const token = nodeBearer(req.headers.authorization);
    void (async () => {
      const node = token ? await nodes.authenticate(token) : undefined;
      if (socket.destroyed) return;
      if (node) authenticated.add(req);
      wss.handleUpgrade(req, socket, head, ws => connected(ws, node));
    })().catch(() => { if (!socket.destroyed) socket.end("HTTP/1.1 500 Pairing unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });
  };
  server.on("upgrade", upgrade);
  const timer = setInterval(() => {
    for (const ws of online) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping", at: Date.now() } satisfies HubMessage));
    }
  }, 20_000).unref();
  async function close() {
    clearInterval(timer);
    for (const ws of clients.clients) ws.terminate();
    clients.close();
    server.off("upgrade", upgrade);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await Promise.all(draining);
  }
  return { close, logout: streams.logout };
}
