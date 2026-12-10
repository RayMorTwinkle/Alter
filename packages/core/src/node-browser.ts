import { randomUUID } from "node:crypto";
import { browserFileOutputLimit, browserOutputLimit, type BrowserOperation, type BrowserResult } from "@alter/node-protocol";
import type { NodePeer } from "./nodes.ts";

type Pending = { peer: NodePeer; chunks: string[]; length: number; limit: number;
  resolve(output: string): void; reject(error: Error): void };

export class NodeBrowser {
  private pending = new Map<string, Pending>();

  async call(peer: NodePeer, operation: BrowserOperation, timeoutMs: number, signal?: AbortSignal) {
    if (!peer.open()) throw new Error("电脑不在线，无法使用浏览器");
    if (signal?.aborted) throw new Error("浏览器调用已取消");
    const callId = randomUUID();
    let cancel: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        const abort = (message: string) => {
          reject(new Error(message));
          if (peer.open()) peer.send({ type: "browser.cancel", callId });
        };
        cancel = () => abort("浏览器调用已取消");
        timer = setTimeout(() => abort("等待电脑上的浏览器响应超时"), timeoutMs);
        const limit = operation.command === "read_output" ? browserFileOutputLimit : browserOutputLimit;
        this.pending.set(callId, { peer, resolve, reject, chunks: [], length: 0, limit });
        signal?.addEventListener("abort", cancel, { once: true });
        peer.send({ type: "browser.call", callId, timeoutMs, operation });
      });
    } finally {
      clearTimeout(timer);
      if (cancel) signal?.removeEventListener("abort", cancel);
      this.pending.delete(callId);
    }
  }

  disconnect(peer: NodePeer) {
    for (const pending of this.pending.values()) {
      if (pending.peer === peer) pending.reject(new Error("电脑连接已断开，浏览器调用未收到结果"));
    }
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
