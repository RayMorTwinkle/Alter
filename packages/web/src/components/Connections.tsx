import { Brain, Browser, CalendarBlank, CaretDown, ChatsCircle, Check, Copy, Desktop, EnvelopeSimple, GithubLogo, Globe, Plus, PuzzlePiece, RssSimple, Trash, X as Cross } from "@phosphor-icons/react";
import { useEffect, useState, type ReactNode } from "react";
import { api, peek } from "../api.ts";
import { useT } from "../i18n.tsx";
import { clock } from "../format.ts";
import { Adapters } from "./Adapters.tsx";
import { ExtPlugins } from "./ExtPlugins.tsx";
import type { CatalogItem, ExtPluginView, FeishuGuide, FeishuPairing, Node, PluginField, PluginView, ServiceState, SourceCreate, SourceItem, SourceTemplate, SourceView } from "../types.ts";
import { Empty, ItemIcon, Lead, Section, Switch, Tabs } from "./Ui.tsx";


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

function PluginRow({ plugin, kind, catalog, onChanged, extra, extraAlways }: {
  plugin: PluginView; kind: "channels" | "capabilities" | "sources"; catalog: CatalogItem[]; onChanged: (view: PluginView) => void; extra?: ReactNode; extraAlways?: boolean;
}) {
  const all = useT();
  const t = all.settings;
  const s = all.shell;
  // Rows start closed; the dot and the line under the name tell which one needs attention.
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [guide, setGuide] = useState<FeishuGuide | null>(null);
  useEffect(() => {
    if (open && plugin.id === "feishu" && !guide) api.feishuGuide().then(setGuide, () => {});
  }, [open, plugin.id, guide]);

  async function act(run: () => Promise<PluginView>) {
    setBusy(true);
    setError("");
    try {
      onChanged(await run());
      setDraft({});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  const dirty = Object.keys(draft).length > 0;
  const state = plugin.status.state;
  const nodes = catalog.flatMap(item => item.placement.type === "node" ? [item.placement.nodeName] : []);
  const place = nodes.length ? s.onComputer(nodes.join("、")) : s.onBrain;
  const summary = registered(catalog, s, kind) || s.registers[kind];
  const name = all.pluginNames[plugin.id] ?? plugin.name;

  return (
    <li>
      <div className="list-row">
        <ItemIcon icon={pluginIcon(plugin.id)} state={state === "error" ? "alert" : plugin.enabled && state === "ok" ? "on" : "off"} />
        <button className="list-main" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className="list-title"><b>{name}</b><small>{place}</small></span>
          {needsYou(state)
            ? <span className={`list-meta${state === "error" ? " alert" : ""}`}>{t.states[state]}</span>
            : <span className="list-meta">{state === "ok" ? summary : t.states[state] ?? state}</span>}
        </button>
        <span className="list-trail">
          <CaretDown className={`list-caret${open ? " flip" : ""}`} aria-hidden />
          <Switch checked={plugin.enabled} disabled={busy} label={plugin.enabled ? t.disable : t.enable}
            onChange={on => void act(() => api.updatePlugin(plugin.id, { enabled: on }))} />
        </span>
      </div>
      {(open || extraAlways) && extra}
      {open && (
        <div className="list-detail">
          {guide && (
            <details className="guide" open={state !== "ok"}>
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
        </div>
      )}
    </li>
  );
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

type ConnectionTab = "channels" | "sources" | "tools";

// Connections: where you talk to Alter, what flows in, and what Alter can use. A plugin shows under every kind it registers.
export function ConnectionsPage({ extPlugins = [], nodes = [], onOpenComputers }: { extPlugins?: ExtPluginView[]; nodes?: Node[]; onOpenComputers?: () => void }) {
  const all = useT();
  const s = all.shell;
  const c = all.console;
  const k = all.connections;
  const [tab, setTab] = useState<ConnectionTab>("channels");
  const [plugins, setPlugins] = useState<PluginView[] | null>(() => peek<PluginView[]>("/api/plugins") ?? null);
  const [catalog, setCatalog] = useState<CatalogItem[]>(() => peek<CatalogItem[]>("/api/catalog") ?? []);
  const [restricted, setRestricted] = useState<string[]>(() => peek<ServiceState>("/api/service")?.restrictedCapabilities ?? []);
  const [error, setError] = useState("");
  const { feishu, refresh } = useFeishu();
  useEffect(() => {
    api.service().then(state => setRestricted(state.restrictedCapabilities ?? []), () => {});
    api.plugins().then(setPlugins, err => setError(String(err.message ?? err)));
    api.catalog().then(setCatalog, () => {});
  }, []);
  const replace = (view: PluginView) => setPlugins(list => list?.map(p => p.id === view.id ? view : p) ?? null);
  // The template-source engine is shown through the subscriptions it runs, not as a row of its own.
  const visible = (plugins ?? []).filter(p => p.id !== "sources");
  const of = (kind: "channels" | "capabilities" | "sources") => visible.filter(p => p.provides[kind].length > 0);
  // Only failures earn a badge; a plugin you never configured is not waiting on you.
  const alerts = (list: PluginView[]) => list.filter(p => p.enabled && p.status.state === "error").length;
  const groups = { channels: of("channels"), sources: of("sources"), tools: of("capabilities") };
  const row = (plugin: PluginView, kind: "channels" | "capabilities" | "sources") => (
    <PluginRow key={plugin.id} plugin={plugin} kind={kind} onChanged={replace}
      catalog={catalog.filter(item => item.kind === "builtin" && (item.id === plugin.id || item.id.startsWith(plugin.id + "-")))}
      extra={plugin.id === "feishu" && feishu ? <FeishuState feishu={feishu} onChanged={refresh} /> : undefined}
      extraAlways={plugin.id === "feishu" && !!feishu && plugin.enabled && (!feishu.paired || !feishu.account.connected)} />
  );
  const sourcesEngine = plugins?.find(p => p.id === "sources");

  return (
    <section className="page wide">
      <header className="page-head"><h1>{k.title}</h1><Lead text={k.lead} /></header>
      <div className="page-body">
        <Tabs label={k.title} value={tab} onChange={setTab} items={[
          { id: "channels", label: k.tabs.channels, badge: alerts(groups.channels) },
          { id: "sources", label: k.tabs.sources, badge: alerts(groups.sources) },
          { id: "tools", label: k.tabs.tools, badge: alerts(groups.tools) + extPlugins.filter(p => p.pending).length },
        ]} />
        {error && <p className="form-error">{error}</p>}
        {!plugins && !error && <p className="empty">{all.loading}</p>}
        {plugins && tab === "channels" && <>
          <Section title={k.builtIn} hint={k.channelsHint}>
            <ul className="list">
              <li className="list-row">
                <ItemIcon icon={Browser} state="on" />
                <span className="list-main"><span className="list-title"><b>{k.web}</b></span><span className="list-meta">{k.webHint}</span></span>
              </li>
              {nodes.filter(n => !n.cloud).map(node => (
                <li key={node.id} className="list-row">
                  <ItemIcon icon={Desktop} state={node.online ? "on" : "off"} />
                  <span className="list-main">
                    <span className="list-title"><b>{node.name}</b><small>{k.app}</small></span>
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
          <Section title={s.groups.plugins} count={groups.tools.length} hint={k.toolsHint}>
            <ul className="list">{groups.tools.map(p => row(p, "capabilities"))}</ul>
          </Section>
          <Section title={s.groups.external} hint={s.groupHints.external}>
            {restricted.includes("adapters") ? (
              <div className="empty-card">
                <b>{c.restrictedAdaptersTitle}</b>
                <span>{c.restrictedAdaptersHint}</span>
                {onOpenComputers && <button className="btn" onClick={onOpenComputers}>{c.openNodes}</button>}
              </div>
            ) : <Adapters />}
          </Section>
          {!restricted.includes("ext-plugins") && extPlugins.length > 0 && (
            <Section title={s.groups.community} hint={all.ext.hint}>
              <ExtPlugins plugins={extPlugins} />
            </Section>
          )}
        </>}
      </div>
    </section>
  );
}
