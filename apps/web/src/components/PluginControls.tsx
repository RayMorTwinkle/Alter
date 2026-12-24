import { Brain, CalendarBlank, CaretDown, ChatsCircle, Check, Copy, EnvelopeSimple, GithubLogo, Globe, PuzzlePiece, RssSimple, X as Cross } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { CapabilityTool, CatalogItem, PluginCheck, PluginField, PluginGuide, PluginView } from "../types.ts";
import { Empty, ItemIcon, Switch } from "./Ui.tsx";

type Draft = Record<string, string | boolean>;
export type PluginKind = "channels" | "capabilities" | "sources";
export const tabOf = { channels: "channels", sources: "sources", capabilities: "tools" } as const;

const pluginIcons: [string, typeof PuzzlePiece][] = [
  ["feishu", ChatsCircle], ["github", GithubLogo], ["calendar", CalendarBlank],
  ["mail", EnvelopeSimple], ["browser", Globe], ["source", RssSimple], ["memory", Brain],
];
export const pluginIcon = (id: string) => pluginIcons.find(([key]) => id.includes(key))?.[1] ?? PuzzlePiece;
export const needsYou = (state: string) => state === "error" || state === "needs-config";

export function pluginPlace(catalog: CatalogItem[], s: ReturnType<typeof useT>["shell"], id?: string) {
  const nodes = catalog.flatMap(item => item.placement.type === "node" ? [item.placement.nodeName] : []);
  // The browser always runs on a computer, even before any computer has it switched on.
  return nodes.length ? s.onComputer(nodes.join("、")) : id === "browser" ? s.onYourComputers : s.onBrain;
}

// What this plugin registers for the tab it is listed under, summed over every place it runs.
export function registered(items: CatalogItem[], s: ReturnType<typeof useT>["shell"], kind: PluginKind) {
  const key = kind === "capabilities" ? "mainTools" : kind;
  const n = items.reduce((sum, item) => sum + item.registers[key], 0);
  if (!n) return "";
  return kind === "capabilities" ? s.counts.tools(n) : kind === "sources" ? s.counts.sources(n) : s.counts.channels(n);
}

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

const digits = (value: string) => value.length === 6 ? value.slice(0, 3) + " " + value.slice(3) : value;

function CheckRow({ plugin, check, onChanged }: { plugin: PluginView; check: PluginCheck; onChanged: (view: PluginView) => void }) {
  const all = useT();
  const t = all.settings;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { code, action } = check;
  async function run(route: string) {
    if (action?.confirm && !confirm(action.confirm)) return;
    setBusy(true);
    setError("");
    try {
      await api.pluginAction(plugin.id, route);
      onChanged(await api.checkPlugin(plugin.id));
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return (
    <li className={check.ok ? "ok" : "bad"}>
      {check.ok ? <Check aria-label={t.ok} /> : <Cross aria-label={t.notOk} />}
      <span>{check.label}</span>
      {action && ("href" in action
        ? <a className={check.ok ? "text-btn" : "btn"} href={`/api/plugins/${encodeURIComponent(plugin.id)}${action.href}`}
            onClick={e => { if (action.confirm && !confirm(action.confirm)) e.preventDefault(); }}>{action.label}</a>
        : <button className={check.ok ? "text-btn" : "btn"} disabled={busy} onClick={() => void run(action.route)}>{action.label}</button>)}
      {check.detail && <small>{check.detail}</small>}
      {code && <p className="check-code"><b className="pairing-code-value" translate="no">{digits(code.value)}</b><small>{all.gw.codeExpires(clock(code.expiresAt))}</small></p>}
      {error && <small className="form-error">{error}</small>}
    </li>
  );
}

// What the plugin says about its own readiness. A check can carry a code to type elsewhere or a step to take here.
export function PluginChecks({ plugin, checks = plugin.status.checks ?? [], onChanged }: {
  plugin: PluginView; checks?: PluginCheck[]; onChanged: (view: PluginView) => void;
}) {
  return checks.length > 0 && <ul className="checks">
    {checks.map(check => <CheckRow key={check.id} plugin={plugin} check={check} onChanged={onChanged} />)}
  </ul>;
}

// A plugin's own settings: its setup guide and the fields it declares.
export function PluginSettings({ plugin, onChanged }: { plugin: PluginView; onChanged: (view: PluginView) => void }) {
  const t = useT().settings;
  const [draft, setDraft] = useState<Draft>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [guide, setGuide] = useState<PluginGuide | null>(null);
  useEffect(() => {
    if (plugin.guide) api.pluginGuide(plugin.id).then(setGuide, () => {});
  }, [plugin.id, plugin.guide]);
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
        {guide.fields.map(field => <Copyable key={field.label} label={field.label} value={field.value} />)}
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
  </>;
}

export function PluginRow({ plugin, kind, catalog, toolCount, onChanged, onOpen }: {
  plugin: PluginView; kind?: PluginKind; catalog: CatalogItem[]; toolCount: number; onChanged: (view: PluginView) => void; onOpen: () => void;
}) {
  const all = useT();
  const t = all.settings;
  const s = all.shell;
  const [busy, setBusy] = useState(false);
  const state = plugin.status.state;
  const todo = plugin.status.checks?.filter(check => !check.ok && (check.code || check.action)) ?? [];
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
      {kind === "channels" && plugin.enabled && <PluginChecks plugin={plugin} checks={todo} onChanged={onChanged} />}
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

export function ToolList({ tools, empty }: { tools: CapabilityTool[]; empty?: string }) {
  if (!tools.length) return empty ? <Empty title={empty} /> : null;
  return <ul className="list">{tools.map(tool => <ToolRow key={tool.name} tool={tool} />)}</ul>;
}
