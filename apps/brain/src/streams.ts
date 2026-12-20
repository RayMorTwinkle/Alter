import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { AlterApp } from "@alter/core";
import { validStreamRequest, type RtcSignal, type StreamDeclaration, type StreamEvent, type StreamMessage } from "@alter/node-protocol";

type Target = { nodeId: string; pluginId: string; stream: string };
type Active = Target & {
  node: WebSocket; client: WebSocket; session: string; declaration: StreamDeclaration;
  end(reason: string, code: number, stop?: boolean): void;
  event(message: StreamEvent): void;
};

export function nodeStreams(nodes: AlterApp["nodes"]) {
  const sockets = new WeakMap<object, WebSocket>();
  const active = new Map<string, Active>();

  const dispose = nodes.onStreamRevoked(id => {
    for (const entry of active.values()) if (entry.pluginId === id) entry.end("授权已收回", 1008);
  });

  function connect(client: WebSocket, session: string, target: Target) {
    client.on("error", () => client.terminate());
    function send(message: StreamMessage) {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
    }
    function ended(reason: string, code: number) {
      send({ type: "stream.ended", reason });
      client.close(code, code === 4409 ? reason : undefined);
    }
    const { nodeId, pluginId, stream } = target;
    const source = nodes.streamPeer(nodeId, pluginId, stream);
    const node = source && sockets.get(source.peer);
    const busy = [...active.values()].some(e => e.nodeId === nodeId && e.pluginId === pluginId && e.stream === stream);
    if (!source || !node || busy) {
      void nodes.authorizeStream(nodeId, pluginId, busy ? "busy" : "unavailable")
        .catch(() => console.warn("Could not record stream denial"));
      return busy ? ended("流已被占用", 4409) : ended("节点离线或流不可用", 1011);
    }
    const { peer, declaration } = source;
    const streamId = randomUUID();
    let phase: "initial" | "starting" | "ready" | "offered" | "answered" = "initial";
    const pending: RtcSignal[] = [];
    const timeout = setTimeout(() => end("启动超时", 1011), 15_000).unref();
    function end(reason: string, code: number, stop = true) {
      if (!active.delete(streamId)) return;
      clearTimeout(timeout);
      if (stop && phase !== "initial" && peer.open()) peer.send({ type: "stream.stop", streamId });
      ended(reason, code);
    }
    // Reserve the slot before awaiting storage. Revocation also reaches pending connections.
    client.pause();
    let authorized = false;
    client.once("close", () => end("客户端断开", 1000));
    client.on("message", (data, binary) => {
      if (!active.has(streamId)) return;
      if (!authorized) return end("未授权", 1008);
      if (binary) return end("仅支持文本信令", 1003);
      let msg: unknown;
      try { msg = JSON.parse(data.toString()); } catch { return end("无效 JSON", 1007); }
      if (!validStreamRequest(msg)) return end("无效信令", 1008);
      if (msg.type === "stream.start" && phase === "initial") {
        phase = "starting";
        timeout.refresh();
        return peer.send({ type: "stream.start", streamId, pluginId, stream, iceServers: msg.iceServers });
      }
      if (msg.type !== "rtc.signal") return end("重复启动", 1008);
      const { signal } = msg;
      if (phase === "starting") {
        if (signal.type !== (pending.length ? "candidate" : "offer")) return end("客户端信令顺序错误", 1008);
        if (pending.length >= 129) return end("启动信令过多", 1008);
        pending.push(signal);
        return;
      }
      if (signal.type === "offer" && phase === "ready") {
        phase = "offered";
        timeout.refresh();
      } else if (signal.type !== "candidate" || (phase !== "offered" && phase !== "answered")) {
        return end("客户端信令顺序错误", 1008);
      }
      peer.send({ type: "rtc.signal", streamId, signal });
    });
    function event(msg: StreamEvent) {
      if (phase === "initial") return;
      if (msg.type === "stream.ended") return end(msg.reason, 1000, false);
      if (msg.type === "stream.started") {
        if (phase !== "starting") return end("节点重复启动", 1011);
        if (!msg.ok) return end(msg.error || "流启动失败", 1011);
        phase = pending.length ? "offered" : "ready";
        timeout.refresh();
        send({ type: "stream.ready", streamId });
        for (const signal of pending.splice(0)) peer.send({ type: "rtc.signal", streamId, signal });
        void nodes.dismissStreamNotifications(nodeId, pluginId, stream).catch(() => console.warn("Could not dismiss stream notification"));
        return;
      }
      const { signal } = msg;
      if (signal.type === "answer" && phase === "offered") {
        phase = "answered";
        clearTimeout(timeout);
      } else if (signal.type !== "candidate" || (phase !== "offered" && phase !== "answered")) {
        return end("节点信令顺序错误", 1011);
      }
      send({ type: "rtc.signal", signal });
    }
    active.set(streamId, { ...target, node, client, session, declaration, event, end });
    void nodes.authorizeStream(nodeId, pluginId).then(reason => {
      if (!active.has(streamId)) return;
      if (reason) return end("未授权", 1008);
      authorized = true;
    }).catch(() => end("授权检查失败", 1011)).finally(() => client.resume());
  }

  return {
    sockets, connect, dispose,
    logout(token: string) {
      for (const entry of active.values()) if (entry.session === token) entry.client.terminate();
    },
    disconnect(node: WebSocket) {
      for (const entry of active.values()) if (entry.node === node) entry.end("节点断开", 1011, false);
    },
    refresh(node: WebSocket) {
      for (const entry of active.values()) {
        if (entry.node !== node) continue;
        const { nodeId, pluginId, stream, declaration } = entry;
        const current = nodes.streamPeer(nodeId, pluginId, stream)?.declaration;
        if (!current || current.kind !== declaration.kind || current.direction !== declaration.direction)
          entry.end("流声明已变更", 1008);
      }
    },
    event(node: WebSocket, msg: StreamEvent) {
      const entry = active.get(msg.streamId);
      if (entry?.node === node) entry.event(msg);
    },
  };
}
