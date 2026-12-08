import { ArrowClockwise, ArrowDown, ArrowUp, CaretRight, Plus, Trash, X } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { api, peek } from "../api.ts";
import { useT } from "../i18n.tsx";
import type { ChainEntry, ModelCapabilities, ThinkingLevel, ModelPool, ModelProvider, PoolModel, Settings } from "../types.ts";
import { Lead, SettingRow } from "./Ui.tsx";

// 1000000 → 1M, 131072 → 131K: model limits read better rounded.
function tokens(n: number) {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);
}
const day = (at: number) => new Intl.DateTimeFormat(document.documentElement.lang || "zh-Hans", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(at);
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

// Common OpenAI-compatible endpoints; picking one only fills the form.
const presets = [
  { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1" },
  { name: "Moonshot", baseUrl: "https://api.moonshot.cn/v1" },
  { name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
];

function useCapsLine() {
  const t = useT().models;
  return (caps: ModelCapabilities) => {
    const levels = Object.entries(caps.thinkingLevelMap ?? {}).filter(([, value]) => value !== null).map(([level]) => level);
    return `${t.window} ${tokens(caps.contextWindow)} · ${t.output} ${tokens(caps.maxTokens)} · ${caps.input.includes("image") ? t.textImage : t.textOnly}`
      + (caps.reasoning ? ` · ${t.thinking} ${levels.length ? levels.join(" / ") : t.yes}` : "");
  };
}

const allLevels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// A model without a level map accepts the standard ladder; otherwise offer only what it maps.
function levelsOf(caps: ModelCapabilities) {
  const map = caps.thinkingLevelMap;
  return map ? allLevels.filter(level => level === "off" || (map[level] ?? null) !== null) : ["off", "low", "medium", "high"] as ThinkingLevel[];
}

function Chain({ title, hint, entries, pool, fallback, onChange }: { title: string; hint: string; entries: ChainEntry[]; pool: ModelPool; fallback: ThinkingLevel; onChange: (next: ChainEntry[]) => void }) {
  const t = useT().models.pool;
  const caps = useCapsLine();
  const find = (e: ChainEntry) => pool.providers.find(p => p.id === e.provider)?.models.find(m => m.id === e.model);
  const key = (e: ChainEntry) => e.provider + "\n" + e.model;
  const choices = pool.providers.flatMap(p => p.models.filter(m => m.enabled && !entries.some(e => e.provider === p.id && e.model === m.id)).map(m => ({ p, m })));
  const move = (i: number, d: number) => { const next = [...entries]; [next[i], next[i + d]] = [next[i + d]!, next[i]!]; onChange(next); };
  return (
    <div className="chain">
      <h4>{title}</h4>
      <p className="setting-hint">{hint}</p>
      <ol className="list chain-list">
        {!entries.length && <li className="list-row empty-row">{t.emptyChain}</li>}
        {entries.map((entry, i) => {
          const model = find(entry);
          const provider = pool.providers.find(p => p.id === entry.provider);
          return (
            <li key={key(entry)} className="list-row chain-row">
              <span className="chain-rank">{i + 1}</span>
              <span className="list-main">
                <span className="list-title"><code>{entry.model}</code><small>{provider?.name ?? entry.provider}</small></span>
                {model && <span className="list-meta">{caps(model.capabilities)}</span>}
              </span>
              {model?.capabilities.reasoning && (
                <select className="thinking-select" aria-label={t.thinking} title={t.thinking} value={entry.thinking ?? ""}
                  onChange={e => onChange(entries.map((x, j) => j === i ? { provider: x.provider, model: x.model, ...(e.target.value && { thinking: e.target.value as ThinkingLevel }) } : x))}>
                  <option value="">{t.thinkingDefault(t.levels[fallback] ?? fallback)}</option>
                  {levelsOf(model.capabilities).map(level => <option key={level} value={level}>{t.levels[level] ?? level}</option>)}
                </select>
              )}
              <span className="list-trail chain-actions">
                <button className="icon-btn" title={t.up} aria-label={t.up} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp /></button>
                <button className="icon-btn" title={t.down} aria-label={t.down} disabled={i === entries.length - 1} onClick={() => move(i, 1)}><ArrowDown /></button>
                <button className="icon-btn" title={t.remove} aria-label={t.remove} onClick={() => onChange(entries.filter((_, j) => j !== i))}><X /></button>
              </span>
            </li>
          );
        })}
      </ol>
      {choices.length > 0 && (
        <select className="chain-add" value="" aria-label={t.add} onChange={e => {
          const [provider, model] = e.target.value.split("\n");
          if (provider && model) onChange([...entries, { provider, model }]);
        }}>
          <option value="">{t.add}…</option>
          {pool.providers.map(p => {
            const list = choices.filter(c => c.p.id === p.id);
            return list.length ? <optgroup key={p.id} label={p.name}>{list.map(({ m }) => <option key={m.id} value={p.id + "\n" + m.id}>{m.id}</option>)}</optgroup> : null;
          })}
        </select>
      )}
    </div>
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
    <div className="list-detail model-form">
      <label className="field">{t.window} <small>{source("contextWindow")}</small><input type="text" inputMode="numeric" value={window} onChange={e => setWindow(e.target.value.trim())} /></label>
      <label className="field">{t.output} <small>{source("maxTokens")}</small><input type="text" inputMode="numeric" value={output} onChange={e => setOutput(e.target.value.trim())} /></label>
      <label className="field toggle-field">
        <input type="checkbox" checked={image} onChange={e => setImage(e.target.checked)} />
        <span>{t.acceptsImages} <small>{source("input")}</small></span>
      </label>
      {error && <p className="form-error">{error}</p>}
      <div className="model-actions">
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
    <div className="provider-form model-form">
      {!provider && (
        <div className="preset-row">
          <span className="setting-hint">{t.presets}</span>
          {presets.map(p => (
            <button key={p.name} className={`chip-btn ${baseUrl === p.baseUrl ? "active" : ""}`} onClick={() => { setName(p.name); setBaseUrl(p.baseUrl); }}>{p.name}</button>
          ))}
        </div>
      )}
      <label className="field">{t.name}<input type="text" value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="field">{t.baseUrl}<input type="text" value={baseUrl} placeholder="https://…/v1" onChange={e => setBaseUrl(e.target.value)} /></label>
      <label className="field">{t.apiKey}<input type="password" value={apiKey} autoComplete="off" placeholder={provider ? t.keepKey : "sk-…"} onChange={e => setApiKey(e.target.value)} /></label>
      {error && <p className="form-error">{error}</p>}
      <div className="model-actions">
        <button className="btn quiet" disabled={busy} onClick={onCancel}>{t.cancel}</button>
        <button className="btn primary" disabled={busy || !name.trim() || !baseUrl.trim() || (!provider && !apiKey)} onClick={() => void submit()}>
          {busy ? t.saving : provider ? t.save : t.create}
        </button>
      </div>
    </div>
  );
}

function Provider({ provider, onChanged, onDeleted }: { provider: ModelProvider; onChanged: (next: ModelProvider) => void; onDeleted: () => void }) {
  const t = useT().models.pool;
  const caps = useCapsLine();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const enabled = provider.models.filter(m => m.enabled).length;
  // Selected models first, so a long fetched list still shows what is in use.
  const shown = useMemo(() => provider.models
    .filter(m => !filter || m.id.toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.id.localeCompare(b.id)), [provider.models, filter]);
  async function run(action: () => Promise<ModelProvider | void>) {
    setBusy(true); setError("");
    try { const next = await action(); if (next) onChanged(next); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  const [testState, setTestState] = useState<"" | "testing" | "ok">("");
  async function test() {
    setTestState("testing"); setError("");
    try { await api.testProvider(provider.id, provider.models.find(m => m.enabled)?.id); setTestState("ok"); }
    catch (err) { setTestState(""); setError(errorText(err)); }
  }
  function addModel() {
    const id = prompt(t.modelPrompt)?.trim();
    if (id) void run(() => api.addPoolModel(provider.id, id));
  }
  function remove() {
    if (confirm(t.confirmDelete(provider.name))) void run(async () => { await api.deleteProvider(provider.id); onDeleted(); });
  }
  return (
    <li className="provider">
      <div className="list-row provider-row">
        <button className="provider-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <CaretRight className={`disclose ${open ? "open" : ""}`} />
          <span className="list-main">
            <span className="list-title"><b>{provider.name}</b>{provider.error && <small className="warn-text">{provider.error}</small>}</span>
            <span className="list-meta">
              {t.models(enabled, provider.models.length)} · {t.key(provider.key.last4)}
              {provider.fetchedAt !== undefined && ` · ${t.fetched(day(provider.fetchedAt))}`}
            </span>
          </span>
        </button>
        <span className="list-trail">
          <button className="icon-btn" title={t.refresh} aria-label={t.refresh} disabled={busy} onClick={() => void run(() => api.refreshProvider(provider.id))}>
            <ArrowClockwise className={busy ? "spin" : ""} />
          </button>
        </span>
      </div>
      {open && (
        <div className="list-detail provider-detail">
          {provider.readonly ? <p className="setting-hint">{t.readonly} · <code>{provider.baseUrl}</code></p>
            : editing ? <ProviderForm provider={provider} onCancel={() => setEditing(false)} onDone={next => { setEditing(false); onChanged(next); }} />
            : (
              <div className="provider-meta">
                <code>{provider.baseUrl}</code>
                <span>
                  <button className="text-btn" disabled={busy || !provider.models.some(m => m.enabled)} onClick={() => void test()}>{testState === "testing" ? t.testing : t.test}</button>
                  <button className="text-btn" onClick={() => setEditing(true)}>{t.edit}</button>
                  <button className="text-btn danger" onClick={remove}>{t.delete}</button>
                </span>
              </div>
            )}
          {error && <p className="form-error" role="alert">{error}</p>}
          {testState === "ok" && <p className="test-ok">{t.testOk}</p>}
          {provider.models.length > 12 && <input type="search" className="model-filter" placeholder={t.filter} value={filter} onChange={e => setFilter(e.target.value)} />}
          {!provider.models.length && <p className="setting-hint">{t.noModels}</p>}
          <ul className="pool-models">
            {shown.map(model => (
              <li key={model.id}>
                <div className="pool-model">
                  <label className="pool-check">
                    <input type="checkbox" checked={model.enabled} disabled={busy}
                      onChange={e => void run(() => api.updatePoolModel(provider.id, model.id, { enabled: e.target.checked }))} />
                    <span className="list-main">
                      <code>{model.id}</code>
                      <span className="list-meta">{caps(model.capabilities)}</span>
                    </span>
                  </label>
                  <span className="pool-model-actions">
                    <button className="text-btn" onClick={() => setDetail(detail === model.id ? null : model.id)}>{detail === model.id ? t.cancel : t.details}</button>
                    {!provider.readonly && <button className="icon-btn" title={t.deleteModel} aria-label={t.deleteModel} onClick={() => void run(() => api.deletePoolModel(provider.id, model.id))}><Trash /></button>}
                  </span>
                </div>
                {detail === model.id && <ModelCaps provider={provider.id} model={model} onChanged={next => { setDetail(null); onChanged(next); }} />}
              </li>
            ))}
          </ul>
          {!provider.readonly && <button className="text-btn add-model" onClick={addModel}><Plus /> {t.addModel}</button>}
        </div>
      )}
    </li>
  );
}

export function Models({ settings, onPatch }: { settings: Settings; onPatch: (next: { compactAtTokens: number }) => Promise<void> }) {
  const t = useT().models;
  const [pool, setPool] = useState<ModelPool | null>(() => peek<ModelPool>("/api/model-pool") ?? null);
  const [adding, setAdding] = useState(false);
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
    api.saveChains(chains).then(saved => setPool(p => p && { ...p, chains: saved }), err => { setError(errorText(err)); void load(); });
  }
  // A provider change can drop disabled models from the chains, so the server's copy is reloaded.
  function changed(next: ModelProvider) {
    setPool(p => p && { ...p, providers: p.providers.some(x => x.id === next.id) ? p.providers.map(x => x.id === next.id ? next : x) : [...p.providers, next] });
    void load();
  }

  const empty = pool && !pool.chains.main.length && !pool.chains.task.length;
  return (
    <section className="settings-block models">
      <h3>{t.title}</h3>
      {error && <p className="form-error" role="alert">{error}</p>}
      {empty && <p className="models-empty">{t.pool.unconfigured}</p>}
      {pool && (
        <div className="chains">
          <Chain title={t.pool.main} hint={t.pool.mainHint} entries={pool.chains.main} pool={pool} fallback="medium" onChange={next => setChain("main", next)} />
          <Chain title={t.pool.task} hint={t.pool.taskHint} entries={pool.chains.task} pool={pool} fallback="high" onChange={next => setChain("task", next)} />
        </div>
      )}
      <div className="skills-head providers-head">
        <div>
          <h4>{t.pool.providers}</h4>
          <Lead className="setting-hint" text={t.pool.providersHint} />
        </div>
        {!adding && <button className="btn" onClick={() => setAdding(true)}><Plus /> {t.pool.addProvider}</button>}
      </div>
      {adding && <ProviderForm onCancel={() => setAdding(false)} onDone={next => { setAdding(false); changed(next); }} />}
      {pool && pool.providers.length > 0 && (
        <ul className="list providers">
          {pool.providers.map(p => <Provider key={p.id} provider={p} onChanged={changed} onDeleted={() => void load()} />)}
        </ul>
      )}
      <ul className="list">
        <SettingRow title={t.compactAt} hint={t.compactHint(tokens(settings.compactAtTokens))}>
          <input type="text" className="setting-input" inputMode="numeric" value={threshold} aria-label={t.compactAt}
            onChange={e => setThreshold(e.target.value.trim())} onBlur={commit} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        </SettingRow>
      </ul>
    </section>
  );
}
