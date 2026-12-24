import type { Effect, JsonObject, Manifest, OfferedTool, ToolSet } from "@alter/plugin-sdk";
import { permitsBorrow, ToolLocations, type AlterPlugin } from "./capabilities.ts";
import type { CommandDeclaration, CommandSubcommand } from "./commands.ts";
import type { NodeHub } from "./nodes.ts";
import { reply, type ToolRegistration, type Tx } from "./runtime.ts";
import { toolArgumentError } from "./tool-validation.ts";

/** How ToolLocations names the Brain itself. Every other location is a node ID. */
export const brainLocation = "server";
const nodeProperty = { type: "string", minLength: 1, description: "Computer name or ID. Omit to select automatically." };
const changed = "执行位置的工具已变更，请重新调用工具";

type Offer = { location: string; revision?: string; tool: OfferedTool; parameters: JsonObject };
type Api = Parameters<ToolRegistration["execute"]>[1];
type Ctx = Parameters<ToolRegistration["execute"]>[2];
export type OfferedExecute = (call: { name: string; args: JsonObject; node: string | null; revision?: string; effect: Effect; timeoutMs?: number },
  api: Api, ctx: Ctx) => ReturnType<ToolRegistration["execute"]>;

function effectOf({ effect, readWhen }: OfferedTool, args: unknown): Effect {
  const input = args as Record<string, unknown> | null;
  return readWhen && Object.entries(readWhen).every(([key, values]) =>
    input && Object.hasOwn(input, key) && values.some(value => value === input[key])) ? "read" : effect;
}
const highest = (effects: Effect[]) => effects.reduce((a, b) => permitsBorrow(a, b) ? a : b);

/** Turn what a plugin offers in each place into one set of tools. A call settles on a place before the broker reviews it. */
export function offeredTools(id: string, { summary, command }: Pick<Manifest, "summary" | "command">, sets: readonly ToolSet[],
  nodes: Pick<NodeHub, "list" | "preferred" | "plugins">, execute: OfferedExecute) {
  const prefix = id + "_";
  const routed = sets.some(set => set.node !== null);
  const offers = new Map<string, Offer[]>();
  for (const { node, revision, tools } of sets) for (const tool of tools) {
    const { properties, required, ...schema } = tool.inputSchema as { properties?: JsonObject; required?: string[] } & JsonObject;
    const needed = [...required ?? [], ...(tool.management ? ["node"] : [])];
    const parameters = !routed ? tool.inputSchema : { ...schema, properties: { ...properties, node: nodeProperty }, ...(needed.length && { required: needed }) };
    const list = offers.get(tool.name) ?? [];
    list.push({ location: node ?? brainLocation, revision: tool.management ? undefined : revision, tool, parameters });
    offers.set(tool.name, list);
  }
  const offerAt = (name: string, location: string | undefined) => offers.get(name)?.find(offer => offer.location === location);

  async function select(tx: Tx, name: string, target?: string) {
    const list = offers.get(name) ?? [];
    const management = list.some(offer => offer.tool.management);
    const ready = (node: string) => management || nodes.plugins.ready(node, id);
    const known = await nodes.list(tx);
    if (target !== undefined) {
      const node = known.find(n => n.id === target) ?? known.find(n => n.name === target);
      if (!node) throw new Error("找不到电脑 " + target);
      if (!node.online) throw new Error(node.name + " 不在线，无法使用 " + prefix + name);
      const offer = offerAt(name, node.id);
      if (!offer || !ready(node.id)) throw new Error(node.name + " 没有提供 " + prefix + name);
      return offer;
    }
    if (management) throw new Error("请用 node 指定要配置的电脑");
    const node = await nodes.preferred(tx, known.filter(n => n.online && offerAt(name, n.id) && ready(n.id)));
    const offer = offerAt(name, node?.id ?? brainLocation);
    if (!offer) throw new Error("没有在线的电脑提供 " + prefix + name);
    return offer;
  }
  const nodeOf = (args: unknown) => {
    const value = (args as { node?: unknown } | null)?.node;
    return typeof value === "string" ? value : undefined;
  };

  const actions: AlterPlugin["capability"]["actions"] = [];
  const tools: ToolRegistration[] = [];
  for (const [name, list] of offers) {
    const variants = [...new Map(list.map(({ tool, parameters }) => [JSON.stringify([tool, parameters]), { tool, parameters }])).values()];
    const first = variants[0]!;
    const schemas = [...new Map(variants.map(v => [JSON.stringify(v.parameters), v.parameters])).values()];
    const descriptions = [...new Set(variants.map(v => v.tool.description))];
    actions.push({ name, effect: highest(variants.map(v => v.tool.effect)), ...(first.tool.management && { mainOnly: true }),
      ...(variants.some(v => v.tool.readWhen) && { effectFor: (args: unknown) => highest(variants.map(v => effectOf(v.tool, args))) }) });
    tools.push({ name: prefix + name,
      description: descriptions.join("\n") + (variants.length > 1 ? "\nIt differs between computers. Specify node to choose one." : ""),
      parameters: schemas.length === 1 ? schemas[0]! : { type: "object", anyOf: schemas },
      ...(variants.every(v => v.tool.replay) && { replay: "safe" }),
      async execute(args, api, ctx) {
        const { location, revision } = await api.commit(async tx => {
          const { byTask, revisions } = await tx.doc(ToolLocations, api.conversationId);
          return { location: byTask[api.taskId], revision: revisions?.[api.taskId] };
        }, ctx);
        const offer = offerAt(name, location);
        if (!offer || offer.revision !== revision) return reply(changed, true);
        const { node: _, ...input } = args as JsonObject;
        return execute({ name, args: routed ? input : args as JsonObject, node: location === brainLocation ? null : location!,
          revision, effect: effectOf(offer.tool, args), timeoutMs: offer.tool.timeoutMs }, api, ctx);
      },
    });
  }

  const declared: CommandDeclaration | undefined = command && {
    name: command.name, description: command.description,
    async subcommands(tx, node, sub) {
      const found = await Promise.all([...offers].map(async ([name, [first]]) => {
        const label = name.replaceAll("_", "-");
        if (first!.tool.management || sub !== undefined && sub !== label) return;
        const offer = await select(tx, name, node).catch(error => { if (sub !== undefined) throw error; });
        const example = command.examples?.[label];
        return offer && { name: label, tool: prefix + name, description: offer.tool.description, parameters: offer.parameters,
          ...(example && { example }), effect: args => effectOf(offer.tool, args) } satisfies CommandSubcommand;
      }));
      return found.filter(item => item !== undefined);
    },
  };
  return {
    capability: { id, ...(summary && { summary }), actions }, tools, command: declared,
    offeredAt: () => ({ server: sets.some(s => s.node === null && s.tools.length), nodes: sets.flatMap(s => s.node !== null && s.tools.length ? [s.node] : []) }),
    selectLocation: async (tx, args, tool) => (await select(tx, tool.slice(prefix.length), nodeOf(args))).location,
    locationPolicy(location, tool, args) {
      const offer = offerAt(tool.slice(prefix.length), location);
      if (!offer) throw new Error(changed);
      const error = toolArgumentError(offer.parameters, args);
      if (error) throw new Error("Invalid arguments for " + tool + ": " + error);
      return { effect: effectOf(offer.tool, args), revision: offer.revision };
    },
  } satisfies AlterPlugin;
}
