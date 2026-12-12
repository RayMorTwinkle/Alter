import type { NodeSource, SourceEvent } from "@alter/node-protocol";
import type { Tx } from "./runtime.ts";

export type NodeSourceHandler = {
  id: string;
  match(source: NodeSource): boolean;
  /** Allow delivering urgent notifications even when the source's triage stream is disabled. */
  bypassDisabled?: boolean;
  /** Returns true when consumed as a notification-only event; false to also pass into triage. */
  handle(tx: Tx, nodeId: string, event: SourceEvent, receivedAt: number): Promise<boolean>;
};

export class NodeSourceHandlerRegistry {
  private readonly handlers = new Map<string, NodeSourceHandler>();

  register(handler: NodeSourceHandler) {
    this.handlers.set(handler.id, handler);
    return () => { this.handlers.delete(handler.id); };
  }

  find(source: NodeSource): NodeSourceHandler | undefined {
    for (const handler of this.handlers.values()) {
      if (handler.match(source)) return handler;
    }
  }
}

export const nodeSourceHandlers = new NodeSourceHandlerRegistry();
