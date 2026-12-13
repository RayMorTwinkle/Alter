import type { AlterPlugin, CapabilityTool } from "@alter/core";
import { existingToolParameters } from "@alter/plugin-browser";
import { browserToolName, type BrowserToolReport, type NodePluginToolReport } from "@alter/node-protocol";

function detail(name: string, description = "", parameters: Record<string, unknown> = {}, effect?: string): CapabilityTool {
  return { name, description, parameters, ...(effect !== undefined && { effect }), usedBy: ["main", "task"] };
}

export function pluginTools({ capability, tools, command }: Pick<AlterPlugin, "capability" | "tools" | "command">): CapabilityTool[] {
  const effects = new Map(capability.actions.map(action => [capability.id + "_" + action.name, action]));
  return tools.map(tool => {
    const action = effects.get(tool.name);
    const value = detail(tool.name, tool.description, tool.parameters as Record<string, unknown>, action?.effect);
    if (action?.mainOnly) value.usedBy = ["main"];
    else if (command && command.exclusive !== false) value.usedBy = ["task"];
    return value;
  });
}

export function declaredTools(id: string, tools: readonly NodePluginToolReport[], actionName = (name: string) => name): CapabilityTool[] {
  return tools.map(tool => detail(id + "_" + actionName(tool.name), tool.description, tool.inputSchema, tool.effect ?? tool.defaultEffect));
}

export function browserNodeTools(tools: BrowserToolReport[]): CapabilityTool[] {
  return tools.map(tool => ({ ...detail(browserToolName(tool.name), tool.description, existingToolParameters(tool), tool.effect),
    usedBy: ["task"] }));
}
