import { useEffect, useState } from "react";
import { api, peek } from "../api.ts";
import { useT } from "../i18n.tsx";
import { DebugPanel } from "./Debug.tsx";
import { HeartbeatPanel } from "./Heartbeat.tsx";
import { Models } from "./Models.tsx";
import { androidBridge, LocalSettingsPanel } from "./NodeSettings.tsx";
import { desktop } from "../desktop.ts";
import { AlwaysAllowed } from "./AlwaysAllowed.tsx";
import { PluginGrants } from "./PluginGrants.tsx";
import { Service } from "./Service.tsx";
import { StatsPanel } from "./Stats.tsx";
import { clock, compactNumber } from "../format.ts";
import type { ApprovalStats, GatewayUser, HeartbeatView, Node, Settings, SettingsHistoryEntry, SettingsPatch } from "../types.ts";
import { DiffBlock, Section, SettingRow, Switch } from "./Ui.tsx";

export type SettingsSection = "models" | "safety" | "proactive" | "nodes" | "usage" | "advanced" | "general";

export function SettingsPage({ section: initial = "models", onToggleLocale, user = null, heartbeat = null, onHeartbeatChange, nodes = null }: {
  section?: SettingsSection;
  nodes?: Node[] | null;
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
  const [error, setError] = useState("");
  useEffect(() => { setSection(initial); }, [initial]);
  useEffect(() => {
    api.settings().then(setSettings, () => {});
    api.approvalStats().then(setStats, () => {});
  }, []);
  async function patch(next: Parameters<typeof api.updateSettings>[0]) {
    try { setSettings(await api.updateSettings(next)); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }
  // "This device" exists only inside the Mac or Android app; a plain browser has no device of its own.
  const sections: SettingsSection[] = ["models", "safety", "proactive", ...(desktop || androidBridge() ? ["nodes" as const] : []), "usage", "advanced", "general"];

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
          {section === "models" && settings && <Models settings={settings} onPatch={patch} />}
          {section === "safety" && <>
            {settings && (
              <Section title={t.approvalGroup}>
                <ul className="list">
                  <SettingRow title={t.approval} hint={<>{t.approvalHints[settings.approvalModel]}
                    {stats && stats.modelAllowed + stats.askedUser > 0 && <><br />{t.approvalCounts(stats.modelAllowed, stats.askedUser, stats.userApproved, stats.userDenied)}</>}</>}>
                    <Switch checked={settings.approvalModel === "on"} label={t.approval} onChange={on => void patch({ approvalModel: on ? "on" : "off" })} />
                  </SettingRow>
                </ul>
              </Section>
            )}
            <AlwaysAllowed />
            {settings && <Section title={t.outputs}>
              <ul className="list">
                <SettingRow title={t.rawRetention} hint={t.retentionHint}>
                  <select aria-label={t.rawRetention} value={settings.rawRetentionDays ?? 30} onChange={event => {
                    const next = event.target.value === "forever" ? "forever" : event.target.value === "14" ? 14 : 30;
                    const current = settings.rawRetentionDays ?? 30;
                    if (next !== "forever" && (current === "forever" || next < current) && !window.confirm(t.confirmShorter)) return;
                    void patch({ rawRetentionDays: next });
                  }}>
                    <option value="14">14 {t.days}</option>
                    <option value="30">30 {t.days}</option>
                    <option value="forever">{t.forever}</option>
                  </select>
                </SettingRow>
              </ul>
            </Section>}
            <PluginGrants />
            {settings && <WorkspaceRoot value={settings.workspaceRoot} onSave={workspaceRoot => patch({ workspaceRoot })} />}
          </>}
          {section === "proactive" && <>
            {settings && (
              <Section title={t.heartbeat}>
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
              </Section>
            )}
            <HeartbeatPanel view={heartbeat} onChange={onHeartbeatChange ?? (() => {})} />
          </>}
          {section === "nodes" && <LocalSettingsPanel nodes={nodes} />}
          {section === "usage" && <StatsPanel />}
          {section === "advanced" && <>
            <Service />
            <Section><ul className="list"><CompactNow /></ul></Section>
            <Section title={t.observability} hint={t.observabilityHint}><DebugPanel /></Section>
          </>}
          {section === "general" && (
            <Section>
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
                {settings?.config && <SettingRow title={t.configTitle} hint={t.configFile(settings.config.userPath)} />}
              </ul>
            </Section>
          )}
          {section === "general" && settings?.config && <ConfigHistory onRestored={setSettings} />}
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
    <Section title={t.workspace}>
      <ul className="list">
        <SettingRow title={t.workspaceRoot} hint={t.workspaceHint}>
          <input type="text" className="setting-input wide" value={draft} spellCheck={false} aria-label={t.workspaceRoot} onChange={e => setDraft(e.target.value)}
            onBlur={() => { if (next && next !== value) void onSave(next); else setDraft(value); }}
            onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        </SettingRow>
      </ul>
    </Section>
  );
}

// Every version of user.yaml before a change, newest first; restoring is itself recorded, so it can be undone too.
function ConfigHistory({ onRestored }: { onRestored: (settings: Settings) => void }) {
  const t = useT().settings.history;
  const [entries, setEntries] = useState<SettingsHistoryEntry[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const load = () => api.settingsHistory().then(r => setEntries(r.entries), err => setMessage((err as Error).message));
  useEffect(() => { void load(); }, []);
  async function restore(id: string) {
    if (!window.confirm(t.confirm)) return;
    setBusy(id);
    setMessage("");
    try { onRestored(await api.restoreSettings(id)); setMessage(t.restored); await load(); }
    catch (err) { setMessage((err as Error).message); }
    finally { setBusy(null); }
  }
  return (
    <Section title={t.title} hint={t.hint}>
      <ul className="list">
        {entries?.length === 0 && <li className="list-row"><span className="list-meta">{t.empty}</span></li>}
        {entries?.map(entry => (
          <li key={entry.id} className="list-row config-history-row">
            <button className="config-history-head" aria-expanded={open === entry.id} onClick={() => setOpen(open === entry.id ? null : entry.id)}>
              <span className="list-title"><b>{t.sources[entry.source] ?? entry.source}</b><small className="list-meta">{clock(entry.at)}</small></span>
              <span className="list-meta config-history-summary">{summary(entry.diff)}</span>
            </button>
            {open === entry.id && (
              <div className="config-history-body">
                <DiffBlock diff={entry.diff} label={entry.path} />
                {entry.truncated && <small className="setting-hint">{t.truncated}</small>}
                <button className="btn" disabled={!!busy} onClick={() => void restore(entry.id)}>{busy === entry.id ? t.restoring : t.restore}</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {message && <p className="group-hint">{message}</p>}
    </Section>
  );
}

// The changed keys, read off the diff's added and removed lines.
function summary(diff: string) {
  const keys = new Set<string>();
  for (const line of diff.split("\n")) {
    if (!/^[+-](?![+-])/.test(line)) continue;
    const key = /^[+-]\s*([A-Za-z][\w.-]*)\s*:/.exec(line)?.[1];
    if (key) keys.add(key);
  }
  return [...keys].slice(0, 4).join("、");
}

// Compaction is the one sanctioned way to replace what the main session sees; history itself is never rewritten.
function CompactNow() {
  const t = useT().settings;
  const [state, setState] = useState<{ busy?: boolean; text?: string; error?: string }>({});
  async function run() {
    setState({ busy: true });
    try {
      const { before, after } = await api.compact();
      setState({ text: before !== undefined && after !== undefined ? t.compacted(compactNumber(before), compactNumber(after)) : t.compactDone });
    } catch (err) { setState({ error: (err as Error).message }); }
  }
  return (
    <SettingRow title={t.compactTitle} hint={state.error ? <span className="form-error">{state.error}</span> : state.text ?? t.compactHint}>
      <button className="btn" disabled={state.busy} onClick={() => void run()}>{state.busy ? t.compacting : t.compactNow}</button>
    </SettingRow>
  );
}
