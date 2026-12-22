import { basename } from "node:path";
import { isPrivatePluginField, pluginFieldValue, PluginConfigError, reply, startSurface, type PluginWebExtensions, type AlterApp, type AlterPlugin, type AlterSurface, type CapabilityTool, type NativePluginDescription, type PluginStatus, type PluginView } from "@alter/core";
import { openSecrets } from "@alter/adapters";
import { HttpError } from "@alter/core/static";
import { pluginTools } from "./tools.ts";
import type { ListedNode, PluginCatalogEntry } from "./plugin-registry.ts";

type Instance = PluginWebExtensions & {
  plugin: AlterPlugin; surface?: AlterSurface;
  refreshTools?(): Promise<AlterPlugin>;
  status(probe: boolean): PluginStatus | Promise<PluginStatus>;
};
export type PluginDefinition = { description: NativePluginDescription; enabled?: boolean; disabled?: boolean; statusHint?: string;
  catalog?(input: { app: AlterApp; nodes: ListedNode[]; manifest: AlterPlugin["capability"]; view: PluginView;
    listTools(): CapabilityTool[]; skills: number }): PluginCatalogEntry[] | Promise<PluginCatalogEntry[]>;
  /** Settings and setup endpoints may be used before the connection is configured. */
  setup?(notify: () => void): Promise<() => Promise<void>>;
  dynamicSources?(): { id: string; name: string; enabled: boolean; status: { error?: string | null } }[] | undefined;
  setupWeb?(view: () => PluginView): PluginWebExtensions;
  /** Construct tool declarations without starting the plugin or using account credentials. */
  declareTools?(): CapabilityTool[];
  open(env: NodeJS.ProcessEnv, changed: () => void | Promise<void>): Instance };

function pluginChanges({ id, settings }: NativePluginDescription, input: Record<string, unknown>) {
  if (!Object.keys(input).length || Object.keys(input).some(key => key !== "enabled" && key !== "settings") ||
      ("enabled" in input && typeof input.enabled !== "boolean")) throw new HttpError(400, "Invalid plugin patch");
  const overrides: Record<string, boolean | string | null> = {};
  const secrets: Record<string, boolean | string | null> = {};
  if (typeof input.enabled === "boolean") overrides.enabled = input.enabled;
  if ("settings" in input) {
    if (!input.settings || typeof input.settings !== "object" || Array.isArray(input.settings)) throw new HttpError(400, "Invalid settings");
    for (const [key, v] of Object.entries(input.settings)) {
      const field = settings.find(f => f.key === key);
      if (!field) throw new HttpError(400, "Unknown plugin setting");
      const value = pluginFieldValue(field, v);
      if (value === undefined) throw new HttpError(400, "Invalid value for " + field.label);
      if (isPrivatePluginField(field)) secrets[id + "." + key] = value;
      else {
        overrides[key] = value;
        if (value === null) secrets[id + "." + key] = null;
      }
    }
  }
  if (!Object.keys(overrides).length && !Object.keys(secrets).length) throw new HttpError(400, "Empty plugin patch");
  return { overrides, secrets };
}

