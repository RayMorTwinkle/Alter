import { WebSocket } from "ws";
import type { AlterApp } from "@alter/core";
import type { StreamDeclaration, StreamEvent, StreamMessage } from "@alter/node-protocol";
import { binaryStream } from "./binary-stream.ts";

type Target = { nodeId: string; pluginId: string; stream: string };
type Active = Target & { relay: ReturnType<typeof binaryStream>; node: WebSocket; session: string; declaration: StreamDeclaration };
export type StreamAccess = (target: Target, session: string) => boolean;

function send(client: WebSocket, message: StreamMessage) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
}

export function nodeStreams(nodes: AlterApp["nodes"], allowed?: StreamAccess) {
  const sockets = new WeakMap<object, WebSocket>();
  const active = new Map<string, Active>();

  function connect(client: WebSocket, session: string, target: Target) {
    client.on("error", () => client.terminate());
    function ended(reason: string, code: number) {
      send(client, { type: "stream.ended", reason });
      client.close(code, code === 4409 ? reason : undefined);
    }
    const { nodeId, pluginId, stream } = target;
    if (allowed && !allowed(target, session)) return ended("未授权", 1008);
    const source = nodes.streamPeer(nodeId, pluginId, stream);
    const node = source && sockets.get(source.peer);
    if (!source || !node) return ended("节点离线或流不可用", 1011);
    for (const entry of active.values()) {
      if (entry.node === node && entry.pluginId === pluginId && entry.stream === stream) return ended("流已被占用", 4409);
    }
    const { peer, declaration } = source;
    const relay = binaryStream(node, client, declaration, (reason, code, stop) => {
      active.delete(relay.id);
      if (stop && peer.open()) peer.send({ type: "stream.stop", streamId: relay.id });
      ended(reason, code);
    });
    active.set(relay.id, { ...target, relay, node, session, declaration });
    peer.send({ type: "stream.start", streamId: relay.id, pluginId, stream, codec: declaration.codec });
  }

  return {
    sockets, connect,
    logout(token: string) {
      for (const entry of active.values()) if (entry.session === token) entry.relay.client.terminate();
    },
    disconnect(node: WebSocket) {
      for (const entry of active.values()) if (entry.node === node) entry.relay.end("节点断开", 1011);
    },
    refresh(node: WebSocket) {
      for (const entry of active.values()) {
        if (entry.node !== node) continue;
        const { nodeId, pluginId, stream, declaration } = entry;
        const current = nodes.streamPeer(nodeId, pluginId, stream)?.declaration;
        if (!current || current.codec !== declaration.codec || current.direction !== declaration.direction ||
            current.frameBytes !== declaration.frameBytes) entry.relay.end("流声明已变更", 1008);
      }
    },
    frame(node: WebSocket, streamId: string, payload: Uint8Array) {
      const entry = active.get(streamId);
      if (entry?.node === node) entry.relay.receive(payload);
    },
    event(node: WebSocket, msg: StreamEvent) {
      const entry = active.get(msg.streamId);
      if (entry?.node !== node) return;
      const { relay, declaration, nodeId, pluginId, stream } = entry;
      if (msg.type === "stream.ended") return relay.end(msg.reason, 1000, false);
      if (!msg.ok || msg.codec !== declaration.codec) return relay.end(msg.error || "流启动失败", 1011);
      if (relay.start()) {
        send(relay.client, { type: "stream.ready", streamId: relay.id, codec: msg.codec });
        void nodes.dismissStreamNotifications(nodeId, pluginId, stream).catch(() => console.warn("Could not dismiss stream notification"));
      }
    },
  };
}
