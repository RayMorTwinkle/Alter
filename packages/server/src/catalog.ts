import type { AlterApp, CatalogItem } from "@alter/core";
import type { WebPluginManager } from "./plugins.ts";

const brain = { type: "brain" } as const;
const placementFor = (node: { id: string; name: string }) => ({ type: "node" as const, nodeId: node.id, nodeName: node.name });
const registers = (tools = 0, sources = 0, channels = 0) => ({ mainTools: tools, taskTools: tools, sources, channels });
const stateFor = (state: CatalogItem["state"] | "connecting") => state === "connecting" ? "pending" : state;

export async function catalog(app: AlterApp, plugins?: WebPluginManager): Promise<CatalogItem[]> {
  const nodes = await app.nodes.all();
  const items: CatalogItem[] = [];
  const builtin = plugins?.builtin?.() ?? plugins?.list() ?? [];
  const manifests = app.capabilities.manifests;
  for (const { id, name, provides, enabled, status } of builtin) {
    const manifest = manifests.find(cap => cap.id === id);
    const tools = manifest?.actions.length ?? 0;
    if (id === "browser" && enabled && manifest) {
      const locations = await app.capabilities.locations(manifest, nodes);
      for (const node of nodes.filter(n => locations.nodes.includes(n.id))) {
        items.push({ id: "browser-" + node.id, name, kind: "builtin", placement: placementFor(node),
          enabled, state: "ok", registers: registers(tools) });
      }
      if (locations.server || !locations.nodes.length) {
        const state = locations.server ? "ok" : status.state === "ok" ? "error" : stateFor(status.state);
        const detail = status.detail ?? (state === "error" ? "没有可用的浏览器位置" : undefined);
        items.push({ id, name, kind: "builtin", placement: brain, enabled, state,
          registers: registers(locations.server ? tools : 0), ...(!locations.server && detail && { detail }) });
      }
      continue;
    }
    items.push({ id, name, kind: "builtin", placement: brain, enabled, state: enabled ? stateFor(status.state) : "off",
      registers: enabled && manifest ? registers(tools, id === "sources" ? 0 : provides.sources.length, provides.channels.length) : registers(),
      ...(status.detail && { detail: status.detail }) });
  }
  const sourceHost = builtin.find(p => p.id === "sources");
  for (const { id, name, enabled, status } of plugins?.sources?.list() ?? []) {
    const active = enabled && sourceHost?.enabled === true;
    const ready = active && sourceHost.status.state === "ok";
    const state = !active ? "off" : !ready ? stateFor(sourceHost.status.state) : status.error ? "error" : "ok";
    const detail = ready ? status.error : active ? sourceHost.status.detail : undefined;
    items.push({ id, name, kind: "source", placement: brain, enabled: active, state,
      registers: registers(0, ready ? 1 : 0), ...(detail && { detail }) });
  }
  for (const { capabilityId: id, name, kind, enabled, status, tools } of plugins?.adapters?.list() ?? []) {
    items.push({ id, name, kind, placement: brain, enabled, state: stateFor(status.state),
      registers: registers(enabled && status.state === "ok" ? tools.length : 0), ...(status.detail && { detail: status.detail }) });
  }
  for (const node of nodes) for (const { capabilityId: id, name, kind, enabled, state, tools, detail } of node.adapters ?? []) {
    items.push({ id, name, kind, placement: placementFor(node), enabled, state: stateFor(state),
      registers: registers(enabled && state === "ok" ? tools.length : 0), ...(detail && { detail }) });
  }
  const ext = plugins?.ext;
  const community = new Map(ext?.views().map(view => [view.id, view]));
  for (const { id: pluginId, status, manifest } of ext?.list() ?? []) {
    const id = "ext-" + pluginId;
    const view = community.get(id);
    const state = status === "pending" ? "pending" : stateFor(view?.status.state ?? "error");
    const enabled = status === "enabled";
    const tools = manifests.find(cap => cap.id === id)?.actions.length ?? 0;
    items.push({ id, name: manifest.displayName, description: manifest.description, kind: "community", placement: brain,
      enabled, state, registers: state === "ok" ? registers(tools, manifest.sources.length) : registers(),
      ...(state !== "ok" && { detail: view?.status.detail ?? status }) });
  }
  return items;
}
