import type { SettingsApproval } from "./settings.ts";
import type { Attachment, AttachmentStore, FileDelivery } from "./attachments.ts";
import type { ApprovalCall, ApprovalContext } from "./approval-model.ts";
import type { PermissionItem } from "./state.ts";
import type { CommandDeclaration } from "./commands.ts";
import { conversationDoc, type Conversation, type ConversationDocToken, type ConversationId, type JsonObject, type ToolRegistration, type Tx } from "./runtime.ts";

export type Effect = "read" | "write" | "irreversible";
const effects = ["read", "write", "irreversible"] as const;
export function normalizeEffect(value: unknown): Effect {
  return value === "read" || value === "write" ? value : "irreversible";
}

export function permitsBorrow(ceiling: string, effect: Effect) {
  return effects.indexOf(normalizeEffect(effect)) <= effects.findIndex(e => e === ceiling);
}
type ActionPolicy = { effect: Effect; mainOnly?: true; effectFor?(args: unknown): Effect; reviewScope?(args: unknown): PermissionItem | undefined;
  explicitApproval?(args: unknown): { preview?: SettingsApproval; digest?: string } | undefined };
export function actionEffect(policy: ActionPolicy | undefined, args: unknown): Effect {
  return normalizeEffect(policy?.effectFor?.(args) ?? policy?.effect);
}
export type ToolAction = ActionPolicy & { capability: string; action: string };
export type Capability = {
  id: string;
  summary?: string;
  cloud?: false;
  proactiveRead?: true;
  runsOn?: "server" | "node" | "both";
  actions: (ActionPolicy & { name: string })[];
};

export type ExternalEvent = {
  source: string; kind: string; summary: string; ref: string; deliveryKey?: string; at: number; untrusted: true;
  title?: string; author?: "external" | "user"; chatId?: string; contact?: string; contactName?: string; text?: string;
};

export { externalEventTitle } from "@alter/plugin-sdk";

export type WatchWhere = { channel: string; chatId?: string; contact?: string };
export type WatchSource = {
  authorize(where: WatchWhere): Promise<void>;
  poll(where: WatchWhere, since: number, until: number): Promise<ExternalEvent[]>;
};
export type PluginHost = Partial<import("./host-ai.ts").PluginAI> & { attachments?: AttachmentStore;
  notifications?: import("./notifications.ts").PluginNotifications;
  main?: Pick<Conversation, "id" | "commit">;
  snapshot?<T extends JsonObject>(doc: ConversationDocToken<T>, id: ConversationId): Promise<Readonly<T> | undefined>;
  receivedAttachments?(source: string, ref: string, files: Attachment[], rejected: number, summary: string): Promise<void>;
  watching?(event: ExternalEvent): Promise<boolean>;
  emit(event: ExternalEvent): Promise<void> };
export type DescribeState = {
  conversationId: ConversationId;
  location?: string;
  snapshot<T extends JsonObject>(doc: ConversationDocToken<T>): Promise<Readonly<T> | undefined>;
};
export type ScheduleEvents = {
  get(id: string): { start: number; end: number } | undefined;
  subscribe(listener: (id: string) => void): () => void;
};
export type AlterPlugin = {
  hostCapabilities?: import("@alter/node-protocol").HostDeclaration[];
  capability: Capability;
  tools: ToolRegistration[];
  command?: CommandDeclaration;
  serverAvailable?(): boolean | Promise<boolean>;
  // Where the current tools run, when the plugin decides that itself.
  offeredAt?(): { server: boolean; nodes: string[] };
  // Pin an automatically routed tool to one host before the Broker reviews it.
  selectLocation?(tx: Tx, args: unknown, tool: string): Promise<string>;
  locationPolicy?(location: string, tool: string, args: unknown): { effect: Effect; revision?: string };
  fileDelivery?: FileDelivery;
  // Return identifying metadata only. Never pass message bodies, snapshots or tool output.
  describe?(call: ApprovalCall, state: DescribeState): ApprovalContext | undefined | Promise<ApprovalContext | undefined>;
  ownMessages?(since: number, until: number): Promise<{ id: string; text: string; at: number }[]>;
  watchSource?: WatchSource;
  agenda?(days?: number): { id: string; title: string; start: number; end: number }[];
  scheduleEvents?: ScheduleEvents;
  onTaskEnd?(conversation: Pick<Conversation, "id" | "commit">): Promise<void>;
  start?(host: PluginHost): Promise<() => Promise<void>>;
};

