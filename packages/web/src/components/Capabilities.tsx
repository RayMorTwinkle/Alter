import { Brain, Browser, CalendarBlank, CaretDown, ChatsCircle, Check, Copy, Desktop, DeviceTabletCamera, EnvelopeSimple, GithubLogo, Globe, Plus, PuzzlePiece, RssSimple, Trash, X as Cross } from "@phosphor-icons/react";
import { useEffect, useState, type ReactNode } from "react";
import { api, peek } from "../api.ts";
import { useT } from "../i18n.tsx";
import { clock, toolName } from "../format.ts";
import { Adapters } from "./Adapters.tsx";
import { Sheet } from "./Sheets.tsx";
import { SkillsPanel } from "./Skills.tsx";
import { ExtPlugins } from "./ExtPlugins.tsx";
import { NodeBrowser } from "./NodeBrowser.tsx";
import type { CapabilityTool, CapabilityTools, CatalogItem, ExtPluginView, FeishuGuide, FeishuPairing, Node, PluginField, PluginView, ServiceState, SourceCreate, SourceItem, SourceTemplate, SourceView } from "../types.ts";
import { Empty, ItemIcon, Lead, Section, SettingRow, Switch, Tabs } from "./Ui.tsx";
import { appName } from "./Nodes.tsx";


type Draft = Record<string, string | boolean>;

function Copyable({ label, value }: { label: string; value: string }) {
  const t = useT().settings;
  const [done, setDone] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch { /* clipboard unavailable; the value stays selectable */ }
  }
  return (
    <div className="copyable">
      <span>{label}</span>
      <code>{value.length > 80 ? value.slice(0, 80) + "…" : value}</code>
      <button className="text-btn" onClick={() => void copy()}>{done ? <><Check /> {t.copied}</> : <><Copy /> {t.copy}</>}</button>
    </div>
  );
}

function Field({ field, value, draft, onChange }: {
  field: PluginField; value: PluginView["values"][string]; draft: string | boolean | undefined; onChange: (v: string | boolean) => void;
}) {
  const t = useT().settings;
  const id = `field-${field.key}`;
  if (field.type === "toggle") {
    const checked = typeof draft === "boolean" ? draft : value === true;
    return (
      <label className="field toggle-field" htmlFor={id}>
        <input id={id} type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
        <span>{field.label}</span>
        {field.help && <small>{field.help}</small>}
      </label>
    );
  }
  const secretSet = typeof value === "object" && value !== null && value.set;
  const current = typeof value === "string" ? value : "";
  return (
    <label className="field" htmlFor={id}>
      <span>{field.label}{field.required && <em> *</em>}</span>
      {field.type === "select" ? (
        <select id={id} value={typeof draft === "string" ? draft : current} onChange={e => onChange(e.target.value)}>
          {(field.options ?? []).map(option => <option key={option} value={option}>{option}</option>)}
        </select>
      ) : (
        <input id={id} type={field.type === "secret" ? "password" : "text"} autoComplete="off"
          value={typeof draft === "string" ? draft : field.type === "secret" ? "" : current}
          placeholder={field.type === "secret" && secretSet ? t.secretSet : ""}
          onChange={e => onChange(e.target.value)} />
      )}
      {field.help && <small>{field.help}</small>}
    </label>
  );
}

