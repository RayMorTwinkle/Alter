import { hostPolicy } from "./role-policy.ts";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AlterApp } from "@alter/core";
import { browserDescription, browserInstance, createBrowserPlugin } from "@alter/plugin-browser";
import { calendarDescription, calendarInstance, createCalendarPlugin } from "@alter/plugin-calendar";
import { createFeishuConnector, feishuDescription, feishuInstance, feishuOneBrainHint, feishuSetupWeb } from "@alter/plugin-feishu";
import { createMailPlugin, mailDescription, mailInstance } from "@alter/plugin-mail";
import { openSources, sourcesWeb } from "@alter/plugin-sources";
import { openAdapters } from "./adapters.ts";
import { externalPlugins } from "./ext-plugins.ts";
import { openSecrets } from "./secrets.ts";
import { createPluginManager, type PluginDefinition, type PluginManager } from "./plugin-manager.ts";

export type WebPluginManager = PluginManager & {
  builtin?: PluginManager["list"]; sources?: ReturnType<typeof openSources>;
  ext?: ReturnType<typeof externalPlugins>; adapters?: ReturnType<typeof openAdapters>;
};

export const nativePluginSettings = [browserDescription, calendarDescription, feishuDescription, mailDescription];

export function installedPlugins(app: AlterApp, dataDir: string, env = process.env, options: Parameters<typeof openSources>[2] = {}) {
  const { restricted, allowsPlugin } = hostPolicy(env);
  const mode = restricted || env.ALTER_BROWSER === "node" ? "node" : env.ALTER_BROWSER === "local" ? "local" : "auto";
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
    { description: browserDescription, disabled: env.ALTER_BROWSER === "off", declareTools: () => createBrowserPlugin(),
      open: (_env, changed) => browserInstance(undefined, { mode, nodes: app.nodes }, changed) },
    { description: sources.description, setupWeb: () => sourcesWeb(sources), open: () => ({ plugin: sources.plugin, status: () => ({ state: "ok" }) }) },
  ];
  const manager = createPluginManager(app, dataDir, definitions.filter(def => allowsPlugin(def.description.id)), env, secrets);
  const ext = restricted ? undefined : externalPlugins(app, dataDir, secrets);
  const adapters = restricted ? undefined : openAdapters(app, dataDir, secrets);
  return { ...manager, builtin: manager.list, sources, ext, adapters,
    subscribe(fn: () => void) {
      const offManager = manager.subscribe(fn), offAdapters = adapters?.subscribe(fn);
      const offSources = sources.subscribe(namesChanged => { if (namesChanged) fn(); });
      return () => { offManager(); offAdapters?.(); offSources(); };
    },
    list: () => [...manager.list(), ...ext?.views() ?? [], ...adapters?.views() ?? []],
    get: (id: string) => ext && id.startsWith("ext-") ? ext.get(id) : adapters && /^(mcp|cli|api)-/.test(id) ? adapters.getPlugin(id) : manager.get(id),
    async start() { const result = await manager.start(); await ext?.start(); await adapters?.start(); await app.finishPluginRegistration(); return result; },
    async close() { await adapters?.close(); await ext?.close(); await manager.close(); },
  };
}
