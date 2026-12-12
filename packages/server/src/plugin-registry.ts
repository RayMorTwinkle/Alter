import type { AlterApp, CapabilityTool, CapabilityTools, CatalogItem, PluginView, PluginWebExtensions } from "@alter/core";
import { HttpError } from "./static.ts";

export type ListedNode = Awaited<ReturnType<AlterApp["nodes"]["all"]>>[number];

export type PluginHandle = {
  check(): Promise<PluginView>;
  patch(input: Record<string, unknown>): Promise<PluginView>;
};

export type PluginCatalogEntry = {
  item: CatalogItem;
  listTools?: () => CapabilityTools["tools"];
};

export type PluginProvider = {
  id: string;
  list?(): PluginView[];
  owns?(pluginId: string): boolean;
  get?(pluginId: string): PluginHandle;
  tools?(pluginId: string): CapabilityTool[];
  web?(): PluginWebExtensions[];
  catalog?(app: AlterApp, nodes: ListedNode[]): Promise<PluginCatalogEntry[]> | PluginCatalogEntry[];
  subscribe?(listener: () => void): () => void;
  start?(): Promise<unknown>;
  close?(): Promise<unknown>;
};

export function createPluginRegistry(providers: readonly PluginProvider[]) {
  return {
    providers,
    list(): PluginView[] {
      return providers.flatMap(provider => provider.list?.() ?? []);
    },
    get(id: string): PluginHandle {
      const owner = providers.find(provider => provider.owns?.(id));
      if (!owner?.get) throw new HttpError(404, "Unknown plugin");
      return owner.get(id);
    },
    tools(id: string): CapabilityTool[] {
      const owner = providers.find(provider => provider.owns?.(id));
      return owner?.tools?.(id) ?? [];
    },
    web(): PluginWebExtensions[] {
      return providers.flatMap(provider => provider.web?.() ?? []);
    },
    async catalogEntries(app: AlterApp, nodes: ListedNode[]): Promise<PluginCatalogEntry[]> {
      const batches = await Promise.all(providers.map(provider => provider.catalog?.(app, nodes) ?? []));
      return batches.flat();
    },
    subscribe(listener: () => void) {
      const stops = providers.flatMap(provider => provider.subscribe ? [provider.subscribe(listener)] : []);
      return () => { for (const stop of stops) stop(); };
    },
    async start() {
      const results = [];
      for (const provider of providers) {
        if (provider.start) results.push(await provider.start());
      }
      return results;
    },
    async close() {
      for (const provider of [...providers].reverse()) {
        if (provider.close) await provider.close();
      }
    },
  };
}

export type PluginRegistry = ReturnType<typeof createPluginRegistry>;
