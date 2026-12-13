import type { SettingsApproval } from "./settings.ts";
import type { Attachment, AttachmentStore, FileDelivery } from "./attachments.ts";
import { obj, str } from "@earendil-works/pi-schema";
import type { ApprovalCall, ApprovalContext } from "./approval-model.ts";
import type { PermissionItem } from "./state.ts";
import type { CommandDeclaration } from "./commands.ts";
import { conversationDoc, defineExtension, defineTool, reply, type Conversation, type ConversationDocToken, type ConversationId, type JsonObject, type ToolRegistration, type Tx } from "./runtime.ts";

export type Effect = "read" | "write" | "irreversible";
const effects = ["read", "write", "irreversible"] as const;
export function normalizeEffect(value: unknown): Effect {
  if (value === "write-local" || value === "external-send") return "write";
  return value === "read" || value === "write" ? value : "irreversible";
}

export function permitsBorrow(ceiling: string, effect: Effect) {
  const limit = ceiling === "write-local" || ceiling === "external-send" ? "write" : ceiling;
  return effects.indexOf(normalizeEffect(effect)) <= effects.findIndex(e => e === limit);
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
  runsOn?: "server" | "node" | "both";
  /** Legacy manifest field. Enabled plugin actions are leasable (ADR-0012). */
  mainLeasable?: boolean;
  actions: (ActionPolicy & { name: string })[];
};

export const demoManifests: Capability[] = [
  { id: "calendar", summary: "calendar（示例日历，仅标题）", mainLeasable: true, actions: [
    { name: "list", effect: "read" }, { name: "create", effect: "write" },
    { name: "update", effect: "write" },
  ] },
  { id: "notes", summary: "notes（示例笔记 welcome）", mainLeasable: true, actions: [{ name: "read", effect: "read" }] },
  { id: "outbox", summary: "outbox（模拟发送）", mainLeasable: true, actions: [{ name: "send", effect: "write" }] },
];

export type ExternalEvent = {
  source: string; kind: string; summary: string; ref: string; at: number; untrusted: true;
  title?: string; author?: "external" | "user"; chatId?: string; contact?: string; contactName?: string; text?: string;
};

export function externalEventTitle(sourceName: string, itemTitle?: string) {
  const title = itemTitle?.replace(/\s+/g, " ").trim();
  if (!title) return undefined;
  const display = `${sourceName} · ${title}`;
  const limit = 200;
  return display.length <= limit ? display : display.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export type WatchWhere = { channel: string; chatId?: string; contact?: string };
export type WatchSource = {
  authorize(where: WatchWhere): Promise<void>;
  poll(where: WatchWhere, since: number, until: number): Promise<ExternalEvent[]>;
};
export type PluginHost = { attachments?: AttachmentStore;
  notifications?: import("./notifications.ts").PluginNotifications;
  main?: Pick<Conversation, "id" | "commit">;
  snapshot?<T extends JsonObject>(doc: ConversationDocToken<T>, id: ConversationId): Promise<Readonly<T> | undefined>;
  receivedAttachments?(source: string, ref: string, files: Attachment[], rejected: number, summary: string): Promise<void>;
  watching?(event: ExternalEvent): Promise<boolean>;
  emit(event: ExternalEvent, accept?: (tx: Tx) => Promise<boolean>): Promise<void> };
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
  capability: Capability;
  tools: ToolRegistration[];
  command?: CommandDeclaration;
  serverAvailable?(): boolean | Promise<boolean>;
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
  /** @deprecated Use scheduleEvents. */
  calendarEvents?: ScheduleEvents;
  onTaskEnd?(conversation: Pick<Conversation, "id" | "commit">): Promise<void>;
  start?(host: PluginHost): Promise<() => Promise<void>>;
};

export const ToolLocations = conversationDoc<{ byTask: Record<string, string>; revisions?: Record<string, string> }>("tool-locations", () => ({ byTask: {} }));
type LocatedPlugin = { capabilityId: string; enabled: boolean; state: string };
type CapabilityNode = { id: string; online: boolean; cloud?: boolean; capabilities?: string[];
  plugins?: LocatedPlugin[] };

