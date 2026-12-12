import type { AlterApp, CapabilityTools, CatalogItem } from "@alter/core";
import { builtinCatalogEntries, nodeCatalogEntries, type WebPluginManager } from "./plugins.ts";
import type { PluginCatalogEntry } from "./plugin-registry.ts";

async function catalogEntries(app: AlterApp, plugins?: WebPluginManager): Promise<PluginCatalogEntry[]> {
  const nodes = await app.nodes.all();
  if (plugins?.registry) return plugins.registry.catalogEntries(app, nodes);
  const builtin = plugins ? await builtinCatalogEntries(app, plugins, nodes) : [];
  return [...builtin, ...nodeCatalogEntries(nodes)];
}

export async function catalog(app: AlterApp, plugins?: WebPluginManager): Promise<CatalogItem[]> {
  return (await catalogEntries(app, plugins)).map(({ item }) => item);
}

export async function capabilityTools(app: AlterApp, plugins?: WebPluginManager): Promise<CapabilityTools[]> {
  const entries = (await catalogEntries(app, plugins)).map(({ item, listTools }) => ({ id: item.id, tools: listTools?.() ?? [] }));
  const declared = new Set(entries.flatMap(({ tools }) => tools.map(tool => tool.name)));
  return [...entries, { id: "core", tools: app.coreTools().filter(tool => !declared.has(tool.name)) }];
}
