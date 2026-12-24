import { expect, it } from "vitest";
import { NodeSessionsRpc } from "../src/node-sessions-hub.ts";

it("rejects a pending session list immediately when its peer disconnects", async () => {
  const rpc = new NodeSessionsRpc();
  const node = { id: "n", name: "n", lastSeen: 1, harnesses: [{ id: "sample", state: "ready", sessions: true }] };
  const peer = { send() {}, open: () => true, close() {} };
  const pending = rpc.list(node, node.id, "sample", peer, () => "unavailable");
  rpc.disconnect(peer);
  await expect(pending).rejects.toMatchObject({ status: 503 });
});
