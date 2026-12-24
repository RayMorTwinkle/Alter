import type { AlterApp, CapabilityTools, CatalogItem } from "@alter/core";
import type { PluginRegistry } from "./plugin-registry.ts";

async function catalogEntries(app: AlterApp, registry: PluginRegistry) {
  return registry.catalogEntries(app, await app.nodes.all());
}

export async function catalog(app: AlterApp, registry: PluginRegistry): Promise<CatalogItem[]> {
  return (await catalogEntries(app, registry)).map(({ item }) => item);
}

export async function capabilityTools(app: AlterApp, registry: PluginRegistry): Promise<CapabilityTools[]> {
  const entries = (await catalogEntries(app, registry)).map(({ item, listTools }) => ({ id: item.id, tools: listTools?.() ?? [] }));
  const declared = new Set(entries.flatMap(({ tools }) => tools.map(tool => tool.name)));
  return [...entries, { id: "core", tools: app.coreTools().filter(tool => !declared.has(tool.name)) }];
}