// A plugin's own settings: setup guide, fields it declares, and the checks behind its status.
function PluginSettings({ plugin, onChanged }: { plugin: PluginView; onChanged: (view: PluginView) => void }) {
  const t = useT().settings;
  const [draft, setDraft] = useState<Draft>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [guide, setGuide] = useState<FeishuGuide | null>(null);
  useEffect(() => {
    if (plugin.id === "feishu") api.feishuGuide().then(setGuide, () => {});
  }, [plugin.id]);
  async function act(run: () => Promise<PluginView>) {
    setBusy(true);
    setError("");
    try { onChanged(await run()); setDraft({}); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  const dirty = Object.keys(draft).length > 0;
  return <>
    {guide && (
      <details className="guide" open={plugin.status.state !== "ok"}>
        <summary>{t.guideTitle}</summary>
        <ol>{guide.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
        <Copyable label={t.permissionsJson} value={guide.permissionsJson} />
        <Copyable label={t.redirectUri} value={guide.redirectUri} />
      </details>
    )}
    {plugin.settings.length > 0 && (
      <form className="plugin-form" onSubmit={e => { e.preventDefault(); void act(() => api.updatePlugin(plugin.id, { settings: draft })); }}>
        {plugin.settings.map(field => (
          <Field key={field.key} field={field} value={plugin.values[field.key] ?? null} draft={draft[field.key]}
            onChange={v => setDraft(d => ({ ...d, [field.key]: v }))} />
        ))}
        <div className="form-actions">
          <button type="submit" className="btn primary" disabled={busy || !dirty}>{busy ? t.saving : t.save}</button>
          <button type="button" className="btn" disabled={busy} onClick={() => void act(() => api.checkPlugin(plugin.id))}>{t.recheck}</button>
        </div>
      </form>
    )}
    {error && <p className="form-error">{error}</p>}
    {plugin.status.checks && plugin.status.checks.length > 0 && (
      <ul className="checks">
        {plugin.status.checks.map(check => (
          <li key={check.id} className={check.ok ? "ok" : "bad"}>
            {check.ok ? <Check aria-label={t.ok} /> : <Cross aria-label={t.notOk} />}
            <span>{check.label}</span>
            {check.detail && <small>{check.detail}</small>}
          </li>
        ))}
      </ul>
    )}
  </>;
}

type Kind = "channels" | "capabilities" | "sources";
const tabOf = { channels: "channels", sources: "sources", capabilities: "tools" } as const;

function pluginPlace(catalog: CatalogItem[], s: ReturnType<typeof useT>["shell"], id?: string) {
  const nodes = catalog.flatMap(item => item.placement.type === "node" ? [item.placement.nodeName] : []);
  // The browser always runs on a computer, even before any computer has it switched on.
  return nodes.length ? s.onComputer(nodes.join("、")) : id === "browser" ? s.onYourComputers : s.onBrain;
}

function PluginRow({ plugin, kind, catalog, toolCount, onChanged, onOpen, extra, extraAlways }: {
  plugin: PluginView; kind?: Kind; catalog: CatalogItem[]; toolCount: number; onChanged: (view: PluginView) => void; onOpen: () => void;
  extra?: ReactNode; extraAlways?: boolean;
}) {
  const all = useT();
  const t = all.settings;
  const s = all.shell;
  const [busy, setBusy] = useState(false);
  const state = plugin.status.state;
  const kinds = (["channels", "sources", "capabilities"] as const).filter(k => plugin.provides[k].length > 0);
  const k = all.capabilities;
  // On the plugins tab a row lists everything the plugin provides; elsewhere only what that tab is about.
  const summary = kind ? registered(catalog, s, kind) || s.registers[kind]
    : [...kinds.map(x => x === "capabilities" ? s.counts.tools(toolCount || plugin.provides.capabilities.length) : k.tabs[tabOf[x]]),
      ...(plugin.provides.skills?.length ? [k.skillCount(plugin.provides.skills.length)] : [])].join(" · ") || k.engine;
  async function toggle(on: boolean) {
    setBusy(true);
    try { onChanged(await api.updatePlugin(plugin.id, { enabled: on })); } catch { /* the switch snaps back */ }
    finally { setBusy(false); }
  }
  return (
    <li>
      <div className="list-row">
        <ItemIcon icon={pluginIcon(plugin.id)} state={state === "error" ? "alert" : plugin.enabled && state === "ok" ? "on" : "off"} />
        <button className="list-main" onClick={onOpen}>
          <span className="list-title"><b>{all.pluginNames[plugin.id] ?? plugin.name}</b><small>{pluginPlace(catalog, s, plugin.id)}</small></span>
          <span className={`list-meta${state === "error" ? " alert" : ""}`}>{!plugin.enabled ? t.states.off ?? summary : state === "ok" ? summary : t.states[state] ?? state}</span>
        </button>
        <span className="list-trail">
          <Switch checked={plugin.enabled} disabled={busy} label={plugin.enabled ? t.disable : t.enable} onChange={on => void toggle(on)} />
        </span>
      </div>
      {extraAlways && extra}
    </li>
  );
}

// One tool: name, what it does, and on demand the parameters a model fills in.
function ToolRow({ tool }: { tool: CapabilityTool }) {
  const k = useT().capabilities;
  const effects = useT().ext.effects as Record<string, string>;
  const [open, setOpen] = useState(false);
  const params = paramsOf(tool.parameters);
  return (
    <li>
      <button className="list-row tool-row" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="list-main">
          <span className="list-title"><b className="mono">{tool.name}</b>{tool.effect && <small>{effects[tool.effect] ?? tool.effect}</small>}</span>
          {tool.description && <span className={`list-meta${open ? "" : " clamp"}`}>{tool.description}</span>}
        </span>
        <span className="list-trail"><small className="faint">{k.paramCount(params.length)}</small><CaretDown className={`list-caret${open ? " flip" : ""}`} /></span>
      </button>
      {open && (
        <div className="tool-params">
          {!params.length ? <p className="group-hint">{k.noParams}</p> : (
            <table>
              <tbody>
                {params.map(p => (
                  <tr key={p.name}>
                    <td><code>{p.name}</code>{p.required && <em>{k.required}</em>}</td>
                    <td className="faint">{p.type}</td>
                    <td>{p.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {tool.usedBy.length > 0 && <p className="group-hint">{k.usedBy(tool.usedBy.map(u => k.users[u]).join("、"))}</p>}
        </div>
      )}
    </li>
  );
}

type Param = { name: string; type: string; required: boolean; description: string };
// Flattens a JSON Schema object's top-level properties into readable rows.
function paramsOf(schema: Record<string, unknown>): Param[] {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema.required) ? schema.required as string[] : []);
  const typeOf = (p: Record<string, unknown>): string => {
    if (Array.isArray(p.enum)) return p.enum.map(String).join(" | ");
    if (typeof p.const !== "undefined") return JSON.stringify(p.const);
    if (Array.isArray(p.anyOf)) return (p.anyOf as Record<string, unknown>[]).map(typeOf).join(" | ");
    if (p.type === "array" && p.items) return `${typeOf(p.items as Record<string, unknown>)}[]`;
    return Array.isArray(p.type) ? p.type.join(" | ") : String(p.type ?? "any");
  };
  return Object.entries(props).map(([name, p]) => ({ name, type: typeOf(p), required: required.has(name), description: String(p.description ?? "") }));
}

export function ToolList({ tools, empty }: { tools: CapabilityTool[]; empty?: string }) {
  if (!tools.length) return empty ? <Empty title={empty} /> : null;
  return <ul className="list">{tools.map(tool => <ToolRow key={tool.name} tool={tool} />)}</ul>;
}

const pluginIcons: [string, typeof PuzzlePiece][] = [["feishu", ChatsCircle], ["github", GithubLogo], ["calendar", CalendarBlank],
  ["mail", EnvelopeSimple], ["browser", Globe], ["source", RssSimple], ["memory", Brain]];
const pluginIcon = (id: string) => pluginIcons.find(([key]) => id.includes(key))?.[1] ?? PuzzlePiece;
const needsYou = (state: string) => state === "error" || state === "needs-config";

// What this plugin registers for the tab it is listed under, summed over every place it runs.
function registered(items: CatalogItem[], s: ReturnType<typeof useT>["shell"], kind: "channels" | "capabilities" | "sources") {
  const key = kind === "capabilities" ? "mainTools" : kind;
  const n = items.reduce((sum, item) => sum + item.registers[key], 0);
  if (!n) return "";
  return kind === "capabilities" ? s.counts.tools(n) : kind === "sources" ? s.counts.sources(n) : s.counts.channels(n);
}

const objectFields = new Set(["headers", "secrets"]);

function SourceForm({ templates, onCreated, onCancel }: {
  templates: SourceTemplate[]; onCreated: (source: SourceView, samples: SourceItem[]) => void; onCancel: () => void;
}) {
  const t = useT().sources;
  const [template, setTemplate] = useState<SourceTemplate>(templates[0]!);
  const [name, setName] = useState("");
  const [interval, setInterval] = useState("30");
  const [values, setValues] = useState<Record<string, string>>({});
  const [samples, setSamples] = useState<SourceItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function spec(): SourceCreate {
    const params: Record<string, unknown> = {};
    for (const field of template.fields) {
      const raw = (values[field.key] ?? "").trim();
      if (!raw) continue;
      if (objectFields.has(field.key)) {
        try { params[field.key] = JSON.parse(raw); } catch { throw new Error(t.badJson(field.label)); }
      } else params[field.key] = raw;
    }
    return { template: template.template, params, name: name.trim() || template.name, intervalMinutes: Number(interval) || 30 } as SourceCreate;
  }
  async function run(save: boolean) {
    setBusy(true);
    setError("");
    try {
      if (save) {
        const result = await api.createSource(spec());
        onCreated(result.source, result.samples);
      } else setSamples((await api.previewSource(spec())).samples);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="source-form">
      <div className="seg" role="radiogroup">
        {templates.map(item => (
          <button key={item.template} role="radio" aria-checked={item.template === template.template}
            className={item.template === template.template ? "active" : ""}
            onClick={() => { setTemplate(item); setValues({}); setSamples(null); }}>{item.name}</button>
        ))}
      </div>
      <label className="field"><span>{t.name}</span><input type="text" value={name} placeholder={template.name} onChange={e => setName(e.target.value)} /></label>
      {template.fields.map(field => (
        <label key={field.key} className="field">
          <span>{field.label}{field.required && <em> *</em>}</span>
          {objectFields.has(field.key)
            ? <textarea rows={2} value={values[field.key] ?? ""} placeholder='{"Authorization": "Bearer ${secret:api}"}' onChange={e => setValues(v => ({ ...v, [field.key]: e.target.value }))} />
            : <input type={field.type === "secret" ? "password" : "text"} autoComplete="off" value={values[field.key] ?? ""}
                onChange={e => setValues(v => ({ ...v, [field.key]: e.target.value }))} />}
          {field.help && <small>{field.help}</small>}
        </label>
      ))}
      <label className="field"><span>{t.interval}</span>
        <select value={interval} onChange={e => setInterval(e.target.value)}>
          {["5", "15", "30", "60", "180", "720"].map(m => <option key={m} value={m}>{t.every(Number(m))}</option>)}
        </select>
      </label>
      {samples && (
        <div className="source-samples">
          <span>{samples.length ? t.samples : t.noSamples}</span>
          <ul>{samples.map(item => <li key={item.id}><a href={item.url} target="_blank" rel="noreferrer">{item.title}</a></li>)}</ul>
        </div>
      )}
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions">
        <button className="btn" disabled={busy} onClick={() => void run(false)}>{t.preview}</button>
        <button className="btn primary" disabled={busy} onClick={() => void run(true)}>{t.add}</button>
        <button className="text-btn" onClick={onCancel}>{t.cancel}</button>
      </div>
    </div>
  );
}

function Sources() {
  const all = useT();
  const t = all.sources;
  const [sources, setSources] = useState<SourceView[] | null>(() => peek<SourceView[]>("/api/sources") ?? null);
  const [templates, setTemplates] = useState<SourceTemplate[]>(() => peek<SourceTemplate[]>("/api/sources/templates") ?? []);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    api.sources().then(setSources, () => setSources(null));
    api.sourceTemplates().then(setTemplates, () => {});
  }, []);
  if (!sources) return null;
  const replace = (view: SourceView) => setSources(list => list?.map(s => s.id === view.id ? view : s) ?? null);
  const add = () => { setAdding(true); setNotice(""); };
  return (
    <Section title={all.shell.groups.sources} count={sources.length || undefined} hint={all.shell.groupHints.sources}
      action={!adding && sources.length > 0 ? <button className="btn" onClick={add}><Plus /> {t.addSource}</button> : undefined}>
      {adding && templates.length > 0 && <SourceForm templates={templates} onCancel={() => setAdding(false)} onCreated={(source, samples) => {
        setSources(list => [...(list ?? []), source]);
        setAdding(false);
        setNotice(t.created(source.name, samples.length));
      }} />}
      {notice && <p className="group-hint">{notice}</p>}
      {sources.length === 0 && !adding && <Empty title={t.empty} hint={t.emptyHint} action={<button className="btn" onClick={add}><Plus /> {t.addSource}</button>} />}
      {sources.length > 0 && (
        <ul className="list">
          {sources.map(source => (
            <li key={source.id}>
              <div className="list-row">
                <ItemIcon icon={RssSimple} state={source.status.error ? "alert" : source.enabled ? "on" : "off"} />
                <div className="list-main">
                  <span className="list-title"><b>{source.name}</b><small>{templates.find(x => x.template === source.template)?.name ?? source.template}</small></span>
                  {source.status.error
                    ? <span className="list-meta alert">{t.failing} · {source.status.error}</span>
                    : <span className="list-meta">{source.enabled
                      ? [t.every(source.intervalMinutes), `${t.today} ${source.status.todayCount}`, source.status.lastPollAt > 0 && `${t.last} ${clock(source.status.lastPollAt)}`].filter(Boolean).join(" · ")
                      : t.off}</span>}
                </div>
                <span className="list-trail">
                  <span className="row-actions">
                    <button className="icon-btn" title={t.remove} aria-label={t.remove} onClick={() => {
                      if (confirm(t.confirmRemove(source.name))) void api.deleteSource(source.id).then(() => setSources(l => l?.filter(s => s.id !== source.id) ?? null), () => {});
                    }}><Trash /></button>
                  </span>
                  <Switch checked={source.enabled} label={source.enabled ? t.disable : t.enable}
                    onChange={on => void api.updateSource(source.id, { enabled: on }).then(replace, () => {})} />
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function useFeishu() {
  const [feishu, setFeishu] = useState<FeishuPairing | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => api.feishu().then(status => {
      setFeishu(status);
      if (!status.paired) timer = setTimeout(poll, 15_000);
    }, () => setFeishu(null));
    void poll();
    return () => clearTimeout(timer);
  }, [tick]);
  return { feishu, refresh: () => setTick(n => n + 1) };
}

function FeishuState({ feishu, onChanged }: { feishu: FeishuPairing; onChanged: () => void }) {
  const all = useT();
  const s = all.shell;
  if (!feishu.paired) return (
    <div className="plugin-extra">
      <small>{s.feishuPairTitle}</small>
      <b className="pairing-code-value">{feishu.code.slice(0, 3)} {feishu.code.slice(3)}</b>
    </div>
  );
  if (!feishu.account.connected) return (
    <div className="plugin-extra">
      <small>{all.feishuConnectHint}</small>
      <a className="btn" href="/api/feishu/oauth/start">{all.feishuConnect}</a>
    </div>
  );
  return (
    <div className="plugin-extra">
      <small>{s.feishuAccount(feishu.account.name ?? all.feishuConnected)}</small>
      <button className="text-btn" onClick={() => {
        if (confirm(all.feishuDisconnectConfirm)) void api.disconnectFeishu().then(onChanged, () => {});
      }}>{all.feishuDisconnect}</button>
    </div>
  );
}

type Tab = "plugins" | "channels" | "sources" | "tools" | "skills";

// Capabilities: the plugins Alter has, then each kind of capability they register — where you talk to it,
// what flows in, the tools it can use — and the skills that tell it how.
export function CapabilitiesPage({ extPlugins = [], nodes = [], onOpenComputers, onOpenNodeSettings, openPlugin }: {
  extPlugins?: ExtPluginView[]; nodes?: Node[]; onOpenComputers?: () => void; onOpenNodeSettings?: (nodeId: string) => void; openPlugin?: string;
}) {
  const all = useT();
  const s = all.shell;
  const c = all.console;
  const k = all.capabilities;
  const [tab, setTabState] = useState<Tab>(() => {
    try { const saved = localStorage.getItem("alter.capabilities.tab"); return (["plugins", "channels", "sources", "tools", "skills"].includes(saved ?? "") ? saved : "plugins") as Tab; }
    catch { return "plugins"; }
  });
  const setTab = (next: Tab) => { setTabState(next); try { localStorage.setItem("alter.capabilities.tab", next); } catch { /* convenience only */ } };
  const [plugins, setPlugins] = useState<PluginView[] | null>(() => peek<PluginView[]>("/api/plugins") ?? null);
  const [catalog, setCatalog] = useState<CatalogItem[]>(() => peek<CatalogItem[]>("/api/catalog") ?? []);
  const [tools, setTools] = useState<CapabilityTools[]>(() => peek<CapabilityTools[]>("/api/capabilities/tools") ?? []);
  const [restricted, setRestricted] = useState<string[]>(() => peek<ServiceState>("/api/service")?.restrictedCapabilities ?? []);
  const [open, setOpen] = useState<string | null>(openPlugin ?? null);
  const [error, setError] = useState("");
  const { feishu, refresh } = useFeishu();
  const reloadMeta = () => {
    api.catalog().then(setCatalog, () => {});
    api.capabilityTools().then(setTools, () => {});
  };
  useEffect(() => {
    api.service().then(state => setRestricted(state.restrictedCapabilities ?? []), () => {});
    api.plugins().then(setPlugins, err => setError(String(err.message ?? err)));
    reloadMeta();
  }, []);
  const replace = (view: PluginView) => { setPlugins(list => list?.map(p => p.id === view.id ? view : p) ?? null); reloadMeta(); };
  const list = plugins ?? [];
  const visible = list.filter(p => p.id !== "sources");
  const of = (kind: Kind) => visible.filter(p => p.provides[kind].length > 0);
  // Only failures earn a badge; a plugin you never configured is not waiting on you.
  const alerts = (items: PluginView[]) => items.filter(p => p.enabled && p.status.state === "error").length;
  const groups = { channels: of("channels"), sources: of("sources"), tools: of("capabilities") };
  const catalogOf = (id: string) => catalog.filter(item => item.kind === "builtin" && (item.id === id || item.id.startsWith(id + "-")));
  const toolsOf = (id: string) => tools.filter(x => x.id === id || x.id.startsWith(id + "-")).flatMap(x => x.tools)
    .filter((tool, i, arr) => arr.findIndex(y => y.name === tool.name) === i);
  const feishuExtra = (plugin: PluginView) => plugin.id === "feishu" && feishu ? <FeishuState feishu={feishu} onChanged={refresh} /> : undefined;
  const row = (plugin: PluginView, kind?: Kind) => (
    <PluginRow key={plugin.id} plugin={plugin} kind={kind} toolCount={toolsOf(plugin.id).length} onChanged={replace} onOpen={() => setOpen(plugin.id)} catalog={catalogOf(plugin.id)}
      extra={kind === "channels" ? feishuExtra(plugin) : undefined}
      extraAlways={kind === "channels" && plugin.id === "feishu" && !!feishu && plugin.enabled && (!feishu.paired || !feishu.account.connected)} />
  );
  const opened = list.find(p => p.id === open);
  const sourcesEngine = list.find(p => p.id === "sources");
  const external = catalog.filter(item => item.kind === "mcp" || item.kind === "cli" || item.kind === "http");
  const community = catalog.filter(item => item.kind === "community");
  // Plugins hosted by a node app (e.g. the Android node); they are switched and configured on the device itself.
  const native = catalog.filter(item => item.kind === "native");
  const nativeTools = (id: string) => toolsOf(id).map(tool => ({ ...tool, name: toolName(tool.name) }));

  return (
    <section className="page wide">
      <header className="page-head"><h1>{k.title}</h1><Lead text={k.lead} /></header>
      <div className="page-body">
        <Tabs label={k.title} value={tab} onChange={setTab} items={[
          { id: "plugins", label: k.tabs.plugins, badge: alerts(visible) + extPlugins.filter(p => p.pending).length },
          { id: "channels", label: k.tabs.channels, badge: alerts(groups.channels) },
          { id: "sources", label: k.tabs.sources, badge: alerts(groups.sources) },
          { id: "tools", label: k.tabs.tools },
          { id: "skills", label: k.tabs.skills },
        ]} />
        {error && <p className="form-error">{error}</p>}
        {!plugins && !error && tab !== "skills" && <p className="empty">{all.loading}</p>}

        {plugins && tab === "plugins" && <>
          <Section title={k.builtin} count={list.length} hint={k.builtinHint}>
            <ul className="list">{list.map(p => row(p))}</ul>
          </Section>
          {native.length > 0 && (
            <Section title={s.groups.native} count={native.length} hint={s.groupHints.native}>
              <ul className="list">{native.map(item => {
                const offline = item.placement.type === "node" && item.online === false;
                const state = offline ? "off" : item.state === "error" || item.state === "needs-config" ? "alert" : item.enabled && item.state === "ok" ? "on" : "off";
                const states: Record<string, string> = all.settings.states;
                const status = offline ? k.offline : states[item.state] ?? item.state;
                return (
                  <li key={item.id} className="list-row">
                    <ItemIcon icon={DeviceTabletCamera} state={state} />
                    <span className="list-main">
                      <span className="list-title"><b>{item.name}</b>{item.placement.type === "node" && <small>{s.onComputer(item.placement.nodeName)}</small>}</span>
                      <span className="list-meta">{[status, s.counts.tools(item.registers.mainTools), !offline && item.detail].filter(Boolean).join(" · ")}</span>
                    </span>
                    {(onOpenNodeSettings || onOpenComputers) && <span className="list-trail"><button className="text-btn"
                      onClick={() => item.placement.type === "node" && onOpenNodeSettings ? onOpenNodeSettings(item.placement.nodeId) : onOpenComputers?.()}>{s.manage}</button></span>}
                  </li>
                );
              })}</ul>
            </Section>
          )}
          <Section title={s.groups.external} count={external.length || undefined} hint={s.groupHints.external}>
            {restricted.includes("adapters") ? (
              <div className="empty-card">
                <b>{c.restrictedAdaptersTitle}</b>
                <span>{c.restrictedAdaptersHint}</span>
                {onOpenComputers && <button className="btn" onClick={onOpenComputers}>{c.openNodes}</button>}
              </div>
            ) : <>
              <Adapters />
              {nodes.some(n => n.adapters?.length) && onOpenComputers && <p className="group-hint">{k.nodeAdapters} <button className="text-btn inline" onClick={onOpenComputers}>{c.openNodes}</button></p>}
            </>}
          </Section>
          {!restricted.includes("ext-plugins") && (extPlugins.length > 0 || community.length > 0) && (
            <Section title={s.groups.community} hint={all.ext.hint}><ExtPlugins plugins={extPlugins} /></Section>
          )}
        </>}

        {plugins && tab === "channels" && <>
          <Section title={k.bundled} hint={k.channelsHint}>
            <ul className="list">
              <li className="list-row">
                <ItemIcon icon={Browser} state="on" />
                <span className="list-main"><span className="list-title"><b>{k.web}</b></span><span className="list-meta">{k.webHint}</span></span>
              </li>
              {nodes.filter(n => !n.cloud).map(node => (
                <li key={node.id} className="list-row">
                  <ItemIcon icon={Desktop} state={node.online ? "on" : "off"} />
                  <span className="list-main">
                    <span className="list-title"><b>{node.name}</b><small>{appName(node, k.app)}</small></span>
                    <span className="list-meta">{node.online ? k.appHint : k.offline}</span>
                  </span>
                  {onOpenComputers && <span className="list-trail"><button className="text-btn" onClick={onOpenComputers}>{s.manage}</button></span>}
                </li>
              ))}
            </ul>
          </Section>
          <Section title={k.imChannels} hint={k.imHint}>
            {groups.channels.length ? <ul className="list">{groups.channels.map(p => row(p, "channels"))}</ul> : <Empty title={k.noChannels} />}
          </Section>
        </>}

        {plugins && tab === "sources" && <>
          {sourcesEngine && !sourcesEngine.enabled && (
            <div className="empty-card">
              <b>{k.sourcesOff}</b>
              <button className="btn" onClick={() => void api.updatePlugin("sources", { enabled: true }).then(replace, () => {})}>{k.turnOn}</button>
            </div>
          )}
          <Sources />
          <Section title={k.accounts} hint={k.accountsHint}>
            {groups.sources.length ? <ul className="list">{groups.sources.map(p => row(p, "sources"))}</ul> : <Empty title={k.noAccounts} />}
          </Section>
        </>}

        {plugins && tab === "tools" && <>
          <p className="group-hint">{k.toolsHint}</p>
          {groups.tools.map(p => {
            const own = toolsOf(p.id);
            return (
              <Section key={p.id} title={all.pluginNames[p.id] ?? p.name} count={own.length || undefined}
                className={p.enabled && p.status.state === "ok" ? "" : "dim"}
                action={<button className="text-btn" onClick={() => setOpen(p.id)}>{!p.enabled ? all.settings.states.off : p.status.state === "ok" ? s.manage : all.settings.states[p.status.state]}</button>}>
                <ToolList tools={own} empty={k.noTools} />
              </Section>
            );
          })}
          {[...native, ...external, ...community].map(item => {
            const own = item.kind === "native" ? nativeTools(item.id) : toolsOf(item.id);
            return (
              <Section key={item.id} title={item.name} count={own.length || undefined}
                className={item.enabled && item.state === "ok" ? "" : "dim"}
                hint={item.placement.type === "node" ? s.onComputer(item.placement.nodeName) : undefined}>
                <ToolList tools={own} empty={k.noTools} />
              </Section>
            );
          })}
        </>}

        {tab === "skills" && <SkillsPanel />}
      </div>

      {opened && (
        <Sheet title={all.pluginNames[opened.id] ?? opened.name} onClose={() => setOpen(null)}>
          <Section title={k.status}>
            <ul className="list">
              <SettingRow title={opened.enabled ? all.settings.states[opened.status.state] ?? opened.status.state : all.settings.states.off}
                hint={[opened.id === "browser" && opened.status.detail ? undefined : pluginPlace(catalogOf(opened.id), s, opened.id), opened.status.detail, opened.status.hint].filter(Boolean).join(" · ")}>
                <Switch checked={opened.enabled} label={opened.enabled ? all.settings.disable : all.settings.enable}
                  onChange={on => void api.updatePlugin(opened.id, { enabled: on }).then(replace, () => {})} />
              </SettingRow>
            </ul>
            {feishuExtra(opened)}
          </Section>
          <Section title={k.provides} hint={k.providesHint}>
            <div className="chip-row">
              {(["channels", "sources", "capabilities"] as const).filter(kind => opened.provides[kind].length > 0).map(kind => (
                <button key={kind} className="chip-btn" onClick={() => { setOpen(null); setTab(tabOf[kind]); }}>
                  {kind === "capabilities" ? s.counts.tools(toolsOf(opened.id).length || opened.provides.capabilities.length) : k.tabs[tabOf[kind]]} →
                </button>
              ))}
              {!!opened.provides.skills?.length && (
                <button className="chip-btn" onClick={() => { setOpen(null); setTab("skills"); }}>{k.skillCount(opened.provides.skills.length)} →</button>
              )}
            </div>
          </Section>
          {/* The browser is set up per computer; the same controls as on the node page, one block per computer. */}
          {opened.id === "browser" && <BrowserComputers nodes={nodes} onOpenComputers={onOpenComputers} />}
          {opened.id !== "browser" && (opened.settings.length > 0 || opened.id === "feishu" || (opened.status.checks?.length ?? 0) > 0) && (
            <Section title={k.config}><PluginSettings plugin={opened} onChanged={replace} /></Section>
          )}
          {opened.provides.capabilities.length > 0 && (
            <Section title={k.tabs.tools} count={toolsOf(opened.id).length || undefined}>
              <ToolList tools={toolsOf(opened.id)} empty={k.noTools} />
            </Section>
          )}
        </Sheet>
      )}
    </section>
  );
}

function BrowserComputers({ nodes, onOpenComputers }: { nodes: Node[]; onOpenComputers?: () => void }) {
  const all = useT();
  const t = all.browser;
  const computers = nodes.filter(n => !n.cloud);
  const online = computers.filter(n => n.online);
  const offline = computers.filter(n => !n.online);
  return <>
    {online.length === 0 && (
      <Section title={t.title}>
        <Empty title={computers.length ? t.allOffline : t.noComputer} hint={t.computerHint}
          action={onOpenComputers && <button className="btn" onClick={onOpenComputers}>{all.console.openNodes}</button>} />
      </Section>
    )}
    {online.map(node => <NodeBrowser key={node.id} node={node} title={online.length > 1 || offline.length ? t.on(node.name) : t.title} />)}
    {offline.length > 0 && online.length > 0 && <p className="group-hint">{t.offline(offline.map(n => n.name).join("、"))}</p>}
  </>;
}
