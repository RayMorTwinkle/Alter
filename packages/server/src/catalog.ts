import { nodeAdapterActionName, type AlterApp, type CapabilityTools, type CatalogItem } from "@alter/core";
import { isPlaywrightBackend } from "@alter/node-protocol";
import type { WebPluginManager } from "./plugins.ts";
import { createBrowserPlugin } from "@alter/plugin-browser";
import { browserNodeTools, declaredTools, pluginTools } from "./tools.ts";

const brain = { type: "brain" } as const;
const placementFor = (node: { id: string; name: string }) => ({ type: "node" as const, nodeId: node.id, nodeName: node.name });
const registers = (tools = 0, sources = 0, channels = 0, skills = 0) => ({ mainTools: tools, taskTools: tools, sources, channels, skills });
const stateFor = (state: CatalogItem["state"] | "connecting") => state === "connecting" ? "pending" : state;

async function catalogEntries(app: AlterApp, plugins?: WebPluginManager) {
  const nodes = await app.nodes.all();
  const entries: { item: CatalogItem; listTools?: () => CapabilityTools["tools"] }[] = [];
  const add = (item: CatalogItem, listTools?: () => CapabilityTools["tools"]) => entries.push({ item, listTools });
  const builtin = plugins?.builtin?.() ?? plugins?.list() ?? [];
  const manifests = app.capabilities.manifests;
  for (const { id, name, provides, enabled, status } of builtin) {
    const manifest = manifests.find(cap => cap.id === id);
    const tools = manifest?.actions.length ?? 0;
    const skills = enabled ? provides.skills.length : 0;
    const listTools = () => plugins?.tools(id) ?? [];
    if (id === "browser" && enabled && manifest) {
      const locations = await app.capabilities.locations(manifest, nodes);
      const egoTools = pluginTools(createBrowserPlugin());
      const setup = listTools().filter(tool => tool.name === "browser_setup");
      const browserNodes = manifest.runsOn === "server" ? [] : nodes.filter(node => node.online &&
        (locations.nodes.includes(node.id) || isPlaywrightBackend(node.browser?.backend)));
      for (const node of browserNodes) {
        const playwright = node.browser && isPlaywrightBackend(node.browser.backend) ? node.browser : undefined;
        const list = playwright ? browserNodeTools(playwright.tools) : egoTools;
        const failed = playwright?.checks.find(check => !check.ok);
        add({ id: "browser-" + node.id, name, kind: "builtin", placement: placementFor(node),
          enabled, state: failed ? "needs-config" : "ok", registers: { ...registers(list.length), mainTools: 0 },
          ...(failed?.detail && { detail: failed.detail }) }, () => list);
      }
      const state = locations.server || browserNodes.length ? "ok" : status.state === "ok" ? "error" : stateFor(status.state);
      const detail = status.detail ?? (state === "error" ? "没有可用的浏览器位置" : undefined);
      const list = [...(locations.server ? egoTools : []), ...setup];
      const counts = registers(locations.server ? egoTools.length : 0, 0, 0, skills);
      counts.mainTools = setup.length;
      add({ id, name, kind: "builtin", placement: brain, enabled, state, registers: counts,
        ...(!locations.server && detail && { detail }) }, () => list);
      continue;
    }
    add({ id, name, kind: "builtin", placement: brain, enabled, state: enabled ? stateFor(status.state) : "off",
      registers: enabled && manifest ? registers(tools, id === "sources" ? 0 : provides.sources.length, provides.channels.length, skills)
        : registers(0, 0, 0, skills),
      ...(status.detail && { detail: status.detail }) }, listTools);
  }
  const sourceHost = builtin.find(p => p.id === "sources");
  for (const { id, name, enabled, status } of plugins?.sources?.list() ?? []) {
    const active = enabled && sourceHost?.enabled === true;
    const ready = active && sourceHost.status.state === "ok";
    const state = !active ? "off" : !ready ? stateFor(sourceHost.status.state) : status.error ? "error" : "ok";
    const detail = ready ? status.error : active ? sourceHost.status.detail : undefined;
    add({ id, name, kind: "source", placement: brain, enabled: active, state,
      registers: registers(0, ready ? 1 : 0), ...(detail && { detail }) });
  }
  for (const node of nodes) for (const source of node.sources ?? []) {
    add({ id: source.id, name: source.name, kind: "source", placement: source.placement, enabled: source.enabled,
      online: source.online, adapterId: source.adapterId,
      state: !source.enabled ? "off" : source.online ? "ok" : "error",
      registers: registers(0, source.enabled && source.online ? 1 : 0), ...(source.status.error && { detail: source.status.error }) });
  }
  for (const { capabilityId: id, name, kind, enabled, status, tools } of plugins?.adapters?.list() ?? []) {
    add({ id, name, kind, placement: brain, enabled, state: stateFor(status.state),
      registers: registers(enabled && status.state === "ok" ? tools.length : 0), ...(status.detail && { detail: status.detail }) },
      () => declaredTools(id, tools));
  }
  for (const node of nodes) for (const { capabilityId: id, name, kind, enabled, state, tools, detail } of app.nodes.adapters.inventory(node.id)) {
    if (!node.online && kind !== "native") continue;
    add({ id, name, kind, placement: placementFor(node), enabled, online: node.online, state: !node.online && enabled ? "error" : stateFor(state),
      registers: registers(enabled && state === "ok" ? tools.filter(tool => tool.effect !== undefined).length : 0), ...(detail && { detail }) },
      () => declaredTools(id, tools, name => nodeAdapterActionName(id, name)));
  }
  const ext = plugins?.ext;
  const community = new Map(ext?.views().map(view => [view.id, view]));
  for (const { id: pluginId, status, manifest } of ext?.list() ?? []) {
    const id = "ext-" + pluginId;
    const view = community.get(id);
    const state = status === "pending" ? "pending" : stateFor(view?.status.state ?? "error");
    const enabled = status === "enabled";
    const tools = manifests.find(cap => cap.id === id)?.actions.length ?? 0;
    add({ id, name: manifest.displayName, description: manifest.description, kind: "community", placement: brain,
      enabled, state, registers: state === "ok" ? registers(tools, manifest.sources.length) : registers(),
      ...(state !== "ok" && { detail: view?.status.detail ?? status }) }, () => declaredTools(id, manifest.tools));
  }
  return entries;
}

export async function catalog(app: AlterApp, plugins?: WebPluginManager): Promise<CatalogItem[]> {
  return (await catalogEntries(app, plugins)).map(({ item }) => item);
}

export async function capabilityTools(app: AlterApp, plugins?: WebPluginManager): Promise<CapabilityTools[]> {
  const entries = (await catalogEntries(app, plugins)).map(({ item, listTools }) => ({ id: item.id, tools: listTools?.() ?? [] }));
  const declared = new Set(entries.flatMap(({ tools }) => tools.map(tool => tool.name)));
  return [...entries, { id: "core", tools: app.coreTools().filter(tool => !declared.has(tool.name)) }];
}
