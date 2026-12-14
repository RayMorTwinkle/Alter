import type { Effect, HostCapability, HostDeclaration, NodeSource, SourceEvent } from "@alter/node-protocol";
import type { PluginNotifications } from "./notifications.ts";

export type NodeSourceHandler = {
  id: string;
  hostCapabilities?: HostDeclaration[];
  defaultGrants?: HostCapability[];
  /** Optional Brain-side adapter and result checks. Only the node grants direct access. */
  toolAdapter?(tool: string): {
    caller: "adapter" | "user";
    effect: Effect;
    allowErroredPlugin?: boolean;
    errorSuffix?: string;
    validOutput(output: string): boolean;
  } | undefined;
  match(source: NodeSource): boolean;
  /** Allow delivering urgent notifications even when the source's triage stream is disabled. */
  bypassDisabled?: boolean;
  /** Returns true when consumed as a notification-only event; false to also pass into triage. */
  handle(notifications: PluginNotifications, nodeId: string, event: SourceEvent, receivedAt: number): Promise<boolean>;
};

export class NodeSourceHandlerRegistry {
  private readonly handlers = new Map<string, NodeSourceHandler>();

  register(handler: NodeSourceHandler) {
    this.handlers.set(handler.id, handler);
    return () => { this.handlers.delete(handler.id); };
  }

  get(id: string) { return this.handlers.get(id); }

  find(source: NodeSource): NodeSourceHandler | undefined {
    for (const handler of this.handlers.values()) {
      if (handler.match(source)) return handler;
    }
  }
}

export const nodeSourceHandlers = new NodeSourceHandlerRegistry();
