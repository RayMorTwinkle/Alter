import { calendarDescription, calendarInstance, createCalendarPlugin } from "@alter/plugin-calendar";
import { createMailPlugin, mailDescription, mailInstance } from "@alter/plugin-mail";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodePluginActionName, type AlterApp, type CatalogItem } from "@alter/core";
import { isPlaywrightBackend } from "@alter/node-protocol";
import { browserDescription, browserInstance, createBrowserPlugin } from "@alter/plugin-browser";
import { createFeishuConnector, feishuDescription, feishuInstance, feishuOneBrainHint, feishuSetupWeb } from "@alter/plugin-feishu";
import { openAdapters } from "./adapters.ts";
import { describeManaged, managedDefinition } from "./managed-plugins.ts";
import { externalPlugins, repository } from "./ext-plugins.ts";
import { createPluginManager, type PluginDefinition, type PluginManager } from "./plugin-manager.ts";
import { createPluginRegistry, type ListedNode, type PluginCatalogEntry, type PluginProvider, type PluginRegistry } from "./plugin-registry.ts";
import { openSecrets } from "./secrets.ts";
import { browserNodeTools, declaredTools, pluginTools } from "./tools.ts";

export type WebPluginManager = PluginManager & {
  registry: PluginRegistry;
  builtin?: PluginManager["list"];
  subscribeSources?(fn: () => void): () => void;
  ext?: ReturnType<typeof externalPlugins>;
  adapters?: ReturnType<typeof openAdapters>;
};

export const nativePluginSettings = [browserDescription, calendarDescription, feishuDescription, mailDescription,
  ...repository.plugins.filter(s => !s.manifest.node).map(describeManaged)];

const brainPlacement = { type: "brain" } as const;
const placementFor = (node: { id: string; name: string }) => ({ type: "node" as const, nodeId: node.id, nodeName: node.name });
const registers = (tools = 0, sources = 0, channels = 0, skills = 0) => ({ mainTools: tools, taskTools: tools, sources, channels, skills });
const stateFor = (state: CatalogItem["state"] | "connecting") => state === "connecting" ? "pending" : state;

export function nodeCatalogEntries(nodes: ListedNode[]): PluginCatalogEntry[] {
  const entries: PluginCatalogEntry[] = [];
  for (const node of nodes) {
    for (const source of node.sources ?? []) {
      entries.push({
        item: {
          id: source.id, name: source.name, kind: "source", placement: source.placement, enabled: source.enabled,
          online: source.online, adapterId: source.adapterId,
          state: !source.enabled ? "off" : source.online ? "ok" : "error",
          registers: registers(0, source.enabled && source.online ? 1 : 0),
          ...(source.status.error && { detail: source.status.error }),
        },
      });
    }
    for (const { capabilityId: id, name, enabled, state, tools, detail } of node.plugins ?? []) {
      entries.push({
        item: {
          id, name, kind: "native", placement: placementFor(node), enabled, online: node.online,
          state: !node.online && enabled ? "error" : stateFor(state),
          registers: registers(enabled && state === "ok" ? tools.filter(tool => tool.effect !== undefined).length : 0),
          ...(detail && { detail }),
        },
        listTools: () => declaredTools(id, tools, action => nodePluginActionName(id, action)),
      });
    }
  }
  return entries;
}

export async function builtinCatalogEntries(app: AlterApp, manager: Pick<PluginManager, "list" | "tools">, nodes: ListedNode[], definitions: PluginDefinition[]): Promise<PluginCatalogEntry[]> {
  const entries: PluginCatalogEntry[] = [];
  const manifests = app.capabilities.manifests;
  for (const view of manager.list()) {
    const { id, name, provides, enabled, status } = view;
    const manifest = manifests.find(cap => cap.id === id);
    const tools = manifest?.actions.length ?? 0;
    const skills = enabled ? provides.skills.length : 0;
    const listTools = () => manager.tools(id);
    const definition = definitions.find(def => def.description.id === id);
    const dynamic = definition?.dynamicSources?.();
    const custom = definition?.catalog;
    if (custom && enabled && manifest) {
      entries.push(...await custom({ app, nodes, manifest, view, listTools, skills }));
      continue;
    }
    const counts = enabled && manifest ? registers(tools, dynamic ? 0 : provides.sources.length, provides.channels.length, skills)
      : registers(0, 0, 0, skills);
    if (manifest && app.capabilities.commandCapabilities.has(id)) counts.mainTools = manifest.actions.filter(action => action.mainOnly).length;
    entries.push({
      item: {
        id, name, kind: "builtin", placement: brainPlacement, enabled, state: enabled ? stateFor(status.state) : "off",
        registers: counts,
        ...(status.detail && { detail: status.detail }),
      },
      listTools,
    });
    for (const source of dynamic ?? []) {
      const active = enabled && source.enabled;
      const ready = active && status.state === "ok";
      const detail = ready ? source.status.error : active ? status.detail : undefined;
      entries.push({ item: { id: source.id, name: source.name, kind: "source", placement: brainPlacement, enabled: active,
        state: !active ? "off" : !ready ? stateFor(status.state) : source.status.error ? "error" : "ok",
        registers: registers(0, ready ? 1 : 0), ...(detail && { detail }) } });
    }
  }
  return entries;
}