export const ToolLocations = conversationDoc<{ byTask: Record<string, string>; revisions?: Record<string, string> }>("tool-locations", () => ({ byTask: {} }));
type LocatedPlugin = { capabilityId: string; enabled: boolean; state: string };
type CapabilityNode = { id: string; online: boolean; cloud?: boolean; capabilities?: string[];
  plugins?: LocatedPlugin[] };

export function createCapabilityRegistry(plugins: readonly AlterPlugin[] = [], demos: readonly Capability[] = []) {
  const pluginIds = new Set(plugins.map(plugin => plugin.capability.id));
  const activeDemos = demos.filter(cap => !pluginIds.has(cap.id));
  const manifests = [...activeDemos, ...plugins.map(plugin => plugin.capability)];
  const toolActions = new Map<string, ToolAction>();
  const ids = new Set<string>();
  for (const capability of manifests) {
    if (ids.has(capability.id)) throw new Error(`Duplicate capability: ${capability.id}`);
    ids.add(capability.id);
    for (const { name: action, ...policy } of capability.actions) {
      const name = `${capability.id}_${action}`;
      if (toolActions.has(name)) throw new Error(`Duplicate tool: ${name}`);
      if (!effects.includes(policy.effect)) throw new Error(`Unsupported effect for ${name}`);
      toolActions.set(name, { capability: capability.id, action, ...policy });
    }
  }
  const descriptions = new Map<string, NonNullable<AlterPlugin["describe"]>>();
  const providers = new Map(plugins.map(plugin => [plugin.capability.id, plugin]));
  const commands = new Map<string, CommandDeclaration>();
  const commandCapabilities = new Map<string, string>();
  for (const { capability, tools, describe, command } of plugins) {
    const names = new Set(tools.map(tool => tool.name));
    if (names.size !== tools.length || names.size !== capability.actions.length ||
        tools.some(tool => toolActions.get(tool.name)?.capability !== capability.id)) {
      throw new Error(`Tools must match the actions declared by ${capability.id}`);
    }
    if (describe) for (const name of names) descriptions.set(name, describe);
    if (command) {
      if (commands.has(command.name)) throw new Error("Duplicate command: " + command.name);
      commands.set(command.name, command);
      commandCapabilities.set(capability.id, command.name);
    }
  }
  async function describe(call: ApprovalCall, state: DescribeState) {
    const lookup = descriptions.get(call.tool);
    if (!lookup) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 5000).unref(); });
      return await Promise.race([lookup(structuredClone(call), state), deadline]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }
  async function locations(capability: Capability, nodes: CapabilityNode[]) {
    const offered = providers.get(capability.id)?.offeredAt?.();
    if (offered) return { server: offered.server, nodes: nodes.filter(node => node.online && offered.nodes.includes(node.id)).map(node => node.id) };
    const server = capability.runsOn !== "node" && (await providers.get(capability.id)?.serverAvailable?.() ?? true);
    const eligible = capability.runsOn === "node" || capability.runsOn === "both"
      ? nodes.filter(node => node.online && (!node.cloud || capability.cloud !== false) && (node.capabilities?.includes(capability.id) ||
        node.plugins?.some(plugin => plugin.enabled && plugin.state === "ok" && plugin.capabilityId === capability.id))) : [];
    return { server, nodes: eligible.map(node => node.id) };
  }
  const selector = (id: string) => providers.get(id)?.selectLocation;
  const locationPolicy = (id: string) => providers.get(id)?.locationPolicy;
  return { manifests, toolActions, activeDemos, commands, commandCapabilities, describe, locations, selector, locationPolicy };
}
export type CapabilityRegistry = ReturnType<typeof createCapabilityRegistry>;
