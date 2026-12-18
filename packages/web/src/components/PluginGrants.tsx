import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useT } from "../i18n.tsx";
import { clock } from "../format.ts";
import type { PluginAIPolicy, PluginAIUsage, PluginGrantLedger, PluginGrants as Grants } from "../types.ts";
import { Empty, Section, SettingRow, Switch } from "./Ui.tsx";

// Node tools are registered as node-<plugin>-<node hash>_<tool>; the hash means nothing to people.
const toolLabel = (tool: string) => tool.replace(/^node-[a-z0-9-]+?-[0-9a-f]{8,}_/, "");

function toolGroups(tools: string[]) {
  const groups = new Map<string, string[]>();
  for (const tool of tools) {
    const group = toolLabel(tool).split("_")[0]!;
    groups.set(group, [...groups.get(group) ?? [], tool]);
  }
  return [...groups];
}

export function PluginGrants() {
  const t = useT().pluginGrants;
  const [plugins, setPlugins] = useState<Grants[] | null>(null);
  const [usage, setUsage] = useState<PluginAIUsage | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { api.pluginGrants().then(setPlugins, () => {}); api.pluginAIUsage().then(setUsage, () => {}); }, []);
  if (!plugins) return null;
  const declared = plugins.filter(p => p.hostCapabilities.length);

  async function set(pluginId: string, capability: Grants["hostCapabilities"][number]["capability"], granted: boolean) {
    setError("");
    try {
      await api.setPluginGrant({ pluginId, capability, granted });
      setPlugins(list => list && list.map(p => p.pluginId !== pluginId ? p : {
        ...p, hostCapabilities: p.hostCapabilities.map(c => c.capability === capability ? { ...c, granted } : c) }));
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }

  async function setPolicy(policy: PluginAIPolicy) {
    setError("");
    try {
      const saved = await api.setPluginAIPolicy(policy);
      setUsage(u => u && { ...u, plugins: u.plugins.map(p => p.pluginId === saved.pluginId ? { ...p, ...saved } : p) });
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }

  return <>
    <Section title={t.title} hint={t.hint}>
      {!declared.length ? <Empty title={t.empty} /> : declared.map(p => (
        <div key={p.pluginId} className="grant-group">
          <h4 className="grant-plugin">{p.name}{!p.enabled && <small>{t.disabled}</small>}</h4>
          <ul className="list">
            {p.hostCapabilities.map(c => (
              <SettingRow key={c.capability} title={t.names[c.capability] ?? c.capability} hint={c.purpose}>
                <Switch checked={c.granted} label={t.names[c.capability] ?? c.capability} onChange={on => void set(p.pluginId, c.capability, on)} />
              </SettingRow>
            ))}
            {p.hostCapabilities.some(c => ["model", "agent", "sync", "speech.asr", "speech.tts"].includes(c.capability)) && (() => {
              const u = usage?.plugins.find(x => x.pluginId === p.pluginId);
              if (!u || !usage) return null;
              return <>
                <SettingRow title={t.quota} hint={t.used(u.used, u.inputTokens + u.outputTokens)}>
                  <input className="input grant-limit" type="number" min={0} defaultValue={u.dailyLimit} aria-label={t.quota}
                    onBlur={e => { const n = Math.max(0, Math.floor(Number(e.target.value))); if (n !== u.dailyLimit) void setPolicy({ pluginId: u.pluginId, dailyLimit: n, extraTools: u.extraTools }); }} />
                </SettingRow>
                {p.hostCapabilities.some(c => c.capability === "agent" && c.granted) && usage.availableTools.length > 0 && <>
                  <SettingRow title={t.extraTools} hint={t.extraToolsHint + t.extraToolsCount(u.extraTools.length)}>
                    <button className="text-btn" aria-expanded={open === p.pluginId}
                      onClick={() => setOpen(o => o === p.pluginId ? null : p.pluginId)}>{open === p.pluginId ? t.collapse : t.choose}</button>
                  </SettingRow>
                  {open === p.pluginId && <li className="list-row grant-tools-panel">
                    {toolGroups(usage.availableTools).map(([group, tools]) => (
                      <div key={group} className="grant-tool-group">
                        <span className="grant-tool-label">{group}</span>
                        <span className="grant-tools">
                          {tools.map(tool => {
                            const on = u.extraTools.includes(tool);
                            return <button key={tool} className={`chip${on ? " on" : ""}`} aria-pressed={on} title={tool}
                              onClick={() => void setPolicy({ pluginId: u.pluginId, dailyLimit: u.dailyLimit, extraTools: on ? u.extraTools.filter(x => x !== tool) : [...u.extraTools, tool] })}>{toolLabel(tool).slice(group.length + 1) || toolLabel(tool)}</button>;
                          })}
                        </span>
                      </div>
                    ))}
                  </li>}
                </>}
              </>;
            })()}
          </ul>
        </div>
      ))}
      {error && <p className="form-error">{error}</p>}
    </Section>
    <Ledger names={Object.fromEntries(plugins.map(p => [p.pluginId, p.name]))} />
  </>;
}

function Ledger({ names }: { names: Record<string, string> }) {
  const t = useT().pluginGrants;
  const [items, setItems] = useState<PluginGrantLedger["items"]>([]);
  const [next, setNext] = useState<number | null | undefined>(undefined);
  async function load(before?: number) {
    const page = await api.pluginGrantLedger(before, 20);
    setItems(list => before === undefined ? page.items : [...list, ...page.items]);
    setNext(page.nextBefore);
  }
  useEffect(() => { load().catch(() => {}); }, []);
  if (next === undefined) return null;
  return (
    <Section title={t.ledger} hint={t.ledgerHint}>
      {!items.length ? <Empty title={t.ledgerEmpty} /> : (
        <ul className="list">
          {items.map(e => (
            <li key={e.id} className="list-row">
              <span className="list-main">
                <span className="list-title"><b>{names[e.pluginId] ?? e.pluginId}</b><small>{t.names[e.capability] ?? e.capability}</small></span>
                <span className="list-meta">{clock(e.at)}{e.reason && ` · ${t.reasons[e.reason] ?? e.reason}`}</span>
              </span>
              <span className={`grant-result ${e.result}`}>{t.results[e.result]}</span>
            </li>
          ))}
        </ul>
      )}
      {next !== null && <button className="text-btn" onClick={() => void load(next)}>{t.more}</button>}
    </Section>
  );
}