const browserCatalog: NonNullable<PluginDefinition["catalog"]> = async ({ app, nodes, manifest, view, listTools, skills }) => {
  const { id, name, enabled, status } = view;
  const entries: PluginCatalogEntry[] = [];
  const locations = await app.capabilities.locations(manifest, nodes);
  const egoTools = pluginTools(createBrowserPlugin());
  const setup = listTools().filter(tool => tool.name === "browser_setup");
  const browserNodes = manifest.runsOn === "server" ? [] : nodes.filter(node => node.online &&
    (locations.nodes.includes(node.id) || isPlaywrightBackend(node.browser?.backend)));
  for (const node of browserNodes) {
    const playwright = node.browser && isPlaywrightBackend(node.browser.backend) ? node.browser : undefined;
    const list = playwright ? browserNodeTools(playwright.tools) : egoTools;
    const failed = playwright?.checks.find(check => !check.ok);
    entries.push({
      item: {
        id: id + "-" + node.id, name, kind: "builtin", placement: placementFor(node),
        enabled, state: failed ? "needs-config" : "ok", registers: { ...registers(list.length), mainTools: 0 },
        ...(failed?.detail && { detail: failed.detail }),
      },
      listTools: () => list,
    });
  }
  const state = locations.server || browserNodes.length ? "ok" : status.state === "ok" ? "error" : stateFor(status.state);
  const detail = status.detail ?? (state === "error" ? "没有可用的浏览器位置" : undefined);
  const list = [...(locations.server ? egoTools : []), ...setup];
  const counts = registers(locations.server ? egoTools.length : 0, 0, 0, skills);
  counts.mainTools = setup.length;
  entries.push({
    item: {
      id, name, kind: "builtin", placement: brainPlacement, enabled, state, registers: counts,
      ...(!locations.server && detail && { detail }),
    },
    listTools: () => list,
  });
  return entries;
};

export const nodeProvider: PluginProvider = {
  id: "nodes",
  catalog: (_app, nodes) => nodeCatalogEntries(nodes),
};