// Demos keep the CLI and offline tests self-contained. A real host turns them off so a
// simulated send is never an alternative to a real one.
export function createCapabilityRegistry(plugins: readonly AlterPlugin[] = [], demos = true) {
  const pluginIds = new Set(plugins.map(plugin => plugin.capability.id));
  const activeDemos = demos ? demoManifests.filter(cap => !pluginIds.has(cap.id)) : [];
  const manifests = [...activeDemos, ...plugins.map(plugin => plugin.capability)];
  const toolActions = new Map<string, ToolAction>();
  const ids = new Set<string>();
  const reserved = new Set(["send_file", "view_image", "dispatch_task", "node_sessions", "node_status", "task_status", "task_message", "task_stop", "enable_tool", "feedback_answer", "digest_source", "finish", "sleep", "watch", "watch_list", "watch_cancel", "read_skill"]);
  for (const capability of manifests) {
    if (ids.has(capability.id)) throw new Error(`Duplicate capability: ${capability.id}`);
    ids.add(capability.id);
    for (const { name: action, ...policy } of capability.actions) {
      const name = `${capability.id}_${action}`;
      if (reserved.has(name) || toolActions.has(name)) throw new Error(`Duplicate tool: ${name}`);
      if (!effects.includes(policy.effect)) throw new Error(`Unsupported effect for ${name}`);
      toolActions.set(name, { capability: capability.id, action, ...policy });
    }
  }
  const descriptions = new Map<string, NonNullable<AlterPlugin["describe"]>>();
  const providers = new Map(plugins.map(plugin => [plugin.capability.id, plugin]));
  const commands = new Map<string, CommandDeclaration>();
  const commandCapabilities = new Map<string, string>();
  const exclusiveCommandCapabilities = new Set<string>();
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
      if (command.exclusive !== false) exclusiveCommandCapabilities.add(capability.id);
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
    const server = capability.runsOn !== "node" && (await providers.get(capability.id)?.serverAvailable?.() ?? true);
    const eligible = capability.runsOn === "node" || capability.runsOn === "both"
      ? nodes.filter(node => node.online && (!node.cloud || capability.id !== "browser") && (node.capabilities?.includes(capability.id) ||
        node.plugins?.some(plugin => plugin.enabled && plugin.state === "ok" && plugin.capabilityId === capability.id))) : [];
    return { server, nodes: eligible.map(node => node.id) };
  }
  const selector = (id: string) => providers.get(id)?.selectLocation;
  const locationPolicy = (id: string) => providers.get(id)?.locationPolicy;
  return { manifests, toolActions, activeDemos, commands, commandCapabilities, exclusiveCommandCapabilities, describe, locations, selector, locationPolicy };
}
export type CapabilityRegistry = ReturnType<typeof createCapabilityRegistry>;
export const { toolActions } = createCapabilityRegistry();

export function createDemoCapabilities(activeDemos = demoManifests) {
  const calendar = new Map<string, string>();
  const notes = new Map<string, string>([["welcome", "Remember the planning meeting."]]);
  const outbox: string[] = [];
  const tools = [
    defineTool({
      name: "calendar_list", description: "List calendar events with their IDs.", parameters: obj({}),
      replay: "safe", execute: async () => reply(JSON.stringify(Object.fromEntries(calendar))),
    }),
    defineTool({
      name: "calendar_create", description: "Create an event and return its ID.", parameters: obj({ title: str() }),
      execute: async ({ title }, api) => {
        const id = `event-${api.taskId}`;
        calendar.set(id, title);
        return reply(id);
      },
    }),
    defineTool({
      name: "calendar_update", description: "Rename an existing event.", parameters: obj({ id: str(), title: str() }),
      execute: async ({ id, title }) => {
        if (!calendar.has(id)) return reply("Unknown event", true);
        calendar.set(id, title);
        return reply(id);
      },
    }),
    defineTool({
      name: "notes_read", description: "Read a note by ID.", parameters: obj({ id: str() }), replay: "safe",
      execute: async ({ id }) => reply(notes.get(id) ?? "Unknown note", !notes.has(id)),
    }),
    defineTool({
      name: "outbox_send", description: "Record a message in the demo outbox.", parameters: obj({ message: str() }),
      execute: async ({ message }) => {
        outbox.push(message);
        return reply("Recorded in outbox");
      },
    }),
  ].filter(tool => activeDemos.some(cap => cap.actions.some(action => tool.name === `${cap.id}_${action.name}`)));
  return { calendar, notes, outbox, tools, extension: defineExtension({ name: "alter.capabilities", tools }) };
}
