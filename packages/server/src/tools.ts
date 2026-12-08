import type { AlterPlugin, CapabilityTool } from "@alter/core";
import type { NodeAdapterToolReport } from "@alter/node-protocol";

function detail(name: string, description = "", parameters: Record<string, unknown> = {}, effect?: string): CapabilityTool {
  return { name, description, parameters, ...(effect !== undefined && { effect }), usedBy: ["main", "task"] };
}

export function pluginTools({ capability, tools }: Pick<AlterPlugin, "capability" | "tools">): CapabilityTool[] {
  const effects = new Map(capability.actions.map(action => [capability.id + "_" + action.name, action.effect]));
  return tools.map(tool => detail(tool.name, tool.description, tool.parameters as Record<string, unknown>, effects.get(tool.name)));
}

export function declaredTools(id: string, tools: readonly NodeAdapterToolReport[], actionName = (name: string) => name): CapabilityTool[] {
  return tools.map(tool => detail(id + "_" + actionName(tool.name), tool.description, tool.inputSchema, tool.effect ?? tool.defaultEffect));
}
