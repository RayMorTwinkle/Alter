import type { Effect, HostCapability, HostDeclaration, SourceEvent } from "@alter/node-protocol";

export type NodeBinding = {
  hostCapabilities: HostDeclaration[];
  defaultGrants?: HostCapability[];
  sources: {
    sourceId: string;
    bypassDisabled?: boolean;
    handle(nodeId: string, event: SourceEvent, receivedAt: number, signal: AbortSignal): Promise<"consume" | "triage">;
  }[];
  tools: {
    name: string;
    caller: "adapter" | "user";
    effect: Effect;
    allowErroredPlugin?: boolean;
    errorSuffix?: string;
    validOutput(output: string): Promise<boolean>;
  }[];
};
