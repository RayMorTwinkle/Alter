import { Brain, CalendarBlank, CaretDown, ChatsCircle, Check, Copy, EnvelopeSimple, GithubLogo, Globe, PuzzlePiece, RssSimple, X as Cross } from "@phosphor-icons/react";
import { useEffect, useState, type ReactNode } from "react";
import { api, peek } from "../api.ts";
import { useT } from "../i18n.tsx";
import { clock } from "../format.ts";
import { Adapters } from "./Adapters.tsx";
import { DebugPanel } from "./Debug.tsx";
import { ExtPlugins } from "./ExtPlugins.tsx";
import { HeartbeatPanel } from "./Heartbeat.tsx";
import { Models } from "./Models.tsx";
import { ModelAccount } from "./ModelAccount.tsx";
import { AlwaysAllowed } from "./AlwaysAllowed.tsx";
import { Service } from "./Service.tsx";
import { StatsPanel } from "./Stats.tsx";
import type { ApprovalStats, CatalogItem, ExtPluginView, FeishuGuide, FeishuPairing, GatewayUser, HeartbeatView, PluginField, PluginView, ServiceState, Settings, SettingsPatch, SourceCreate, SourceItem, SourceTemplate, SourceView } from "../types.ts";
import { ItemIcon, Lead, SettingRow, Switch } from "./Ui.tsx";
import { SkillsPanel } from "./Skills.tsx";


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

