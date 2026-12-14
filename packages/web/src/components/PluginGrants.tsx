import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useT } from "../i18n.tsx";
import { clock } from "../format.ts";
import type { PluginGrantLedger, PluginGrants as Grants } from "../types.ts";
import { Empty, Section, SettingRow, Switch } from "./Ui.tsx";

export function PluginGrants() {
  const t = useT().pluginGrants;
  const [plugins, setPlugins] = useState<Grants[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api.pluginGrants().then(setPlugins, () => {}); }, []);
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
