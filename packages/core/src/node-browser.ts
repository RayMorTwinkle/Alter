import { PendingRpc } from "./pending-rpc.ts";
import { randomUUID } from "node:crypto";
import { browserFileOutputLimit, browserOutputLimit, type BrowserOperation, type BrowserResult } from "@alter/node-protocol";
import type { NodePeer } from "./nodes.ts";

type Pending = { peer: NodePeer; chunks: string[]; length: number; limit: number };

export class NodeBrowser {
  private pending = new PendingRpc<string, Pending>();

  async call(peer: NodePeer, operation: BrowserOperation, timeoutMs: number, signal?: AbortSignal) {
    if (!peer.open()) throw new Error("电脑不在线，无法使用浏览器");
    const callId = randomUUID();
    const limit = operation.command === "read_output" ? browserFileOutputLimit : browserOutputLimit;
    return this.pending.request(callId, { peer, chunks: [], length: 0, limit }, timeoutMs,
      new Error("等待电脑上的浏览器响应超时"), () => peer.send({ type: "browser.call", callId, timeoutMs, operation }),
      { signal, cancelled: new Error("浏览器调用已取消"), cancel() { if (peer.open()) peer.send({ type: "browser.cancel", callId }); } });
  }

  disconnect(peer: NodePeer) {
    this.pending.disconnect(peer, new Error("电脑连接已断开，浏览器调用未收到结果"));
  }

  receive(peer: NodePeer, result: BrowserResult) {
    const pending = this.pending.get(result.callId);
    if (pending?.peer !== peer) return;
    if ("error" in result) return pending.reject(new Error(result.error));
    pending.length += result.output.length;
    if (pending.length > pending.limit) return pending.reject(new Error("浏览器响应过大"));
    pending.chunks.push(result.output);
    if (!result.more) pending.resolve(pending.chunks.join(""));
  }
}
