import { GithubLogo, Globe, Plugs, Plus, TerminalWindow } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useT } from "../i18n.tsx";
import { Sheet } from "./Sheets.tsx";
import { Empty, ItemIcon, Section, SettingRow, Switch } from "./Ui.tsx";
import type { AdapterConfig, AdapterCreate, AdapterEffect, AdapterKind, AdapterPatch, AdapterPreset, AdapterPresetAuth, AdapterPresetCreate, AdapterPresetVariant, AdapterView, NodeAdapterSummary, NodeAdapterToolSummary } from "../types.ts";

const effects: AdapterEffect[] = ["read", "write", "irreversible"];
export type AdapterDisplay = Pick<AdapterView, "id" | "name" | "kind" | "capabilityId" | "enabled" | "effects"> & {
  state: AdapterView["status"]["state"];
  detail?: string;
  tools: NodeAdapterToolSummary[];
};
export const hostAdapterDisplay = (adapter: AdapterView): AdapterDisplay => ({
  ...adapter, state: adapter.status.state, detail: adapter.status.detail,
});
export const nodeAdapterDisplay = (adapter: NodeAdapterSummary): AdapterDisplay => adapter;
const lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean);
// "KEY=value" for env and secrets, "Key: value" for HTTP headers.
function pairs(text: string, separator: string) {
  return Object.fromEntries(lines(text).flatMap(line => {
    const at = line.indexOf(separator);
    return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()]] : [];
  }));
}
const optional = <T extends object>(value: T) => Object.keys(value).length ? value : undefined;

