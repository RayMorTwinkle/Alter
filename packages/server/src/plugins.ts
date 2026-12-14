import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelProxyPath } from "@alter/core/model-upstream";
import { openRecordings, phoneSource } from "@alter/plugin-phone";
import { nodeSourceHandlers, nodePluginActionName, type AlterApp, type CatalogItem } from "@alter/core";
import { isPlaywrightBackend } from "@alter/node-protocol";
import { browserDescription, browserInstance, createBrowserPlugin } from "@alter/plugin-browser";
import { calendarDescription, calendarInstance, createCalendarPlugin } from "@alter/plugin-calendar";
import { createFeishuConnector, feishuDescription, feishuInstance, feishuOneBrainHint, feishuSetupWeb } from "@alter/plugin-feishu";
import { createMailPlugin, mailDescription, mailInstance } from "@alter/plugin-mail";
import { openSources, sourcesWeb } from "@alter/plugin-sources";
import { openAdapters } from "./adapters.ts";
import { externalPlugins } from "./ext-plugins.ts";
import { createPluginManager, type PluginDefinition, type PluginManager } from "./plugin-manager.ts";
import { createPluginRegistry, type ListedNode, type PluginCatalogEntry, type PluginProvider, type PluginRegistry } from "./plugin-registry.ts";
import { openSecrets } from "./secrets.ts";
import { browserNodeTools, declaredTools, pluginTools } from "./tools.ts";

nodeSourceHandlers.register(phoneSource);

export type WebPluginManager = PluginManager & {
  registry: PluginRegistry;
  builtin?: PluginManager["list"];
  sources?: ReturnType<typeof openSources>;
  ext?: ReturnType<typeof externalPlugins>;
  adapters?: ReturnType<typeof openAdapters>;
};

export const nativePluginSettings = [browserDescription, calendarDescription, feishuDescription, mailDescription];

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
    const custom = definitions.find(def => def.description.id === id)?.catalog;
    if (custom && enabled && manifest) {
      entries.push(...await custom({ app, nodes, manifest, view, listTools, skills }));
      continue;
    }
    const counts = enabled && manifest ? registers(tools, provides.sources.length, provides.channels.length, skills)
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

