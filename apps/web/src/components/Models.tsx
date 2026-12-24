import { ArrowClockwise, ArrowDown, ArrowUp, CaretRight, Cloud, Plus, Trash, X } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { api, peek } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { ChainEntry, ModelCapabilities, ModelPool, ModelProvider, PoolModel, Settings, ThinkingLevel } from "../types.ts";
import { Sheet } from "./Sheets.tsx";
import { Empty, ItemIcon, Section, SettingRow, Tabs } from "./Ui.tsx";

// 1000000 → 1M, 131072 → 131K: model limits read better rounded.
function tokens(n: number) {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);
}
const day = (at: number) => new Intl.DateTimeFormat(document.documentElement.lang || "zh-Hans", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(at);
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);
const host = (url: string) => { try { return new URL(url).host; } catch { return url; } };

// Common OpenAI-compatible endpoints; picking one only fills the form.
const presets = [
  { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1" },
  { name: "Moonshot", baseUrl: "https://api.moonshot.cn/v1" },
  { name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
];

const allLevels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// A model without a level map accepts the standard ladder; otherwise offer only what it maps.
function levelsOf(caps: ModelCapabilities) {
  const map = caps.thinkingLevelMap;
  return map ? allLevels.filter(level => level === "off" || (map[level] ?? null) !== null) : ["off", "low", "medium", "high"] as ThinkingLevel[];
}

function useCapsLine() {
  const t = useT().models;
  return (caps: ModelCapabilities) => [
    `${t.window} ${tokens(caps.contextWindow)}`, `${t.output} ${tokens(caps.maxTokens)}`,
    caps.input.includes("image") ? t.textImage : t.textOnly, caps.reasoning && t.thinking,
  ].filter(Boolean).join(" · ");
}

function modelLabel(provider: ModelProvider | undefined, id: string, t: { hubMain: string; hubTask: string }) {
  if (provider?.opaque && id === "hub/main") return t.hubMain;
  if (provider?.opaque && id === "hub/task") return t.hubTask;
  return id;
}

function Chain({ title, hint, entries, pool, fallback, onChange }: {
  title: string; hint: string; entries: ChainEntry[]; pool: ModelPool; fallback: ThinkingLevel; onChange: (next: ChainEntry[]) => void;
}) {
  const t = useT().models.pool;
  const caps = useCapsLine();
  const [picking, setPicking] = useState(false);
  const find = (e: ChainEntry) => pool.providers.find(p => p.id === e.provider)?.models.find(m => m.id === e.model);
  const move = (i: number, d: number) => { const next = [...entries]; [next[i], next[i + d]] = [next[i + d]!, next[i]!]; onChange(next); };
  const setThinking = (i: number, value: string) => onChange(entries.map((x, j) => j === i
    ? { provider: x.provider, model: x.model, ...(value && { thinking: value as ThinkingLevel }) } : x));
  return (
    <Section title={title} hint={hint} action={<button className="btn" onClick={() => setPicking(true)}><Plus /> {t.add}</button>}>
      {!entries.length ? <Empty title={t.chainEmpty} /> : (
        <ol className="list chain-list">
          {entries.map((entry, i) => {
            const model = find(entry);
            const provider = pool.providers.find(p => p.id === entry.provider);
            const label = modelLabel(provider, entry.model, t);
            return (
              <li key={entry.provider + "\n" + entry.model} className="list-row chain-row">
                <span className="chain-rank">{i + 1}</span>
                <span className="list-main">
                  <span className="list-title"><b className={label === entry.model ? "mono" : undefined} title={label}>{label}</b>{label === entry.model && <small>{provider?.name ?? entry.provider}</small>}</span>
                  {model && <span className="list-meta">{caps(model.capabilities)}<Cooldown model={model} /></span>}
                </span>
                <span className="list-trail">
                  {model?.capabilities.reasoning && !model.thinkingLocked && (
                    <select className="compact" aria-label={t.thinking} title={t.thinking} value={entry.thinking ?? ""} onChange={e => setThinking(i, e.target.value)}>
                      <option value="">{t.thinking} · {t.thinkingDefault(t.levels[fallback] ?? fallback)}</option>
                      {levelsOf(model.capabilities).map(level => <option key={level} value={level}>{t.thinking} · {t.levels[level] ?? level}</option>)}
                    </select>
                  )}
                  <span className="row-actions">
                    <button className="icon-btn" title={t.up} aria-label={t.up} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp /></button>
                    <button className="icon-btn" title={t.down} aria-label={t.down} disabled={i === entries.length - 1} onClick={() => move(i, 1)}><ArrowDown /></button>
                    <button className="icon-btn" title={t.remove} aria-label={t.remove} onClick={() => onChange(entries.filter((_, j) => j !== i))}><X /></button>
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {picking && <Picker title={`${t.pickTitle}${title}`} pool={pool} taken={entries} onClose={() => setPicking(false)}
        onPick={entry => { onChange([...entries, entry]); setPicking(false); }} />}
    </Section>
  );
}

// A model that failed with a quota or auth error is skipped until the cooldown ends; the chain falls through to the next.
function Cooldown({ model }: { model: PoolModel }) {
  const t = useT().models;
  const until = model.cooldown?.until;
  if (!until || until <= Date.now()) return null;
  return <span className="model-cooldown"> · {t.cooldown(clock(until), model.cooldown!.reason)}</span>;
}

// Choose one enabled model from any provider; models already in this chain are left out.
function Picker({ title, pool, taken, onPick, onClose }: { title: string; pool: ModelPool; taken: ChainEntry[]; onPick: (entry: ChainEntry) => void; onClose: () => void }) {
  const t = useT().models.pool;
  const caps = useCapsLine();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const groups = pool.providers.map(p => ({ p, models: p.models.filter(m => m.enabled && !taken.some(e => e.provider === p.id && e.model === m.id)
    && (!q || modelLabel(p, m.id, t).toLowerCase().includes(q))) })).filter(g => g.models.length);
  const any = pool.providers.some(p => p.models.some(m => m.enabled && !taken.some(e => e.provider === p.id && e.model === m.id)));
  return (
    <Sheet title={title} onClose={onClose}>
      <p className="group-hint">{t.pickHint}</p>
      {any && <input type="search" autoFocus placeholder={t.filter} value={query} onChange={e => setQuery(e.target.value)} />}
      {!groups.length && <p className="empty">{any ? t.noMatch : t.pickEmpty}</p>}
      {groups.map(({ p, models }) => (
        <Section key={p.id} title={p.name}>
          <ul className="list">
            {models.map(m => (
              <li key={m.id}>
                <button className="list-row pick-row" onClick={() => onPick({ provider: p.id, model: m.id })}>
                  <span className="list-main">
                    <span className="list-title"><b className={p.opaque ? undefined : "mono"}>{modelLabel(p, m.id, t)}</b></span>
                    <span className="list-meta">{caps(m.capabilities)}</span>
                  </span>
                  <Plus className="pick-plus" />
                </button>
              </li>
            ))}
          </ul>
        </Section>
      ))}
    </Sheet>
  );
}

function ModelCaps({ provider, model, onChanged }: { provider: string; model: PoolModel; onChanged: (next: ModelProvider) => void }) {
  const t = useT().models;
  const caps = model.capabilities;
  const [window, setWindow] = useState(String(caps.contextWindow));
  const [output, setOutput] = useState(String(caps.maxTokens));
  const [image, setImage] = useState(caps.input.includes("image"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const manual = Object.values(caps.sources).includes("manual");
  const valid = Number.isSafeInteger(+window) && +window > 0 && Number.isSafeInteger(+output) && +output > 0;
  async function save(overrides: Parameters<typeof api.updateModel>[1]) {
    setBusy(true); setError("");
    try { onChanged(await api.updatePoolModel(provider, model.id, { overrides })); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  const source = (key: keyof typeof caps.sources) => t.pool.sources[caps.sources[key]] ?? caps.sources[key];
  return (
    <div className="caps-form">
      <label className="field"><span>{t.window} <small>{source("contextWindow")}</small></span>
        <input type="text" inputMode="numeric" value={window} onChange={e => setWindow(e.target.value.trim())} /></label>
      <label className="field"><span>{t.output} <small>{source("maxTokens")}</small></span>
        <input type="text" inputMode="numeric" value={output} onChange={e => setOutput(e.target.value.trim())} /></label>
      <label className="check-field">
        <input type="checkbox" checked={image} onChange={e => setImage(e.target.checked)} />
        <span>{t.acceptsImages} <small>{source("input")}</small></span>
      </label>
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions">
        {manual && <button className="btn quiet" disabled={busy} onClick={() => void save({})}>{t.reset}</button>}
        <button className="btn primary" disabled={busy || !valid}
          onClick={() => void save({ contextWindow: +window, maxTokens: +output, input: image ? ["text", "image"] : ["text"] })}>{t.save}</button>
      </div>
    </div>
  );
}

function ProviderForm({ provider, onDone, onCancel }: { provider?: ModelProvider; onDone: (next: ModelProvider) => void; onCancel: () => void }) {
  const t = useT().models.pool;
  const [name, setName] = useState(provider?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit() {
    setBusy(true); setError("");
    try {
      onDone(provider
        ? await api.updateProvider(provider.id, { name: name.trim(), baseUrl: baseUrl.trim(), ...(apiKey && { apiKey }) })
        : await api.addProvider({ name: name.trim(), baseUrl: baseUrl.trim(), apiKey }));
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  return (
    <form className="form" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {!provider && (
        <div className="preset-row" role="group" aria-label={t.presets}>
          {presets.map(p => (
            <button type="button" key={p.name} className={`chip-btn ${baseUrl === p.baseUrl ? "active" : ""}`} onClick={() => { setName(p.name); setBaseUrl(p.baseUrl); }}>{p.name}</button>
          ))}
        </div>
      )}
      <label className="field"><span>{t.name}</span><input type="text" value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="field"><span>{t.baseUrl}</span><input type="text" value={baseUrl} placeholder="https://…/v1" spellCheck={false} onChange={e => setBaseUrl(e.target.value)} /></label>
      <label className="field"><span>{t.apiKey}</span><input type="password" value={apiKey} autoComplete="off" placeholder={provider ? t.keepKey : "sk-…"} onChange={e => setApiKey(e.target.value)} /></label>
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions">
        <button type="submit" className="btn primary" disabled={busy || !name.trim() || !baseUrl.trim() || (!provider && !apiKey)}>
          {busy ? t.saving : provider ? t.save : t.create}
        </button>
        <button type="button" className="btn quiet" disabled={busy} onClick={onCancel}>{t.cancel}</button>
      </div>
    </form>
  );
}

// One provider in a drawer: its connection, then the models it offers with the selected ones first.
function ProviderSheet({ provider, onChanged, onDeleted, onClose }: { provider: ModelProvider; onChanged: (next: ModelProvider) => void; onDeleted: () => void; onClose: () => void }) {
  const t = useT().models.pool;
  const caps = useCapsLine();
  const [editing, setEditing] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const enabled = provider.models.filter(m => m.enabled).length;
  const [view, setView] = useState<"selected" | "all">(enabled ? "selected" : "all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tested, setTested] = useState<"" | "testing" | "ok">("");
  const shown = useMemo(() => provider.models
    .filter(m => (view === "all" || m.enabled) && (!filter || m.id.toLowerCase().includes(filter.toLowerCase())))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.id.localeCompare(b.id)), [provider.models, filter, view]);
  async function run(action: () => Promise<ModelProvider | void>) {
    setBusy(true); setError("");
    try { const next = await action(); if (next) onChanged(next); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  async function test() {
    setTested("testing"); setError("");
    try { await api.testProvider(provider.id, provider.models.find(m => m.enabled)?.id); setTested("ok"); }
    catch (err) { setTested(""); setError(errorText(err)); }
  }
  function addModel() {
    const id = prompt(t.modelPrompt)?.trim();
    if (id) void run(() => api.addPoolModel(provider.id, id));
  }
  function remove() {
    if (confirm(t.confirmDelete(provider.name))) void run(async () => { await api.deleteProvider(provider.id); onDeleted(); });
  }
  return (
    <Sheet title={provider.name} onClose={onClose}>
      <Section title={t.connection}>
        {editing ? <ProviderForm provider={provider} onCancel={() => setEditing(false)} onDone={next => { setEditing(false); onChanged(next); }} /> : (
          <ul className="list">
            {provider.baseUrl && <SettingRow title={t.host} hint={<span className="mono">{provider.baseUrl}</span>} />}
            <SettingRow title={t.apiKey} hint={provider.readonly ? t.readonly : t.key(provider.key.last4)} />
          </ul>
        )}
        {!editing && (
          <div className="form-actions start">
            <button className="btn" disabled={busy || tested === "testing" || !enabled} onClick={() => void test()}>{tested === "testing" ? t.testing : t.test}</button>
            <button className="btn" disabled={busy} onClick={() => void run(() => api.refreshProvider(provider.id))}><ArrowClockwise className={busy ? "spin" : ""} /> {t.refresh}</button>
            {!provider.readonly && <button className="btn quiet" onClick={() => setEditing(true)}>{t.edit}</button>}
            {!provider.readonly && <button className="btn quiet danger" onClick={remove}>{t.delete}</button>}
          </div>
        )}
        {tested === "ok" && <p className="group-hint ok">{t.testOk}</p>}
        {(error || provider.error) && <p className="form-error" role="alert">{error || provider.error}</p>}
      </Section>
      <Section title={t.modelsGroup} count={t.models(enabled, provider.models.length)}
        action={!provider.readonly ? <button className="btn quiet" onClick={addModel}><Plus /> {t.addModel}</button> : undefined}>
        <div className="toolbar">
          <Tabs value={view} onChange={setView} items={[{ id: "selected", label: `${t.selected} ${enabled}` }, { id: "all", label: `${t.all} ${provider.models.length}` }]} />
          {provider.models.length > 8 && <input type="search" placeholder={t.filter} value={filter} onChange={e => setFilter(e.target.value)} />}
        </div>
        {!provider.models.length && <p className="group-hint">{t.noModels}</p>}
        {shown.length > 0 && (
          <ul className="list">
            {shown.map(model => (
              <li key={model.id}>
                <div className="list-row pool-row">
                  <label className="pool-check">
                    <input type="checkbox" checked={model.enabled} disabled={busy || provider.readonly}
                      onChange={e => void run(() => api.updatePoolModel(provider.id, model.id, { enabled: e.target.checked }))} />
                    <span className="list-main">
                      <span className="list-title"><b className={provider.opaque ? undefined : "mono"}>{modelLabel(provider, model.id, t)}</b></span>
                      <span className="list-meta">{caps(model.capabilities)}<Cooldown model={model} /></span>
                    </span>
                  </label>
                  <span className="list-trail">
                    {!provider.readonly && <button className="text-btn" onClick={() => setDetail(detail === model.id ? null : model.id)}>{detail === model.id ? t.done : t.adjust}</button>}
                    {!provider.readonly && (
                      <span className="row-actions">
                        <button className="icon-btn" title={t.deleteModel} aria-label={t.deleteModel} onClick={() => void run(() => api.deletePoolModel(provider.id, model.id))}><Trash /></button>
                      </span>
                    )}
                  </span>
                </div>
                {detail === model.id && <ModelCaps provider={provider.id} model={model} onChanged={next => { setDetail(null); onChanged(next); }} />}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </Sheet>
  );
}

export function Models({ settings, onPatch }: { settings: Settings; onPatch: (next: { compactAtTokens: number }) => Promise<void> }) {
  const t = useT().models;
  const p = t.pool;
  const [pool, setPool] = useState<ModelPool | null>(() => peek<ModelPool>("/api/model-pool") ?? null);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [threshold, setThreshold] = useState(String(settings.compactAtTokens));
  const load = () => api.modelPool().then(setPool, err => setError(errorText(err)));
  useEffect(() => { void load(); }, []);
  useEffect(() => setThreshold(String(settings.compactAtTokens)), [settings.compactAtTokens]);

  function commit() {
    const value = +threshold;
    if (Number.isSafeInteger(value) && value > 0 && value !== settings.compactAtTokens) void onPatch({ compactAtTokens: value });
    else setThreshold(String(settings.compactAtTokens));
  }
  function setChain(kind: "main" | "task", entries: ChainEntry[]) {
    if (!pool) return;
    const chains = { ...pool.chains, [kind]: entries };
    setPool({ ...pool, chains });
    api.saveChains(chains).then(saved => setPool(x => x && { ...x, chains: saved }), err => { setError(errorText(err)); void load(); });
  }
  // A provider change can drop disabled models from the chains, so the server's copy is reloaded.
  function changed(next: ModelProvider) {
    setPool(x => x && { ...x, providers: x.providers.some(y => y.id === next.id) ? x.providers.map(y => y.id === next.id ? next : y) : [...x.providers, next] });
    void load();
  }
  const provider = pool?.providers.find(x => x.id === open);
  const empty = pool && !pool.providers.length;

  return <>
    {error && <p className="form-error" role="alert">{error}</p>}
    {empty ? (
      <Section title={p.providers}>
        <Empty title={p.unconfigured} hint={p.providersHint} action={<button className="btn primary" onClick={() => setAdding(true)}><Plus /> {p.addProvider}</button>} />
      </Section>
    ) : pool && <>
      <Chain title={p.main} hint={p.mainHint} entries={pool.chains.main} pool={pool} fallback="medium" onChange={next => setChain("main", next)} />
      <Chain title={p.task} hint={p.taskHint} entries={pool.chains.task} pool={pool} fallback="high" onChange={next => setChain("task", next)} />
      <Section title={p.providers} count={pool.providers.length} hint={p.providersHint}
        action={<button className="btn" onClick={() => setAdding(true)}><Plus /> {p.addProvider}</button>}>
        <ul className="list">
          {pool.providers.map(x => {
            const on = x.models.filter(m => m.enabled).length;
            return (
              <li key={x.id}>
                <button className="list-row provider-row" onClick={() => setOpen(x.id)}>
                  <ItemIcon icon={Cloud} state={x.error ? "alert" : on ? "on" : "off"} />
                  <span className="list-main">
                    <span className="list-title"><b>{x.name}</b><small>{host(x.baseUrl)}</small></span>
                    {x.error ? <span className="list-meta alert">{x.error}</span> : (
                      <span className="list-meta">{[p.models(on, x.models.length), x.readonly ? p.readonly : p.key(x.key.last4),
                        x.fetchedAt !== undefined && p.fetched(day(x.fetchedAt))].filter(Boolean).join(" · ")}</span>
                    )}
                  </span>
                  <CaretRight className="row-caret" />
                </button>
              </li>
            );
          })}
        </ul>
      </Section>
    </>}
    <Section title={p.compaction}>
      <ul className="list">
        <SettingRow title={t.compactAt} hint={t.compactHint(tokens(settings.compactAtTokens))}>
          <input type="text" className="setting-input" inputMode="numeric" value={threshold} aria-label={t.compactAt}
            onChange={e => setThreshold(e.target.value.trim())} onBlur={commit} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        </SettingRow>
      </ul>
    </Section>
    {adding && (
      <Sheet title={p.addProvider} onClose={() => setAdding(false)}>
        <p className="group-hint">{p.providersHint}</p>
        <ProviderForm onCancel={() => setAdding(false)} onDone={next => { setAdding(false); changed(next); setOpen(next.id); }} />
      </Sheet>
    )}
    {provider && <ProviderSheet provider={provider} onClose={() => setOpen(null)} onChanged={changed} onDeleted={() => { setOpen(null); void load(); }} />}
  </>;
}