function PluginRow({ plugin, catalog, onChanged, extra, extraAlways }: {
  plugin: PluginView; catalog: CatalogItem[]; onChanged: (view: PluginView) => void; extra?: ReactNode; extraAlways?: boolean;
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
  const provides = (["channels", "capabilities", "sources"] as const).filter(kind => plugin.provides[kind].length);
  const summary = registered(catalog, s) || provides.map(kind => s.registers[kind]).join(" · ");

  return (
    <li>
      <div className="list-row">
        <ItemIcon icon={pluginIcon(plugin.id)} state={needsYou(state) ? "alert" : plugin.enabled ? "on" : "off"} />
        <button className="list-main" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className="list-title"><b>{plugin.name}</b><small>{place}</small></span>
          {needsYou(state)
            ? <span className="list-meta alert">{t.states[state]}{plugin.status.detail && ` · ${plugin.status.detail}`}</span>
            : <span className="list-meta">{state === "ok" ? summary : t.states[state] ?? state}</span>}
        </button>
        <span className="list-trail">
          <CaretDown className={`list-caret${open ? " flip" : ""}`} aria-hidden />
          <label className="switch" title={plugin.enabled ? t.disable : t.enable}>
            <input type="checkbox" checked={plugin.enabled} disabled={busy}
              onChange={e => void act(() => api.updatePlugin(plugin.id, { enabled: e.target.checked }))} />
            <span aria-hidden />
          </label>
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

// "5 個工具 · 1 個消息來源", summed over every place the plugin runs.
function registered(items: CatalogItem[], s: ReturnType<typeof useT>["shell"]) {
  const r = { mainTools: 0, sources: 0, channels: 0 };
  for (const item of items) for (const key of ["mainTools", "sources", "channels"] as const) r[key] += item.registers[key];
  return [r.mainTools > 0 && s.counts.tools(r.mainTools), r.sources > 0 && s.counts.sources(r.sources), r.channels > 0 && s.counts.channels(r.channels)]
    .filter(Boolean).join(" · ");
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
  return (
    <section className="page-group">
      <h2>{all.shell.groups.sources}</h2>
      <Lead className="settings-hint" text={all.shell.groupHints.sources} />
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
                  <button className="text-btn" onClick={() => {
                    if (confirm(t.confirmRemove(source.name))) void api.deleteSource(source.id).then(() => setSources(l => l?.filter(s => s.id !== source.id) ?? null), () => {});
                  }}>{t.remove}</button>
                  <label className="switch" title={source.enabled ? t.disable : t.enable}>
                    <input type="checkbox" checked={source.enabled}
                      onChange={e => void api.updateSource(source.id, { enabled: e.target.checked }).then(replace, () => {})} />
                    <span aria-hidden />
                  </label>
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {sources.length === 0 && !adding && (
        <ul className="list">
          <li className="list-row">
            <ItemIcon icon={RssSimple} state="off" />
            <span className="list-main"><span className="list-title"><b>{t.empty}</b></span><span className="list-meta">{t.emptyHint}</span></span>
            <span className="list-trail"><button className="btn" onClick={() => { setAdding(true); setNotice(""); }}>{t.addSource}</button></span>
          </li>
        </ul>
      )}
      {notice && <p className="settings-hint">{notice}</p>}
      {sources.length === 0 && !adding ? null : adding && templates.length > 0
        ? <SourceForm templates={templates} onCancel={() => setAdding(false)} onCreated={(source, samples) => {
            setSources(list => [...(list ?? []), source]);
            setAdding(false);
            setNotice(t.created(source.name, samples.length));
          }} />
        : <button className="btn add-btn" onClick={() => { setAdding(true); setNotice(""); }}>{t.addSource}</button>}
    </section>
  );
}

// Feishu's owner pairing code rotates every 10 minutes until paired; a 404 means Feishu is not configured.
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

export function CapabilitiesPage({ extPlugins = [], onOpenComputers }: { extPlugins?: ExtPluginView[]; onOpenComputers?: () => void }) {
  const all = useT();
  const s = all.shell;
  const c = all.console;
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
  // What needs you comes first, then what is on; the order is fixed when the list loads so a toggle does not move a row.
  const rank = (plugin: PluginView) => needsYou(plugin.status.state) ? 0 : plugin.enabled ? 1 : 2;
  const [order, setOrder] = useState<string[]>([]);
  useEffect(() => { if (plugins && !order.length) setOrder([...plugins].sort((a, b) => rank(a) - rank(b)).map(p => p.id)); }, [plugins]);
  const sorted = plugins && [...plugins].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const alerts = plugins?.filter(plugin => needsYou(plugin.status.state)).length ?? 0;

  return (
    <section className="page wide">
      <header className="page-head"><h1>{s.capabilities}</h1><Lead text={s.capabilitiesLead} /></header>
      <div className="page-body">
        {error && <p className="form-error">{error}</p>}
        <section className="page-group">
          <h2>{s.groups.plugins}<small>{alerts > 0 ? s.needsYouCount(alerts) : plugins?.length}</small></h2>
          {!plugins && !error && <p className="empty">{all.loading}</p>}
          {sorted && (
            <ul className="list">
              {sorted.map(plugin => (
                <PluginRow key={plugin.id} plugin={plugin} onChanged={replace}
                  catalog={catalog.filter(item => item.kind === "builtin" && (item.id === plugin.id || item.id.startsWith(plugin.id + "-")))}
                  extra={plugin.id === "feishu" && feishu ? <FeishuState feishu={feishu} onChanged={refresh} /> : undefined}
                  extraAlways={plugin.id === "feishu" && !!feishu && plugin.enabled && (!feishu.paired || !feishu.account.connected)} />
              ))}
            </ul>
          )}
        </section>
        <Sources />
        <section className="page-group">
          <h2>{s.groups.external}</h2>
          <Lead className="settings-hint" text={s.groupHints.external} />
          {restricted.includes("adapters") ? (
            <div className="console-notice">
              <h3>{c.restrictedAdaptersTitle}</h3>
              <p className="settings-hint">{c.restrictedAdaptersHint}</p>
              {onOpenComputers && <div className="form-actions"><button className="btn primary" onClick={onOpenComputers}>{c.openNodes}</button></div>}
            </div>
          ) : <Adapters />}
        </section>
        {!restricted.includes("ext-plugins") && (
          <section className="page-group">
            <h2>{s.groups.community}</h2>
            <ExtPlugins plugins={extPlugins} />
          </section>
        )}
      </div>
    </section>
  );
}

export type SettingsSection = "models" | "safety" | "proactive" | "usage" | "observability" | "skills" | "system" | "general";

export function SettingsPage({ section: initial = "models", onToggleLocale, user = null, heartbeat = null, onHeartbeatChange }: {
  section?: SettingsSection;
  onToggleLocale: () => void;
  user?: GatewayUser | null;
  heartbeat?: HeartbeatView | null;
  onHeartbeatChange?: () => void;
}) {
  const all = useT();
  const t = all.settings;
  const s = all.shell;
  const [section, setSection] = useState<SettingsSection>(initial);
  const [settings, setSettings] = useState<Settings | null>(() => peek<Settings>("/api/settings") ?? null);
  const [stats, setStats] = useState<ApprovalStats | null>(() => peek<ApprovalStats>("/api/approvals/stats") ?? null);
  const [restricted, setRestricted] = useState<string[]>(() => peek<ServiceState>("/api/service")?.restrictedCapabilities ?? []);
  const [error, setError] = useState("");
  useEffect(() => { setSection(initial); }, [initial]);
  useEffect(() => {
    api.service().then(state => setRestricted(state.restrictedCapabilities ?? []), () => {});
    api.settings().then(setSettings, () => {});
    api.approvalStats().then(setStats, () => {});
  }, []);
  async function patch(next: Parameters<typeof api.updateSettings>[0]) {
    try { setSettings(await api.updateSettings(next)); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }
  // A cloud-managed instance is restricted: its owner neither runs host services nor chooses models, the gateway does.
  const managed = restricted.includes("service");
  const sections: SettingsSection[] = ["models", "safety", "proactive", "skills", "usage", "observability", ...managed ? [] : ["system" as const], "general"];

  return (
    <section className="page wide">
      <header className="page-head"><h1>{s.settings}</h1></header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={s.settings}>
          {sections.map(id => (
            <button key={id} className={section === id ? "active" : ""} aria-current={section === id ? "page" : undefined}
              onClick={() => setSection(id)}>{s.sections[id]}</button>
          ))}
        </nav>
        <div className="settings-pane">
          {error && <p className="form-error">{error}</p>}
          {section === "models" && (managed && user ? <ModelAccount /> : settings && <Models settings={settings} onPatch={patch} />)}
          {section === "safety" && <>
            {settings && (
              <section className="settings-block">
                <ul className="list">
                  <SettingRow title={t.approval} hint={<>{t.approvalHints[settings.approvalModel]}
                    {stats && stats.modelAllowed + stats.askedUser > 0 && <><br />{t.approvalCounts(stats.modelAllowed, stats.askedUser, stats.userApproved, stats.userDenied)}</>}</>}>
                    <Switch checked={settings.approvalModel === "on"} label={t.approval} onChange={on => void patch({ approvalModel: on ? "on" : "off" })} />
                  </SettingRow>
                </ul>
              </section>
            )}
            <AlwaysAllowed />
            {settings && <WorkspaceRoot value={settings.workspaceRoot} onSave={workspaceRoot => patch({ workspaceRoot })} />}
          </>}
          {section === "proactive" && <>
            {settings && (
              <section className="settings-block">
                <h3>{t.heartbeat}</h3>
                <ul className="list">
                  <SettingRow title={t.heartbeatOn}>
                    <Switch checked={settings.heartbeat.enabled} label={t.heartbeatOn} onChange={on => void patch({ heartbeat: { enabled: on } })} />
                  </SettingRow>
                  {settings.heartbeat.enabled && (
                    <SettingRow title={t.heartbeatWindow} hint={t.heartbeatHint}>
                      <span className="time-range">
                        <input type="time" aria-label={t.from} value={settings.heartbeat.start} onChange={e => void patch({ heartbeat: { start: e.target.value } })} />
                        <span>–</span>
                        <input type="time" aria-label={t.to} value={settings.heartbeat.end} onChange={e => void patch({ heartbeat: { end: e.target.value } })} />
                      </span>
                    </SettingRow>
                  )}
                  {settings.heartbeat.enabled && <Cadence heartbeat={settings.heartbeat} onSave={heartbeat => patch({ heartbeat })} />}
                </ul>
                {settings.config && <p className="setting-hint settings-foot">{t.configFile(settings.config.userPath)}</p>}
              </section>
            )}
            <HeartbeatPanel view={heartbeat} onChange={onHeartbeatChange ?? (() => {})} />
          </>}
          {section === "skills" && <SkillsPanel />}
          {section === "usage" && <StatsPanel />}
          {section === "observability" && <DebugPanel />}
          {section === "system" && <Service />}
          {section === "general" && (
            <section className="settings-block">
              <ul className="list">
                <SettingRow title={t.language}>
                  <span className="seg" role="radiogroup" aria-label={t.language}>
                    {(["hant", "hans"] as const).map(id => {
                      const on = (document.documentElement.lang === "zh-Hant") === (id === "hant");
                      return <button key={id} role="radio" aria-checked={on} className={on ? "active" : ""}
                        onClick={() => { if (!on) onToggleLocale(); }}>{t.locales[id]}</button>;
                    })}
                  </span>
                </SettingRow>
              </ul>
            </section>
          )}
        </div>
      </div>
    </section>
  );
}

type CadenceMode = "auto" | "more" | "less" | "fixed";
function Cadence({ heartbeat, onSave }: { heartbeat: Settings["heartbeat"]; onSave: (next: SettingsPatch["heartbeat"]) => Promise<void> }) {
  const t = useT().settings;
  const hours = heartbeat.intervalHours ?? null;
  const mode: CadenceMode = hours !== null ? "fixed" : heartbeat.frequency === "more" || heartbeat.frequency === "less" ? heartbeat.frequency : "auto";
  const [draft, setDraft] = useState(String(hours ?? 12));
  useEffect(() => setDraft(String(hours ?? 12)), [hours]);
  const choose = (next: CadenceMode) => void onSave(next === "fixed" ? { intervalHours: Number(draft) || 12, frequency: null }
    : { intervalHours: null, frequency: next === "auto" ? null : next });
  const commit = () => {
    const value = Math.round(Number(draft));
    if (value >= 1 && value <= 72 && value !== hours) void onSave({ intervalHours: value, frequency: null });
    else setDraft(String(hours ?? 12));
  };
  return <>
    <SettingRow title={t.cadence} hint={t.cadenceHint[mode] + t.cadenceRule}>
      <span className="seg" role="radiogroup" aria-label={t.cadence}>
        {(["auto", "more", "less", "fixed"] as const).map(id => (
          <button key={id} role="radio" aria-checked={mode === id} className={mode === id ? "active" : ""}
            onClick={() => { if (mode !== id) choose(id); }}>{t.cadences[id]}</button>
        ))}
      </span>
    </SettingRow>
    {mode === "fixed" && (
      <SettingRow title={t.cadences.fixed}>
        <span className="time-range">
          <input type="number" className="setting-input narrow" min={1} max={72} step={1} value={draft} aria-label={t.cadences.fixed}
            onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
          <span>{t.everyHours}</span>
        </span>
      </SettingRow>
    )}
  </>;
}

function WorkspaceRoot({ value, onSave }: { value: string; onSave: (next: string) => Promise<void> }) {
  const t = useT().settings;
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const next = draft.trim();
  return (
    <section className="settings-block">
      <h3>{t.workspace}</h3>
      <ul className="list">
        <SettingRow title={t.workspaceRoot} hint={t.workspaceHint}>
          <input type="text" className="setting-input wide" value={draft} spellCheck={false} aria-label={t.workspaceRoot} onChange={e => setDraft(e.target.value)}
            onBlur={() => { if (next && next !== value) void onSave(next); else setDraft(value); }}
            onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        </SettingRow>
      </ul>
    </section>
  );
}
