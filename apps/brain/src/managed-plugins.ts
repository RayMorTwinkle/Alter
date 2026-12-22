import type { NativePluginDescription, PluginStatus } from "@alter/core";
import { check, record, type Builtin } from "@alter/plugin-runtime";
import type { PluginDefinition } from "./plugin-manager.ts";
import type { externalPlugins } from "./ext-plugins.ts";
import { declaredTools } from "./tools.ts";

export function describeManaged({ manifest: m, skills }: Builtin): NativePluginDescription {
  return { id: m.id, name: m.name, ...(m.guide && {guide:m.guide}), settings: m.settings ?? [], skills,
    provides: { channels: m.channel ? [m.id] : [], capabilities: m.tools.length ? [m.id] : [], sources: m.eventSources ?? [] } };
}

export function statusOf(value: unknown,m:Builtin["manifest"]): PluginStatus {
  check(record(value) && (value.state === "connecting" || value.state === "ok" || value.state === "needs-config" || value.state === "error") &&
    (value.detail === undefined || typeof value.detail === "string"), "Invalid plugin status");
  const checks = value.checks;
  if (checks !== undefined) check(Array.isArray(checks) && checks.every(c => record(c) &&
    typeof c.id === "string" && typeof c.label === "string" && typeof c.ok === "boolean"), "Invalid checks");
  if (Array.isArray(checks)) for (const {code,action} of checks) {
    if (code !== undefined) check(record(code) && typeof code.value === "string" && Number.isSafeInteger(code.expiresAt),"Invalid code");
    if (action === undefined) continue;
    check(record(action) && typeof action.label === "string" && (action.confirm === undefined || typeof action.confirm === "string")
      && ("href" in action) !== ("route" in action),"Invalid action");
    const path = action.href ?? action.route;
    check(m.web?.some(r => !r.publicCallback && r.method === ("href" in action ? "GET":"POST") && r.path === path && !r.path.includes(":")),
      "Action must target a declared plugin route");
  }
  return { state: value.state, detail: value.detail, ...(checks && { checks }) };
}

export function managedDefinition(spec: Builtin, ext: ReturnType<typeof externalPlugins>): PluginDefinition {
  const { manifest: m } = spec, { id } = m;
  const description = describeManaged(spec);
  const sources = () => m.dynamicSources ? ext.snapshots.sources(id) : undefined;
  return {
    description, statusHint:m.statusHint,
    declareTools() {
      const tools = declaredTools(id, m.tools);
      if (m.command) for (const tool of tools) tool.usedBy = ["task"];
      return tools;
    },
    async setup(notify) {
      await ext.migrate(id);
      const update = () => { description.provides.sources = [...m.eventSources ?? [], ...sources()?.map(s => s.name) ?? []]; };
      update();
      const unsubscribe = ext.snapshots.subscribe(owner => {
        if (owner === id) { update(); notify(); }
      });
      return async () => unsubscribe();
    },
    setupWeb: () => ext.setupWeb(spec),
    dynamicSources: sources,
    open: (settings,changed) => ext.open(spec,settings,changed),
  };
}
