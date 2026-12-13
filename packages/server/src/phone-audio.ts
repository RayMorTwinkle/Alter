import { WebSocket } from "ws";
import type { AlterApp } from "@alter/core";
import { phoneAudioCodec as codec, phoneAudioFrameBytes, type PhoneAudioEvent, type PhoneAudioMessage } from "@alter/node-protocol";
import { binaryStream } from "./binary-stream.ts";

function send(client: WebSocket, message: PhoneAudioMessage) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
}

export function phoneAudio(nodes: AlterApp["nodes"]) {
  const sockets = new WeakMap<object, WebSocket>();
  const streams = new Map<WebSocket, ReturnType<typeof binaryStream>>();
  const owners = new Map<WebSocket, string>();

  function connect(client: WebSocket, session: string, id: string, answer: boolean) {
    client.on("error", () => client.terminate());
    function ended(reason: string, code: number) {
      send(client, { type: "ended", reason });
      client.close(code, code === 4409 ? reason : undefined);
    }
    const peer = nodes.pluginPeer(id, "phone");
    const node = peer && sockets.get(peer);
    if (!peer || !node) return ended("节点离线或电话插件不可用", 1011);
    if (streams.has(node)) return ended("已有设备在接听", 4409);
    const stream = binaryStream(node, client, phoneAudioFrameBytes, (reason, code, stop) => {
      streams.delete(node);
      owners.delete(client);
      if (stop && peer.open()) peer.send({ type: "phone.audio.stop", streamId: stream.id });
      ended(reason, code);
    });
    streams.set(node, stream);
    owners.set(client, session);
    peer.send({ type: "phone.audio.start", streamId: stream.id, codec, answer });
  }

  return {
    sockets, connect,
    logout(token: string) {
      for (const [client, owner] of owners) if (owner === token) client.terminate();
    },
    disconnect(node: WebSocket) { streams.get(node)?.end("节点断开", 1011); },
    frame(node: WebSocket, streamId: string, payload: Uint8Array) {
      const stream = streams.get(node);
      if (stream?.id === streamId) stream.receive(payload);
    },
    event(node: WebSocket, id: string, msg: PhoneAudioEvent) {
      const stream = streams.get(node);
      if (!stream || stream.id !== msg.streamId) return;
      if (msg.type === "phone.audio.ended") return stream.end(msg.reason, 1000, false);
      if (!msg.ok || msg.codec !== codec) return stream.end(msg.error || "音频启动失败", 1011);
      if (stream.start()) {
        send(stream.client, { type: "ready", streamId: stream.id, codec });
        void nodes.dismissActionNotifications(id, "phone", "phone_answer").catch(() => console.warn("Could not dismiss incoming call"));
      }
    },
  };
}
