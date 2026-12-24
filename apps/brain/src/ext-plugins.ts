import { openChannel } from "@alter/core";
import { join } from "node:path";
import { openSnapshots } from "./plugin-snapshots.ts";
import { statusOf } from "./managed-plugins.ts";
import { fileURLToPath } from "node:url";
import { mountContract } from "./contract-routes.ts";
import { pluginSpeech } from "./speech.ts";
import { TaskIdentity, HostError, context, withAbortSignal, actionEffect, permitsBorrow, brainLocation, contractTools, offeredTools, calendarWeb, isPrivatePluginField, pluginFieldValue, reply, type AlterApp, type AlterPlugin, type PluginView } from "@alter/core";
import { discover, openRuntime, parseToolSets, type Builtin, type Manifest, type Caller, type Invoke, PluginError, check, fields, record, type Version } from "@alter/plugin-runtime";
import type { openSecrets } from "@alter/adapters";

const capability = (id: string) => "ext-" + id;
const secretKey = (id: string, name: string) => "ext:" + id + ":" + name;
function scan(root: string) {
  const errors = new Map<string, unknown>();
  const plugins = discover(root, (id, error) => errors.set(id, error));
  return { plugins, errors };
}

// The settings reader and loader must use the same snapshot, even if a package changes on disk.
export const repository = scan(fileURLToPath(new URL("../../../plugins/", import.meta.url)));