export function installedPlugins(app: AlterApp, dataDir: string, env = process.env): WebPluginManager {
  const mode = env.ALTER_BROWSER === "node" ? "node" : env.ALTER_BROWSER === "local" ? "local" : "auto";
  const secrets = openSecrets(dataDir);
  const definitions: PluginDefinition[] = [
    { description: calendarDescription, open: () => calendarInstance(dataDir, app.timeZone),
      declareTools: () => pluginTools(createCalendarPlugin({ dataDir, timeZone: app.timeZone })) },
    { description: feishuDescription, statusHint: feishuOneBrainHint, setupWeb: feishuSetupWeb, open: (config, changed) => feishuInstance(config, dataDir, changed),
      // The constructor reads any saved OAuth account. Use an absent directory for declarations.
      declareTools: () => pluginTools(createFeishuConnector({ dataDir: join(tmpdir(), "alter-tool-metadata-" + randomUUID()),
        config: { appId: "tool-metadata", appSecret: "tool-metadata", domain: "feishu", redirectUri: "" } }).plugin) },
    { description: mailDescription, open: mailInstance,
      declareTools: () => pluginTools(createMailPlugin({ address: "", authCode: "", imap: { host: "", port: 993 }, smtp: { host: "", port: 465 } })) },
    { description: browserDescription, catalog: browserCatalog, disabled: env.ALTER_BROWSER === "off", declareTools: () => pluginTools(createBrowserPlugin()),
      open: (_env, changed) => browserInstance(undefined, { mode, nodes: app.nodes }, changed) },
  ];
  const ext = externalPlugins(app, dataDir, secrets, env);
  for (const spec of ext.managed.sort((a, b) => (a.manifest.order ?? 128) - (b.manifest.order ?? 128))) {
    definitions.splice(spec.manifest.order ?? definitions.length, 0, managedDefinition(spec, ext));
  }
  const manager = createPluginManager(app, dataDir, definitions, env, secrets);
  const adapters = openAdapters(app, dataDir, secrets);

  const builtinIds = new Set(definitions.map(def => def.description.id));
  let started: Awaited<ReturnType<PluginManager["start"]>>;
  const builtinProvider: PluginProvider = {
    id: "builtin",
    list: () => manager.list(),
    owns: id => builtinIds.has(id),
    get: id => manager.get(id),
    tools: id => manager.tools(id),
    web: () => manager.web(),
    catalog: (currentApp, nodes) => builtinCatalogEntries(currentApp, manager, nodes, definitions),
    subscribe: fn => manager.subscribe(fn),
    async start() { started = await manager.start(); },
    close: () => manager.close(),
  };

  const adaptersProvider: PluginProvider = {
    id: "adapters",
    list: () => adapters.views(),
    owns: id => /^(mcp|cli|api)-/.test(id) || adapters.list().some(item => item.capabilityId === id),
    get: id => adapters.getPlugin(id),
    subscribe: fn => adapters.subscribe(fn),
    start: () => adapters.start(),
    close: () => adapters.close(),
    catalog: () => adapters.list().map(({ capabilityId: id, name, kind, enabled, status, tools }) => ({
      item: { id, name, kind, placement: brainPlacement, enabled, state: stateFor(status.state),
        registers: registers(enabled && status.state === "ok" ? tools.length : 0), ...(status.detail && { detail: status.detail }) },
      listTools: () => declaredTools(id, tools),
    })),
  };

  const extProvider: PluginProvider = {
    id: "ext",
    list: () => ext.views(),
    web: ext.web, subscribe: ext.subscribe,
    tools(id) {
      const m = ext.list().find(p => "ext-" + p.id === id)?.manifest;
      const list = declaredTools(id, m?.tools ?? []);
      if (m?.command) for (const tool of list) tool.usedBy = ["task"];
      return list;
    },
    owns: id => id.startsWith("ext-"),
    get: id => ext.get(id),
    start: () => ext.start(),
    close: () => ext.close(),
    catalog: (currentApp): PluginCatalogEntry[] => {
      const community = new Map(ext.views().map(view => [view.id, view]));
      const errors: PluginCatalogEntry[] = ext.failed().map(id => ({
        item: { id, name: id, kind: "builtin", placement: brainPlacement, enabled: true,
          state: "error", detail: "插件加载失败，请检查清单和入口", registers: registers() },
      }));
      for (const view of community.values()) {
        for (const source of ext.snapshots.sources(view.id)) {
          const enabled = view.enabled && source.enabled;
          errors.push({ item: { id: source.id, name: source.name, kind: "source", placement: brainPlacement, enabled,
            state: !enabled ? "off" : source.status.error ? "error" : stateFor(view.status.state),
            registers: registers(0, enabled ? 1 : 0), ...(source.status.error && { detail: source.status.error }) } });
        }
      }
      return errors.concat(ext.list().map(({ id: pluginId, status, manifest }) => {
        const id = "ext-" + pluginId;
        const view = community.get(id);
        const state = status === "pending" ? "pending" : stateFor(view?.status.state ?? "error");
        const enabled = status === "enabled";
        const tools = currentApp.capabilities.manifests.find(cap => cap.id === id)?.actions.length ?? 0;
        const counts = state === "ok" ? registers(tools, manifest.sources.length, 0, manifest.skills?.length) : registers();
        if (manifest.command) counts.mainTools = 0;
        return {
          item: { id, name: manifest.name, description: manifest.description, kind: "community" as const, placement: brainPlacement,
            enabled, state, registers: counts,
            ...(state !== "ok" && { detail: view?.status.detail ?? status }) },
          listTools: () => extProvider.tools!(id),
        };
      }));
    },
  };

  const registry = createPluginRegistry([builtinProvider, adaptersProvider, extProvider, nodeProvider]);

  return {
    ...manager,
    sourceList: () => [...manager.sourceList(), ...ext.workerSources()],
    subscribeSources: ext.snapshots.subscribe,
    registry,
    builtin: manager.list,
    ext,
    adapters,
    web: () => registry.web(),
    tools: registry.tools,
    subscribe: registry.subscribe,
    list: registry.list,
    get: registry.get,
    async start() {
      await registry.start();
      await app.finishPluginRegistration();
      return started;
    },
    async close() {
      await registry.close();
    },
  };
}