export function installedPlugins(app: AlterApp, dataDir: string, env = process.env, options: Parameters<typeof openSources>[2] = {}): WebPluginManager {
  const mode = env.ALTER_BROWSER === "node" ? "node" : env.ALTER_BROWSER === "local" ? "local" : "auto";
  const secrets = openSecrets(dataDir);
  const sources = openSources(secrets, app.timeZone, { now: app.now, ...options });
  const definitions: PluginDefinition[] = [
    { description: calendarDescription, open: () => calendarInstance(dataDir, app.timeZone),
      declareTools: () => createCalendarPlugin({ dataDir, timeZone: app.timeZone }) },
    { description: feishuDescription, statusHint: feishuOneBrainHint, setupWeb: feishuSetupWeb, open: (config, changed) => feishuInstance(config, dataDir, changed, env),
      // The constructor reads any saved OAuth account. Use an absent directory for declarations.
      declareTools: () => createFeishuConnector({ dataDir: join(tmpdir(), "alter-tool-metadata-" + randomUUID()),
        config: { appId: "tool-metadata", appSecret: "tool-metadata", domain: "feishu", redirectUri: "" } }).plugin },
    { description: mailDescription, open: mailInstance,
      declareTools: () => createMailPlugin({ address: "", authCode: "", imap: { host: "", port: 993 }, smtp: { host: "", port: 465 } }) },
    { description: browserDescription, catalog: browserCatalog, disabled: env.ALTER_BROWSER === "off", declareTools: () => createBrowserPlugin(),
      open: (_env, changed) => browserInstance(undefined, { mode, nodes: app.nodes }, changed) },
    { description: sources.description,
      catalog: ({ view, skills, listTools }) => [{
        item: { id: view.id, name: view.name, kind: "builtin", placement: brainPlacement, enabled: view.enabled,
          state: stateFor(view.status.state), registers: registers(0, 0, 0, skills),
          ...(view.status.detail && { detail: view.status.detail }) },
        listTools,
      }],
      setupWeb: () => sourcesWeb(sources), open: () => ({ plugin: sources.plugin, status: () => ({ state: "ok" }) }) },
  ];
  const manager = createPluginManager(app, dataDir, definitions, env, secrets);
  const ext = externalPlugins(app, dataDir, secrets);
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

  const sourcesProvider: PluginProvider = {
    id: "sources",
    subscribe: fn => sources.subscribe(namesChanged => { if (namesChanged) fn(); }),
    catalog: () => {
      const sourceHost = manager.list().find(p => p.id === sources.description.id);
      return sources.list().map(({ id, name, enabled, status }) => {
        const active = enabled && sourceHost?.enabled === true;
        const ready = active && sourceHost.status.state === "ok";
        const state = !active ? "off" : !ready ? stateFor(sourceHost.status.state) : status.error ? "error" : "ok";
        const detail = ready ? status.error : active ? sourceHost.status.detail : undefined;
        return {
          item: { id, name, kind: "source" as const, placement: brainPlacement, enabled: active, state,
            registers: registers(0, ready ? 1 : 0), ...(detail && { detail }) },
        };
      });
    },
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
    owns: id => id.startsWith("ext-"),
    get: id => ext.get(id),
    start: () => ext.start(),
    close: () => ext.close(),
    catalog: currentApp => {
      const community = new Map(ext.views().map(view => [view.id, view]));
      return ext.list().map(({ id: pluginId, status, manifest }) => {
        const id = "ext-" + pluginId;
        const view = community.get(id);
        const state = status === "pending" ? "pending" : stateFor(view?.status.state ?? "error");
        const enabled = status === "enabled";
        const tools = currentApp.capabilities.manifests.find(cap => cap.id === id)?.actions.length ?? 0;
        return {
          item: { id, name: manifest.displayName, description: manifest.description, kind: "community" as const, placement: brainPlacement,
            enabled, state, registers: state === "ok" ? registers(tools, manifest.sources.length) : registers(),
            ...(state !== "ok" && { detail: view?.status.detail ?? status }) },
          listTools: () => declaredTools(id, manifest.tools),
        };
      });
    },
  };

  let nextTranscription = 0;
  const recordings = openRecordings(join(dataDir, "recordings.sqlite"), {
    host: nodeId => app.nodes.pluginAI(nodeId, phoneSource.id),
    async transcribe(audio, signal) {
      const base = env.ALTER_LLM_BASE_URL?.replace(/\/+$/, "");
      const key = env.ALTER_LLM_API_KEY;
      if (!base?.endsWith(modelProxyPath) || !key || !/^(brain|instance)\./.test(key)) throw new Error("Hub required");
      // The Hub accepts ten requests per user per minute, including adjacent jobs.
      if (nextTranscription > Date.now()) await delay(nextTranscription - Date.now(), undefined, { signal });
      nextTranscription = Date.now() + 6100;
      const response = await fetch(base + "/audio/transcriptions", {
        method: "POST", headers: { authorization: "Bearer " + key, "content-type": "audio/wav" },
        body: new Uint8Array(audio), redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(100000)]),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error("ASR unavailable"); }
      const result = await response.json() as { text: string };
      if (typeof result.text !== "string") throw new Error("Invalid transcription");
      return result.text;
    },
  });
  const registry = createPluginRegistry([builtinProvider, sourcesProvider, adaptersProvider, extProvider, nodeProvider]);

  return {
    ...manager,
    registry,
    builtin: manager.list,
    sources,
    ext,
    adapters,
    web: () => [...registry.web(), recordings.web],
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
      recordings.close();
      await registry.close();
    },
  };
}