export function createPluginManager(app: AlterApp, dir: string, definitions: PluginDefinition[], env = process.env, secrets = openSecrets(dir)) {
  app.settings.declarePluginSettings(definitions.map(definition => definition.description));
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  let closed = false;

  function manage({ description, enabled = true, disabled = false, open, setup: initialize, setupWeb, declareTools, statusHint }: PluginDefinition) {
    const { id, settings, skills } = description;
    const skillNames = [...new Set(skills?.map(folder => basename(folder)))];
    let status: PluginStatus = { state: "connecting" };
    let current: Instance | undefined;
    let toolDetails: CapabilityTool[] | undefined;
    let activeWeb: PluginWebExtensions | undefined;
    let stop: (() => Promise<void>) | undefined;
    let pending = Promise.resolve();
    function ordered<T>(fn: () => Promise<T>) {
      const work = pending.then(fn);
      pending = work.then(() => {}, () => {});
      return work;
    }
    function publish(next: PluginStatus) {
      if (JSON.stringify(status) === JSON.stringify(next)) return;
      status = next;
      notify();
    }
    const isEnabled = () => !disabled && (app.settings.plugin(id).enabled ?? secrets.get(id + ".enabled") ?? enabled) === true;
    function value(field: typeof settings[number]) {
      const saved = (!isPrivatePluginField(field) ? app.settings.plugin(id)[field.key] : undefined) ?? secrets.get(id + "." + field.key);
      if (saved !== undefined) return saved;
      const raw = env[field.key]?.trim();
      if (!raw) return field.default;
      return field.type === "toggle" ? !["off", "false", "0"].includes(raw.toLowerCase()) : raw;
    }
    function view(): PluginView {
      const values = Object.fromEntries(settings.map(field => {
        const v = value(field);
        return [field.key, isPrivatePluginField(field) ? { set: !!v } : v ?? null];
      }));
      return { id, name: description.name, settings, provides: { ...description.provides, skills: skillNames },
        enabled: isEnabled(), values, status: statusHint ? { ...status, hint: statusHint } : status };
    }
    function tools(): CapabilityTool[] {
      if (!toolDetails && declareTools) {
        try { toolDetails = declareTools(); }
        catch { return []; }
      }
      return toolDetails ?? [];
    }
    async function refresh(probe: boolean) {
      if (!current) return;
      try { publish(await current.status(probe)); }
      catch { publish({ state: "error", detail: description.name + "状态检查失败，请检查连接和本地配置。" }); }
    }
    async function unload() {
      if (!stop) return;
      current = undefined;
      activeWeb = undefined;
      notify();
      await stop();
      stop = undefined;
    }
    const configKey = () => JSON.stringify([isEnabled(), settings.map(value)]);
    let applied: string | undefined;
    async function reload(backgroundCheck = false) {
      applied = configKey();
      let stage = "注册技能";
      try {
        if (initialize && !dispose) {
          stage = "加载入口";
          dispose = await initialize(notify);
          setup = setupWeb?.(view);
        }
        stage = "注册技能";
        if (skills?.length) await app.skills.setPluginSkills(id, isEnabled() ? skills : undefined);
        stage = "停止旧连接";
        await unload();
        if (!isEnabled()) {
          if (backgroundCheck) await app.replacePlugin(id);
          publish({ state: "off" });
          return;
        }
        const config: NodeJS.ProcessEnv = {};
        const missing = [];
        for (const field of settings) {
          const v = value(field);
          if (v !== undefined) config[field.key] = String(v);
          if (field.required && (v === undefined || v === "")) missing.push(field.label);
        }
        if (missing.length) { publish({ state: "needs-config", detail: "请填写 " + missing.join("、") }); return; }
        publish({ state: "connecting" });
        stage = "初始化配置";
        let instance: Instance;
        instance = open(config, () => {
          if (!closed && current === instance) return ordered(async () => {
            if (current !== instance) return;
            await registerTools();
            await refresh(false);
          });
        });
        const plugin = instance.plugin;
        const stops: (() => Promise<void>)[] = [];
        const running = new Set<Promise<unknown>>();
        function track<T>(work: Promise<T>) {
          running.add(work);
          return work.finally(() => running.delete(work));
        }
        async function readSource<T>(operation: () => Promise<T>) {
          const changed = "消息渠道已重新配置";
          if (current !== instance) throw new Error(changed);
          const result = await track(operation());
          if (current !== instance) throw new Error(changed);
          return result;
        }
        let registered = false;
        stop = async () => {
          if (registered) { await app.replacePlugin(id, undefined, closed || isEnabled()); registered = false; }
          await Promise.allSettled(running);
          while (stops.length) { await stops.at(-1)!(); stops.pop(); }
        };
        stage = "启动连接";
        if (plugin.start) stops.push(await plugin.start(app.pluginHost(plugin.capability.id)));
        if (instance.surface) stops.push(await startSurface(app, instance.surface));
        current = instance;
        registered = true;
        let lastTools: AlterPlugin | undefined;
        async function registerTools() {
          const next = await instance.refreshTools?.() ?? plugin;
          if (next === lastTools) return;
          const source = next.watchSource;
          const ownMessages = next.ownMessages;
          await app.replacePlugin(id, { ...next,
            fileDelivery: next.fileDelivery && (async (...args) => {
              if (current !== instance) throw new Error("插件已停用或配置已更新");
              await track(next.fileDelivery!(...args));
            }),
            ownMessages: ownMessages && ((since, until) => readSource(() => ownMessages(since, until))),
            watchSource: source && {
              authorize: where => readSource(() => source.authorize(where)),
              poll: (where, since, until) => readSource(() => source.poll(where, since, until)),
            },
            tools: next.tools.map(tool => ({ ...tool, async execute(...args) {
              if (current !== instance) return reply("插件已停用或配置已更新", true);
              return track(Promise.resolve(tool.execute(...args)));
            } })),
          }, lastTools !== undefined);
          lastTools = next;
          toolDetails = pluginTools(next);
          notify();
        }
        await registerTools();
        activeWeb = { externalDelivery: instance.externalDelivery, sse: instance.sse, routes: instance.routes?.map(route => ({ ...route,
          handle: ctx => track(Promise.resolve(route.handle(ctx))),
        })) };
        notify();
        if (backgroundCheck) void ordered(async () => { if (current === instance) await refresh(true); });
        else await refresh(true);
      } catch (error) {
        const reason = error instanceof PluginConfigError
          ? error.message : description.name + stage + "失败，请检查配置、连接和数据目录。";
        publish({ state: "error", detail: reason });
        if (stage !== "停止旧连接") await unload().catch(() => {});
      }
    }
    let setup = initialize ? undefined : setupWeb?.(view);
    let dispose: (() => Promise<void>) | undefined;
    return { view, tools, web: () => [activeWeb, initialize && isEnabled() ? undefined : setup].filter(web => web !== undefined), get current() { return current; },
      close: () => ordered(async () => {
        try { await unload(); }
        finally { await dispose?.(); if (skills?.length) await app.skills.setPluginSkills(id); }
      }), start: () => ordered(() => reload(true)),
      sync: () => {
        if (applied === undefined || applied === configKey()) return;
        return ordered(async () => {
          if (closed || applied === configKey()) return;
          await reload(true);
          notify();
        });
      },
      check: () => ordered(async () => { if (current) await refresh(true); else await reload(); return view(); }),
      patch(input: Record<string, unknown>) {
        if (disabled && input.enabled === true) throw new HttpError(403, "插件已在服务配置中关闭");
        const changes = pluginChanges(description, input);
        return ordered(async () => {
          if (closed) throw new HttpError(503, "Server shutting down");
          if (Object.keys(changes.overrides).length) app.settings.patchPlugin(id, changes.overrides);
          if (Object.keys(changes.secrets).length) secrets.patch(changes.secrets);
          await reload();
          notify();
          return view();
        });
      },
    };
  }
  const plugins = new Map(definitions.map(def => [def.description.id, manage(def)]));
  const stopSettings = app.subscribeSettings(async () => { await Promise.all([...plugins.values()].map(p => p.sync())); });
  return {
    sourceList: () => definitions.flatMap(def => def.dynamicSources?.() ?? []),
    web: () => [...plugins.values()].flatMap(p => p.web()),
    active: (id: string) => plugins.get(id)?.current,
    tools: (id: string) => plugins.get(id)?.tools() ?? [],
    list: () => [...plugins.values()].map(p => p.view()),
    get(id: string) {
      if (closed) throw new HttpError(503, "Server shutting down");
      const plugin = plugins.get(id);
      if (!plugin) throw new HttpError(404, "Unknown plugin");
      return plugin;
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start: () => Promise.all([...plugins.values()].map(p => p.start())),
    async close() { closed = true; stopSettings(); await Promise.all([...plugins.values()].map(p => p.close())); },
  };
}
export type PluginManager = Omit<ReturnType<typeof createPluginManager>, "get"> & {
  get(id: string): Pick<ReturnType<ReturnType<typeof createPluginManager>["get"]>, "patch" | "check"> };