export function externalPlugins(app: AlterApp, dir: string, secrets: ReturnType<typeof openSecrets>, env = process.env,
  root?: string) {
  const listeners = new Set<() => void>();
  const registered = new Map<string, string>();
  const pluginEnabled = (version: Version) => version.userApproved === true && (version.status === "enabled" || version.status === "disabled") &&
    (app.settings.plugin(capability(version.manifest.id)).enabled ?? (version.status === "enabled")) === true;
  let appliedOverrides = new Map<string, boolean>();
  let started = false;
  let queue = Promise.resolve(), closed = false;
  function ordered<T>(fn: () => Promise<T>) {
    const result = queue.then(fn);
    queue = result.then(() => {}, () => {});
    return result;
  }
  function changed() {
    for (const fn of listeners) fn();
    if (!closed) void ordered(reconcile).catch(() => console.error("External plugin registration failed"));
  }
  const speech = new Map<string, ReturnType<typeof pluginSpeech>>();
  const snapshots = openSnapshots(dir,app);
  snapshots.subscribe(id => {
    if (id.startsWith("ext-")) for (const fn of listeners) fn();
  });
  const statuses = new Map<string,PluginView["status"]>();
  const configured = new Map<string,NodeJS.ProcessEnv>();
  function settings(owner: string, m: Manifest) {
    const result: Record<string,string | boolean> = {};
    for (const field of m.settings ?? []) {
      const value = configured.get(owner)?.[field.key] ?? secrets.get(owner + "." + field.key) ?? field.default;
      if (value !== undefined) result[field.key] = field.type === "toggle" ? String(value) === "true" : value;
    }
    return result;
  }
  const missingSettings = (m: Manifest) => {
    const values = settings(capability(m.id),m);
    return m.settings?.some(f => f.required && (values[f.key] === undefined || values[f.key] === ""));
  };
  const statusListeners = new Map<string,() => void>();
  const channels = new Map<string,Awaited<ReturnType<typeof openChannel>>>();
  function stopChannel(owner:string) { channels.get(owner)?.close(); channels.delete(owner); }
  const runtime = openRuntime(dir, {
    restarted(owner) { channels.get(owner)?.refresh(); },
    async channel(owner,method,args) {
      const channel = channels.get(owner);
      check(channel && !closed && app.settings.plugin(owner).enabled !== false,"Channel inactive");
      return channel.request(method,args);
    },
    attachments: app.attachments, events: app.events,
    sourceNames: owner => snapshots.sources(owner).map(s => "feed:" + s.name),
    statusChanged(owner) { statusListeners.get(owner)?.(); },
    settings, now: app.now, publish: snapshots.publish, privateState: secrets,
    check: app.pluginAI.check, records: app.records, authorize: app.nodes.authorizeStorage.bind(app.nodes),
    nodes: { list: owner => app.nodes.pluginNodes(owner),
      call: app.nodes.plugins.callService.bind(app.nodes.plugins), artifact: app.nodes.plugins.readArtifact.bind(app.nodes.plugins) },
    enabled: pluginEnabled,
    secrets(id, names) {
      return Object.fromEntries(names.flatMap(name => {
        const v = secrets.get(secretKey(id, name));
        return typeof v === "string" && v ? [[name, v]] : [];
      }));
    },
    async emit(event) {
      await app.events.emit(event);
    }, changed,
    borrowSource(id, name, args, signal) {
      check(actionEffect(app.capabilities.toolActions.get(name), args) === "read", "Sources can only borrow enabled read tools");
      return app.borrowSource(id, name, args as Parameters<typeof app.borrowSource>[2], signal);
    },
    identity: capability,
    ai: (id, node) => node ? app.nodes.pluginAI(node, id) : app.pluginHost(id),
    notifications: (id, node) => node ? app.nodes.pluginNotifications(node, id) : app.pluginHost(id).notifications!,
    granted: async (id, cap) => !!(await app.nodes.grants()).find(p => p.pluginId === id)?.hostCapabilities.some(c => c.capability === cap && c.granted),
    speech: id => {
      if (!speech.has(id)) speech.set(id, pluginSpeech(app.nodes, env, id));
      return speech.get(id)!;
    },
    notify: (id, reason) => app.notifications.alert("ext-plugin:" + id, reason),
  }, { timeZone: app.timeZone });
  const { store } = runtime;
  type Run = (call: Invoke, caller?: Caller) => Promise<unknown>;
  const mounts = new Map<string, ReturnType<typeof mountContract>>();
  const locals = new Map<string, ReturnType<typeof runtime.builtin>>();
  /** `current` asks for the tools of a plugin that chooses them at runtime. Without a change it returns the same object. */
  function plugin(id: string, manifest: Manifest, run: Run): { base: AlterPlugin; current(): Promise<AlterPlugin> } {
    type Execute = AlterPlugin["tools"][number]["execute"];
    async function execute(call: Invoke, api: Parameters<Execute>[1], ctx: Parameters<Execute>[2]) {
      let seq = 0;
      try {
        const result = await run(call, {
          callId: JSON.stringify([id,String(api.conversationId),String(api.taskId)]), conversationId: String(api.conversationId),
          signal: ctx.abortSignal,
          borrow: async (name, params, effect, signal) => {
            const descriptor = app.capabilities.toolActions.get(name);
            check(descriptor && permitsBorrow(effect, actionEffect(descriptor, params)), "Borrow exceeds calling effect");
            const nested = await api.executeTool(name, params as Parameters<typeof api.executeTool>[1], withAbortSignal(signal, ctx),
              { key: "ext:" + id + ":" + effect + ":" + ++seq, progress: false });
            check(!nested.isError, "Borrowed tool failed or was denied");
            return nested.structuredOutput ?? null;
          },
        });
        if (record(result) && result.type === "tool-text" && typeof result.text === "string") {
          const text = reply(result.text,result.isError === true);
          return result.source || id.startsWith("ext-") ? { ...text, details: { untrusted:true, source:id } } : text;
        }
        return id.startsWith("ext-") ? { ...reply(JSON.stringify(result)), details: { untrusted: true } as Record<string,boolean> } : reply(JSON.stringify(result));
      } catch (e) {
        if (!id.startsWith("ext-")) throw e;
        return reply(e instanceof Error ? e.message : "Plugin failed", true);
      }
    }
    const index = manifest.agenda && snapshots.agenda(id);
    const base: AlterPlugin = { ...contractTools(id, manifest, name => (args, api, ctx) => execute({ kind: "tools", name, args }, api, ctx)), hostCapabilities: manifest.hostCapabilities,
      ...(manifest.fileDelivery && { async fileDelivery(file,recipient,api,ctx) {
        const taskId = !manifest.channel || api.conversationId === app.main.id ? undefined : (await api.snapshot(TaskIdentity,api.conversationId,ctx))?.taskId;
        await run({kind:"fileDelivery", name:"deliver", args:{recipient,taskId}}, {
          file, signal:ctx.abortSignal, conversationId: String(api.conversationId), callId:JSON.stringify([id,String(api.conversationId),String(api.taskId)]) });
      } }),
      ...(manifest.ownMessages && { async ownMessages(since,until) {
        const rows = await run({kind:"ownMessages", name:"list", args:{since,until}});
        check(Array.isArray(rows) && rows.every(r => record(r) && typeof r.text === "string" &&
          typeof r.id === "string" && Number.isFinite(r.at)), "Invalid messages");
        return rows;
      } }),
      ...(manifest.watchSource && { watchSource:{
        async authorize(where) { await run({kind:"watchSource", name:"authorize", args:{where}}); },
        async poll(where,since,until) {
          const rows = await run({kind:"watchSource", name:"poll", args:{where,since,until}});
          check(Array.isArray(rows) && rows.every(r => record(r) && r.source === id && typeof r.ref === "string" &&
            typeof r.summary === "string" && Number.isFinite(r.at)), "Invalid watch result");
          return rows.map(r => ({...r,author:"external",untrusted:true}));
        },
      } }),
      ...(index && { agenda: index.agenda, scheduleEvents: index.scheduleEvents }),
      ...(manifest.taskEnd && { async onTaskEnd(conversation) {
        const conversationId = String(conversation.id);
        // The runtime reports the failure. Cleanup must not keep the task from finishing.
        await run({ kind: "taskEnd", name: "taskEnd", args: { conversationId } }, { conversationId }).catch(() => {});
      } }),
      ...(manifest.describe && { async describe(args, { conversationId, location }) {
        const node = location === brainLocation ? null : location;
        const revision = node ? (await app.nodes.pluginNodes(id)).find(n => n.id === node)?.revision : undefined;
        const result = await run({ kind: "describe", name: "describe", args: { ...args, ...(node !== undefined && { node }), ...(revision !== undefined && { revision }) } },
          { conversationId: String(conversationId) });
        if (result == null) return;
        check(record(result) && Object.values(result).every(v => typeof v === "string"), "Invalid approval metadata");
        return result as Record<string,string>;
      } }),
    };
    let offered: string | undefined, current = base;
    return { base, async current() {
      if (!manifest.dynamicTools) return base;
      const nodes = await app.nodes.pluginNodes(id);
      let sets;
      try { sets = parseToolSets(await run({ kind: "listTools", name: "listTools", args: { nodes } }), manifest, nodes); }
      catch (error) {
        if (offered === undefined) throw error;
        // Keep the last list. The node still refuses a call whose revision is out of date.
        runtime.failure(id, "listTools", error);
        return current;
      }
      const next = JSON.stringify(sets);
      if (next !== offered) {
        current = { ...base, ...offeredTools(id, manifest, sets, app.nodes, ({ name, args, ...settled }, api, ctx) => {
          const { node, revision } = settled;
          return execute({ kind: "callTool", name, offered: settled, args: { name, args, node, ...(revision !== undefined && { revision }) } }, api, ctx);
        }) };
        offered = next;
      }
      return current;
    } };
  }
  // Tools chosen at runtime follow the plugin's nodes.
  const nodeViews = new Map<string, string>();
  const stopNodes = app.nodes.plugins.subscribe(() => {
    for (const owner of nodeViews.keys()) void app.nodes.pluginNodes(owner).then(nodes => {
      const view = JSON.stringify(nodes);
      if (closed || !nodeViews.has(owner) || nodeViews.get(owner) === view) return;
      nodeViews.set(owner, view);
      statusListeners.get(owner)?.();
    }).catch(() => {});
  });
  const calendarListeners = new Set<() => void>();
  const watch = new Map<string,() => void>();
  function showAgenda(id: string, enabled: boolean) {
    watch.get(id)?.();
    watch.delete(id);
    if (enabled) {
      watch.set(id, snapshots.agenda(id).subscribe(() => { for (const fn of calendarListeners) fn(); }));
    }
    for (const fn of calendarListeners) fn();
  }
  const web = calendarWeb({ timeZone: app.timeZone,
    agenda: () => [...watch.keys()].flatMap(id => snapshots.agenda(id).agenda()).sort((a,b) => a.start - b.start),
    subscribe(fn) {
      calendarListeners.add(fn);
      return () => { calendarListeners.delete(fn); };
    },
  });
  async function initialize(id: string, m: Manifest, run: Run) {
    if (m.channel) {
      stopChannel(id);
      channels.set(id,await openChannel(app,id,m.name,run));
    }
    try {
      await snapshots.initialize(id, () => run({ kind: "init", name: "init", args: null }));
      if (m.agenda) {
        check(snapshots.agenda(id).ready, "Agenda missing on initialization");
        showAgenda(id,true);
      }
      channels.get(id)?.start();
    } catch (error) {
      stopChannel(id);
      throw error;
    }
  }
  async function probe(run: Run, m:Manifest, active = true): Promise<PluginView["status"]> {
    try { return statusOf(await run({ kind: "check", name: "check", args: active }),m); }
    catch { return { state: "error", detail: "插件检测失败" }; }
  }
  function open(spec: Builtin, values: NodeJS.ProcessEnv, changed: () => void) {
    const m = spec.manifest, id = m.id;
    statusListeners.set(id,changed);
    if (m.dynamicTools) nodeViews.set(id,"");
    configured.set(id,values);
    const instance = runtime.builtin(spec);
    const run: Run = (call,caller) => instance.invoke(call,caller?.signal ?? new AbortController().signal,caller);
    const mount = mountContract(app,id,m,run,runtime.failure);
    async function close() {
      stopChannel(id);
      if (m.agenda) showAgenda(id,false);
      mount.close();
      await instance.close();
      statusListeners.delete(id);
      nodeViews.delete(id);
      configured.delete(id);
    }
    const { base, current } = plugin(id,m,run);
    return { ...(m.dynamicTools && { refreshTools: current }), externalDelivery: !!m.channel, routes: mount.routes, status: (active = true) => probe(run,m,active),
      plugin: { ...base, async start() {
        try { await initialize(id,m,run); return close; }
        catch (error) { await close(); throw error; }
      } },
    };
  }
  function setupRoutes(owner: string, m: Manifest, run: Run) {
    const web = m.web?.filter(r => r.setup);
    if (!web?.length) return [];
    return mountContract(app,owner,{...m,node:undefined,web},run,runtime.failure).routes;
  }
  function setupWeb(spec: Builtin) {
    return { routes: setupRoutes(spec.manifest.id,spec.manifest,(call,caller) => ordered(async () => {
      const instance = runtime.builtin(spec);
      try { return await instance.invoke(call,caller?.signal ?? new AbortController().signal,{...caller,setupOnly:true}); }
      finally { await instance.close(); }
    })) };
  }
  function disabledRoutes() {
    return store.activeVersions().flatMap(v => {
      if (!v.userApproved || registered.has(v.manifest.id) || !["enabled","disabled"].includes(v.status)) return [];
      const id = v.manifest.id;
      return setupRoutes(capability(id),v.manifest,(call,caller) =>
        ordered(() => runtime.invoke(id,v.sha,call,{ ...caller,setupOnly:true })));
    });
  }
  async function reconcile() {
    const enabled = new Map(store.activeVersions().filter(v => pluginEnabled(v) && !missingSettings(v.manifest) && v.manifest.secrets.every(s => secrets.get(secretKey(v.manifest.id, s.name))))
      .map(v => [v.manifest.id, v]));
    for (const [id] of registered) if (!enabled.has(id)) {
      stopChannel(capability(id));
      showAgenda(capability(id),false);
      statuses.delete(id);
      statusListeners.delete(capability(id));
      nodeViews.delete(capability(id));
      await app.skills.setPluginSkills(capability(id));
      mounts.get(capability(id))?.close();
      mounts.delete(capability(id));
      await app.replacePlugin(capability(id)); registered.delete(id);
    }
    for (const [id, version] of enabled) if (registered.get(id) !== version.sha) {
      const owner = capability(id);
      const run: Run = (call, caller) => runtime.invoke(id, version.sha, call, caller);
      try {
        await initialize(owner,version.manifest,run);
        statuses.set(id,await probe(run,version.manifest));
        const tools = plugin(owner, version.manifest, run);
        let listed = tools.base;
        statusListeners.set(owner, () => {
          void ordered(async () => {
            if (registered.get(id) !== version.sha || closed) return;
            statuses.set(id,await probe(run,version.manifest,false));
            const next = await tools.current();
            if (next !== listed) await app.replacePlugin(owner, listed = next, true);
            for (const notify of listeners) notify();
          });
        });
        // Follow the nodes first, so that a change during the first listing is not missed.
        if (version.manifest.dynamicTools) nodeViews.set(owner,"");
        listed = await tools.current();
        await app.skills.setPluginSkills(owner,version.manifest.skills?.map(name => join(store.directory(version.sha),"skills",name)));
        await app.replacePlugin(owner, listed);
      }
      catch {
        stopChannel(owner);
        showAgenda(owner,false);
        statusListeners.delete(owner);
        nodeViews.delete(owner);
        await app.skills.setPluginSkills(owner);
        await runtime.stop(id);
        store.update(id, version.sha, v => { v.status = "paused"; });
        mounts.get(owner)?.close();
        mounts.delete(owner);
        if (registered.delete(id)) await app.replacePlugin(owner);
        await app.notifications.alert("ext-plugin:" + id, "插件初始化失败，请检查入口和清单声明");
        continue;
      }
      mounts.get(owner)?.close();
      mounts.set(owner, mountContract(app, owner, version.manifest, run, runtime.failure));
      registered.set(id, version.sha);
    }
  }
  function pluginView({ status, manifest: m }: Pick<ReturnType<typeof store.view>, "status" | "manifest">): PluginView {
    const { id } = m;
    const missing = missingSettings(m) || m.secrets.some(s => !secrets.get(secretKey(id, s.name)));
    const version = store.active(id);
    const enabled = !!version && pluginEnabled(version);
    const values = settings(capability(id),m);
    return { id: capability(id), name: m.name, enabled,
      ...(m.guide && {guide:m.guide}), provides: { channels: m.channel ? [capability(id)] : [], capabilities: (m.dynamicTools ? app.capabilities.manifests.find(c => c.id === capability(id))?.actions ?? [] : m.tools).map(t => capability(id) + "_" + t.name), sources: [...m.eventSources ?? [], ...m.sources.map(s => s.name), ...snapshots.sources(capability(id)).map(s => s.name)], skills: m.skills ?? [] },
      settings: [...m.settings ?? [], ...m.secrets.map(s => ({ key: s.name, label: s.name, type: "secret" as const, required: true, help: s.purpose }))],
      values: { ...Object.fromEntries((m.settings ?? []).map(f => [f.key,isPrivatePluginField(f) ? { set: !!values[f.key] } : values[f.key] ?? null])),
        ...Object.fromEntries(m.secrets.map(s => [s.name, { set: !!secrets.get(secretKey(id, s.name)) }])) },
      status: { ...(enabled && !missing && statuses.has(id) ? statuses.get(id)! : { state: enabled ? missing ? "needs-config" : "ok" : status === "enabled" || status === "disabled" ? "off" : "error", detail: status }), ...(m.statusHint && {hint:m.statusHint}) } };
  }
  const view = (id: string) => pluginView(store.active(id) ?? store.view(id));
  function toggle(id: string, enable: boolean) {
    const v = store.active(id);
    check(v?.userApproved && v.status !== "quarantined", "No approved, non-quarantined version");
    if (app.settings.plugin(capability(id)).enabled !== undefined) {
      app.settings.patchPlugin(capability(id), { enabled: enable });
      if (v.status !== "paused") return;
    }
    store.update(id, v.sha, x => {
      x.status = enable ? "enabled" : "disabled";
      if (enable) {
        x.failures = 0;
        for (const s of Object.values(x.sources)) {
          s.invalid = s.failures = 0;
          s.paused = false;
          s.error = null;
          s.nextPollAt = 0;
        }
      }
    });
  }
  const enabledVersions = () => new Map(store.activeVersions().map(v => [v.manifest.id, pluginEnabled(v)]));
  const stopSettings = app.subscribeSettings(() => {
    if (!started || closed) return;
    const next = enabledVersions();
    if ([...next].every(([id, enabled]) => appliedOverrides.get(id) === enabled) && appliedOverrides.size === next.size) return;
    return ordered(async () => {
      const current = enabledVersions();
      const changedIds = [...new Set([...appliedOverrides.keys(), ...current.keys()])]
        .filter(id => appliedOverrides.get(id) !== current.get(id));
      if (!changedIds.length || closed) return;
      await Promise.all(changedIds.map(id => runtime.stop(id)));
      await reconcile();
      for (const id of changedIds) runtime.schedule(id);
      appliedOverrides = current;
      changed();
    });
  });
  const failures = new Set<string>();
  const builtins: Manifest[] = [];
  const initializers = new Map<string, () => Promise<void>>();
  function failed(id: string, error: unknown) {
    failures.add(id);
    runtime.failure(id, "load", error);
  }
  const managed = [];
  const snapshot = root === undefined ? repository : scan(root);
  for (const [id, error] of snapshot.errors) failed(id, error);
  for (const spec of snapshot.plugins) {
    if (!spec.manifest.node && root === undefined) { managed.push(spec); continue; }
    const { manifest } = spec, { id } = manifest;
    try {
      check(!app.capabilities.manifests.some(m => m.id === id), "Duplicate plugin " + id);
      let invoke: Run | undefined;
      const run: Run = async (call, caller) => {
        if (!invoke || closed) throw new HostError("Plugin unavailable", "unavailable");
        return invoke(call, caller);
      };
      mounts.set(id, mountContract(app, id, manifest, run, runtime.failure));
      builtins.push(manifest);
      initializers.set(id, async () => {
        const local = runtime.builtin(spec);
        locals.set(id, local);
        const direct: Run = (call, caller) => local.invoke(call, caller?.signal ?? new AbortController().signal, caller);
        await initialize(id, manifest, direct);
        invoke = direct;
        if (!manifest.tools.length && !manifest.dynamicTools && !manifest.agenda && manifest.node) return;
        const tools = plugin(id, manifest, run);
        let listed = tools.base;
        if (manifest.dynamicTools) {
          statusListeners.set(id, () => { void ordered(async () => {
            const next = closed ? listed : await tools.current();
            if (next !== listed) await app.replacePlugin(id, listed = next, true);
          }).catch(error => runtime.failure(id, "listTools", error)); });
          nodeViews.set(id, "");
        }
        listed = await tools.current();
        await app.replacePlugin(id, listed);
      });
    } catch (error) { failed(id, error); }
  }
  for (const id of failures) if (!mounts.has(id) && !id.startsWith("ext-")) {
    const close = app.nodes.bindPlugin(id, { hostCapabilities: [], sources: [], tools: [] });
    mounts.set(id, { routes: [], close });
  }
  return {
    managed, open, snapshots, setupWeb,
    workerSources: () => store.activeVersions().flatMap(v => v.manifest.dynamicSources ? snapshots.sources(capability(v.manifest.id)) : []),
    failed: () => [...failures],
    list: store.list, views: () => store.activeVersions().map(pluginView),
    subscribe(cb: () => void) { listeners.add(cb); return () => listeners.delete(cb); },
    recordTypes: () => [...builtins.map(m => ({ pluginId: m.id, name: m.name, records: m.records ?? [] })),
      ...store.activeVersions().map(({ manifest: m }) => ({ pluginId: capability(m.id), name: m.name, records: m.records ?? [] }))].filter(p => p.records.length),
    web: () => [{routes:disabledRoutes(), externalDelivery:[...channels.keys()].some(id => id.startsWith("ext-"))}, ...[...mounts.values()].map(({ routes }) => ({ routes })), ...(watch.size ? [web] : [])],
    start: () => ordered(async () => {
      for (const [id, initialize] of initializers) {
        try { await initialize(); }
        catch (error) { failed(id, error); }
      }
      for (const id of failures) await app.notifications.alert("plugin:" + id, id + " 插件加载失败，请检查清单和入口");
      await runtime.start();
      await reconcile();
      await app.main.commit(tx => app.nodes.initializeGrants(tx), context);
      appliedOverrides = enabledVersions();
      started = true;
    }),
    async close() {
      if (closed) return;
      closed = true;
      stopSettings();
      stopNodes();
      await queue;
      for (const owner of channels.keys()) stopChannel(owner);
      for (const mount of mounts.values()) mount.close();
      mounts.clear();
      for (const [id, local] of locals) {
        await local.close().catch(error => runtime.failure(id, "close", error));
        if (app.capabilities.manifests.some(m => m.id === id)) await app.replacePlugin(id, undefined, true);
      }
      locals.clear();
      await runtime.close();
      snapshots.close();
      for (const id of registered.keys()) await app.replacePlugin(capability(id), undefined, true);
      registered.clear();
    },
    async install(input: Record<string, unknown>) {
      fields(input, "path"); check(typeof input.path === "string", "Expected a package directory");
      try {
        const path = input.path;
        return await ordered(async () => {
          check(!closed, "Server shutting down");
          const p = await store.propose(path);
          changed();
          return p;
        });
      } catch (e) {
        if (e instanceof PluginError) throw e;
        throw new PluginError("Cannot read a valid plugin package");
      }
    },
    action(id: string, action: string, input: Record<string, unknown>) {
      return ordered(async () => {
        check(!closed, "Server shutting down");
        fields(input, action === "approve" || action === "rollback" ? "sha" : "");
        if (action === "approve") {
          await store.approve(id, input.sha, app.now());
        }
        else if (action === "reject") store.reject(id);
        else if (action === "rollback") store.rollback(id, input.sha);
        else if (action === "enable" || action === "disable") toggle(id, action === "enable");
        else if (action === "delete") {
          const e = store.view(id);
          const keys = new Set(store.secretNames(id));
          await runtime.stop(id);
          const saved = secrets.names(capability(id) + ".");
          if (saved.length) secrets.patch(Object.fromEntries(saved.map(key => [key,null])));
          store.remove(id);
          snapshots.remove(capability(id));
          if (e.active) secrets.patch(Object.fromEntries([...keys].map(n => [secretKey(id, n), null])));
        } else throw new PluginError("Unknown plugin action", 404);
        if (action !== "reject") await runtime.stop(id);
        await reconcile();
        if (action === "delete") await app.nodes.forgetGrants(capability(id));
        if (store.list().some(p => p.id === id)) runtime.schedule(id);
        appliedOverrides = enabledVersions();
        changed();
      });
    },
    get(id: string) {
      const key = id.slice(4);
      return { check: () => ordered(async () => {
        const v = store.active(key);
        if (v && registered.has(key)) {
          statuses.set(key,await probe((call,caller) => runtime.invoke(key,v.sha,call,caller),v.manifest));
          changed();
        }
        return view(key);
      }), patch: (input: Record<string, unknown>) => ordered(async () => {
          fields(input, "settings enabled");
          const v = store.active(key); check(v, "No approved version");
          const changes: Record<string,string | boolean | null> = {};
          if ("settings" in input) {
            const s = input.settings;
            check(record(s), "Invalid settings");
            for (const [k,value] of Object.entries(s)) {
              const field = v.manifest.settings?.find(f => f.key === k);
              if (field) {
                const parsed = pluginFieldValue(field,value);
                check(parsed !== undefined, "Invalid field");
                changes[id + "." + k] = parsed;
              } else {
                check(v.manifest.secrets.some(f => f.name === k) &&
                  (value === null || typeof value === "string" && value.length <= 8192 && /^[\x20-\x7e]+$/.test(value)), "Invalid secret settings");
                changes[secretKey(key,k)] = value;
              }
            }
          }
          if ("enabled" in input) { check(typeof input.enabled === "boolean", "Invalid enabled flag"); toggle(key, input.enabled); }
          if (Object.keys(changes).length) secrets.patch(changes);
          if (registered.has(key)) registered.set(key,"");
          await runtime.stop(key);
          await reconcile();
          runtime.schedule(key);
          appliedOverrides = enabledVersions();
          changed();
          return view(key);
        }) };
    },
  };
}
export type ExternalPlugins = ReturnType<typeof externalPlugins>;