// The body of an external tool's drawer: its tools with their effects, then reconnect and delete.
function AdapterDetail<T extends AdapterDisplay>({ adapter, onUpdate, onRefresh, onRemove }: {
  adapter: T;
  onUpdate: (patch: AdapterPatch) => Promise<void>;
  onRefresh: () => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const t = useT().adapters;
  const e = useT().ext.effects;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  function setEffect(tool: string, effect: AdapterEffect, fallback: AdapterEffect) {
    const next = { ...adapter.effects };
    if (effect === fallback) delete next[tool];
    else next[tool] = effect;
    void run(() => onUpdate({ effects: next }));
  }
  const state = adapter.enabled ? adapter.state : "off";
  return <>
    <Section title={t.status}>
      <ul className="list">
        <SettingRow title={t.states[state]} hint={<>{t.kinds[adapter.kind]} · <span className="mono">{adapter.capabilityId}</span></>}>
          <Switch checked={adapter.enabled} disabled={busy} label={t.enabled} onChange={on => void run(() => onUpdate({ enabled: on }))} />
        </SettingRow>
      </ul>
      {adapter.detail && state === "error" && <p className="form-error">{adapter.detail}</p>}
      <div className="form-actions start">
        <button className="btn" disabled={busy} onClick={() => void run(onRefresh)}>{t.refresh}</button>
        <button className="btn quiet danger" disabled={busy} onClick={() => {
          if (confirm(t.confirmDelete(adapter.name))) void run(onRemove);
        }}>{t.remove}</button>
      </div>
    </Section>
    <Section title={t.tools} count={adapter.tools.length || undefined} hint={t.effectHint}>
      {!adapter.tools.length ? <Empty title={t.noTools} /> : (
        <ul className="list">
          {adapter.tools.map(tool => (
            <li key={tool.name} className="list-row">
              <span className="list-main">
                <span className="list-title"><b className="mono">{tool.name}</b></span>
                {tool.description && <span className="list-meta clamp" title={tool.description}>{tool.description}</span>}
              </span>
              <span className="list-trail">
                <select className="compact" value={tool.effect} disabled={busy} aria-label={t.effect}
                  onChange={event => setEffect(tool.name, event.target.value as AdapterEffect, tool.defaultEffect)}>
                  {effects.map(effect => (
                    <option key={effect} value={effect}>{e[effect]}{effect === tool.defaultEffect ? t.defaultMark : ""}</option>
                  ))}
                </select>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
    {error && <p className="form-error">{error}</p>}
  </>;
}

function PresetForm({ preset, onCreate }: { preset: AdapterPreset; onCreate: (input: AdapterPresetCreate) => Promise<void> }) {
  const t = useT().adapters;
  const [auth, setAuth] = useState<AdapterPresetAuth>(preset.authMethods[0] ?? "gh");
  const [variant, setVariant] = useState<AdapterPresetVariant>(preset.variants[0] ?? "readonly");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function add() {
    setBusy(true);
    setError("");
    try { await onCreate({ auth, variant, ...(auth === "token" && { token: token.trim() }) }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return (
    <div className="form">
      <p className="group-hint">{t.presets[preset.id] ?? preset.description}</p>
      <div className="preset-options">
        {preset.authMethods.length > 1 && (
          <div className="seg" role="radiogroup" aria-label={t.auth}>
            {preset.authMethods.map(m => (
              <button key={m} role="radio" aria-checked={auth === m} className={auth === m ? "active" : ""} onClick={() => setAuth(m)}>{t.auths[m]}</button>
            ))}
          </div>
        )}
        {preset.variants.length > 1 && (
          <select value={variant} onChange={event => setVariant(event.target.value as AdapterPresetVariant)} aria-label={t.variant}>
            {preset.variants.map(v => <option key={v} value={v}>{t.variants[v]}</option>)}
          </select>
        )}
      </div>
      {auth === "token" && <input type="password" value={token} onChange={event => setToken(event.target.value)} placeholder={t.tokenPlaceholder} autoComplete="off" />}
      {auth === "gh" && <p className="group-hint">{t.ghHint}</p>}
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions">
        <button className="btn primary" disabled={busy || (auth === "token" && !token.trim())} onClick={() => void add()}>{busy ? t.connecting : t.create}</button>
      </div>
    </div>
  );
}

function AddAdapter({ onCreate }: { onCreate: (input: AdapterCreate) => Promise<void> }) {
  const t = useT().adapters;
  const [kind, setKind] = useState<AdapterKind>("mcp");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [form, setForm] = useState({ id: "", name: "", command: "", args: "", env: "", url: "", headers: "", help: "", spec: "", baseUrl: "", secrets: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }) });

  function config(): AdapterConfig {
    const env = optional(pairs(form.env, "=")), headers = optional(pairs(form.headers, ":")), args = lines(form.args);
    if (kind === "mcp") return transport === "stdio"
      ? { transport, command: form.command.trim(), ...(args.length && { args }), ...(env && { env }) }
      : { transport, url: form.url.trim(), ...(headers && { headers }) };
    if (kind === "cli") return { command: form.command.trim(), ...(args.length && { args }), ...(env && { env }), ...(form.help.trim() && { help: form.help.trim() }) };
    const spec = form.spec.trim();
    return { spec: spec.startsWith("{") ? JSON.parse(spec) : spec, ...(form.baseUrl.trim() && { baseUrl: form.baseUrl.trim() }), ...(headers && { headers }) };
  }
  async function submit() {
    setBusy(true);
    setError("");
    try {
      const secrets = optional(pairs(form.secrets, "="));
      const input = { kind, id: form.id.trim(), name: form.name.trim() || form.id.trim(), config: config(), ...(secrets && { secrets }) } as AdapterCreate;
      await onCreate(input);
      setForm({ ...form, id: "", name: "", command: "", args: "", env: "", url: "", headers: "", help: "", spec: "", baseUrl: "", secrets: "" });
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  return (
    <div className="form adapter-form">
        <label className="field">{t.kind}
          <select value={kind} onChange={event => setKind(event.target.value as AdapterKind)}>
            {(["mcp", "cli", "http"] as const).map(k => <option key={k} value={k}>{t.kinds[k]}</option>)}
          </select>
        </label>
        <label className="field">{t.id}<input {...field("id")} placeholder="lark" /></label>
        <label className="field">{t.name}<input {...field("name")} /></label>
        {kind === "mcp" && (
          <label className="field">{t.transport}
            <select value={transport} onChange={event => setTransport(event.target.value as "stdio" | "http")}>
              <option value="stdio">{t.stdio}</option>
              <option value="http">{t.remote}</option>
            </select>
          </label>
        )}
        {(kind === "cli" || (kind === "mcp" && transport === "stdio")) && <>
          <label className="field">{t.command}<input {...field("command")} placeholder={kind === "mcp" ? "npx" : "gh"} /></label>
          <label className="field">{t.args}<textarea rows={2} {...field("args")} placeholder={kind === "mcp" ? "-y\n@larksuiteoapi/lark-mcp" : ""} /></label>
          <label className="field">{t.env}<textarea rows={2} {...field("env")} placeholder="TOKEN={{secret:TOKEN}}" /></label>
        </>}
        {kind === "mcp" && transport === "http" && <>
          <label className="field">{t.url}<input {...field("url")} placeholder="https://…/mcp" /></label>
          <label className="field">{t.headers}<textarea rows={2} {...field("headers")} placeholder="Authorization: Bearer {{secret:TOKEN}}" /></label>
        </>}
        {kind === "cli" && <label className="field">{t.help}<textarea rows={3} {...field("help")} placeholder={t.helpPlaceholder} /></label>}
        {kind === "http" && <>
          <label className="field">{t.spec}<textarea rows={3} {...field("spec")} placeholder="https://…/openapi.json" /></label>
          <label className="field">{t.baseUrl}<input {...field("baseUrl")} /></label>
          <label className="field">{t.headers}<textarea rows={2} {...field("headers")} placeholder="Authorization: Bearer {{secret:TOKEN}}" /></label>
        </>}
        <label className="field">{t.secrets}<textarea rows={2} {...field("secrets")} placeholder="TOKEN=…" /><small>{t.secretsHelp}</small></label>
        {error && <p className="form-error">{error}</p>}
        <div className="form-actions">
          <button className="btn primary" disabled={busy || !form.id.trim()} onClick={() => void submit()}>{busy ? t.connecting : t.create}</button>
        </div>
    </div>
  );
}

type Opened = { type: "adapter"; id: string } | { type: "preset"; id: string } | { type: "custom" };

// External tools as rows; details, presets and the custom form open in a drawer.
export function AdapterList({ adapters, presets, place, offline, onUpdate, onRefresh, onRemove, onCreatePreset, onCreate }: {
  adapters: AdapterDisplay[]; presets: AdapterPreset[]; place?: string; offline?: boolean;
  onUpdate: (id: string, patch: AdapterPatch) => Promise<void>;
  onRefresh: (id: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onCreatePreset: (preset: string, input: AdapterPresetCreate) => Promise<void>;
  onCreate: (input: AdapterCreate) => Promise<void>;
}) {
  const t = useT().adapters;
  const [open, setOpen] = useState<Opened | null>(null);
  const [error, setError] = useState("");
  const adapter = open?.type === "adapter" ? adapters.find(a => a.id === open.id) : undefined;
  const preset = open?.type === "preset" ? presets.find(p => p.id === open.id) : undefined;
  const available = offline ? [] : presets.filter(p => !adapters.some(a => a.id === p.id));
  const close = () => setOpen(null);
  return <>
    <ul className="list">
      {adapters.map(a => {
        const state = a.enabled ? a.state : "off";
        return (
          <li key={a.id} className="list-row">
            <ItemIcon icon={a.kind === "mcp" ? Plugs : a.kind === "cli" ? TerminalWindow : Globe} state={state === "error" ? "alert" : state === "ok" ? "on" : "off"} />
            <button className="list-main" onClick={() => setOpen({ type: "adapter", id: a.id })}>
              <span className="list-title"><b>{a.name}</b><small>{[t.kinds[a.kind], place].filter(Boolean).join(" · ")}</small></span>
              <span className={`list-meta${state === "error" ? " alert" : ""}`}>{state === "ok" ? t.toolCount(a.tools.length) : state === "error" && a.detail ? a.detail : t.states[state]}</span>
            </button>
            <span className="list-trail">
              <Switch checked={a.enabled} disabled={offline} label={t.enabled}
                onChange={on => { setError(""); void onUpdate(a.id, { enabled: on }).catch(err => setError(String(err?.message ?? err))); }} />
            </span>
          </li>
        );
      })}
      {available.map(p => (
        <li key={p.id} className="list-row">
          <ItemIcon icon={p.id === "github" ? GithubLogo : Plugs} state="off" />
          <span className="list-main">
            <span className="list-title"><b>{p.name}</b><small>{t.notConnected}</small></span>
            <span className="list-meta">{t.presets[p.id] ?? p.description}</span>
          </span>
          <span className="list-trail"><button className="btn" onClick={() => setOpen({ type: "preset", id: p.id })}>{t.create}</button></span>
        </li>
      ))}
      {!offline && (
        <li>
          <button className="list-row add-row" onClick={() => setOpen({ type: "custom" })}>
            <span className="add-icon"><Plus /></span>
            <span className="list-main"><span className="list-title"><b>{t.add}</b></span><span className="list-meta">{t.addHint}</span></span>
          </button>
        </li>
      )}
    </ul>
    {error && <p className="form-error">{error}</p>}
    {adapter && (
      <Sheet title={adapter.name} onClose={close}>
        <AdapterDetail adapter={adapter} onUpdate={patch => onUpdate(adapter.id, patch)} onRefresh={() => onRefresh(adapter.id)}
          onRemove={async () => { await onRemove(adapter.id); close(); }} />
      </Sheet>
    )}
    {preset && (
      <Sheet title={`${t.create} ${preset.name}`} onClose={close}>
        <PresetForm preset={preset} onCreate={async input => { await onCreatePreset(preset.id, input); close(); }} />
      </Sheet>
    )}
    {open?.type === "custom" && (
      <Sheet title={t.add} onClose={close}>
        <p className="group-hint">{t.hint}</p>
        <AddAdapter onCreate={async input => { await onCreate(input); close(); }} />
      </Sheet>
    )}
  </>;
}

// External tools hosted by the Brain itself.
export function Adapters() {
  const [adapters, setAdapters] = useState<AdapterView[] | null>(null);
  const [presets, setPresets] = useState<AdapterPreset[]>([]);
  useEffect(() => {
    api.adapters().then(setAdapters, () => setAdapters([]));
    api.adapterPresets().then(setPresets, () => {});
  }, []);
  if (!adapters) return null;
  const put = (next: AdapterView) => setAdapters(list => (list ?? []).some(a => a.id === next.id)
    ? (list ?? []).map(a => a.id === next.id ? next : a) : [...(list ?? []), next]);
  return (
    <AdapterList adapters={adapters.map(hostAdapterDisplay)} presets={presets}
      onUpdate={async (id, patch) => put(await api.updateAdapter(id, patch))}
      onRefresh={async id => put(await api.refreshAdapter(id))}
      onRemove={async id => { await api.deleteAdapter(id); setAdapters(list => (list ?? []).filter(a => a.id !== id)); }}
      onCreatePreset={async (id, input) => put(await api.createAdapterFromPreset(id, input))}
      onCreate={async input => put(await api.createAdapter(input))} />
  );
}
