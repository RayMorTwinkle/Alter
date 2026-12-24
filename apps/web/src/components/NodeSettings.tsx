import { FolderSimple, PuzzlePiece } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import { desktop } from "../desktop.ts";
import type { Node, SettingAction, SettingGroup, SettingItem } from "../types.ts";
import { LocalNodeSettings } from "./LocalNode.tsx";
import { NodeBrowser } from "./NodeBrowser.tsx";
import { NodePhone } from "./NodePhone.tsx";
import { Empty, ItemIcon, Section, SettingRow, Switch } from "./Ui.tsx";

// The Android app injects this into pages from its paired server; device-only actions (root fixes, system settings) run through it.
type AndroidBridge = { nodeId: string; run(item: string, action: string): Promise<string | null> };
export const androidBridge = () => (globalThis as { AlterNode?: AndroidBridge }).AlterNode;


const deviceOnly = (group: SettingGroup) => group.scope === "device";

// A node's detail, the same from any device: its connection, what it offers, and the settings that are safe to change remotely.
// Settings only the device itself can change (keep-alive, permissions, adding folders) live in Settings → This device.
export function NodeDetailBody({ node, agents, onRemoved }: { node: Node; agents?: ReactNode; onRemoved: () => void }) {
  const all = useT();
  const t = all.nodeSettings;
  const n = all.nodes;
  const [error, setError] = useState("");
  const android = node.id === androidBridge()?.nodeId;
  const groups = (node.settings?.groups ?? []).filter(group => !deviceOnly(group));
  // Connection (status, uptime, outages) leads, the agents and their models follow together, then the rest in the node's order.
  const pick = (id: string) => groups.filter(g => g.id === id);
  const rest = groups.filter(g => g.id !== "connection" && g.id !== "harness");
  async function remove() {
    if (!confirm(n.removeConfirm(node.name))) return;
    try { await api.deleteNode(node.id); onRemoved(); } catch (err) { setError((err as Error).message); }
  }
  return <>
    {node.settings && !node.online && node.settingsAt && <p className="group-hint">{t.snapshot(clock(node.settingsAt))}</p>}
    {pick("connection").map(group => <Group key={group.id} node={node} group={group} android={android} />)}
    {agents}
    {pick("harness").map(group => <Group key={group.id} node={node} group={group} android={android} />)}
    {!!node.plugins?.length && (
      <Section title={t.plugins}>
        <ul className="list">
          {node.plugins.map(plugin => (
            <li key={plugin.id} className="list-row">
              <ItemIcon icon={PuzzlePiece} state={plugin.state === "error" ? "alert" : plugin.enabled && plugin.state === "ok" ? "on" : "off"} />
              <span className="list-main">
                <span className="list-title"><b>{all.pluginNames[plugin.id] ?? plugin.name}</b></span>
                <span className="list-meta">{[plugin.enabled ? all.settings.states[plugin.state] ?? plugin.state : all.settings.states.off,
                  plugin.tools.length > 0 && all.shell.counts.tools(plugin.tools.length), plugin.detail].filter(Boolean).join(" · ")}</span>
              </span>
            </li>
          ))}
        </ul>
        {!android && <p className="group-hint">{t.pluginsHint(node.name)}</p>}
      </Section>
    )}
    {node.plugins?.some(p => p.id === "phone" && p.enabled) && <NodePhone node={node} />}
    {rest.map(group => <Group key={group.id} node={node} group={group} android={android} />)}
    {!node.settings && node.platform !== "android" && !node.cloud && (
      <Section title={t.folders} count={node.roots.length || undefined} hint={t.foldersReadonly}>
        {node.roots.length ? (
          <ul className="list">
            {node.roots.map(root => (
              <li key={root} className="list-row">
                <ItemIcon icon={FolderSimple} state="on" />
                <span className="list-main"><span className="list-title"><b className="mono">{root}</b></span></span>
              </li>
            ))}
          </ul>
        ) : <Empty title={n.noRoots} />}
      </Section>
    )}
    {node.platform === "android" && !node.settings && <Empty title={t.noSettings} />}
    {node.online && !node.cloud && node.platform !== "android" && <NodeBrowser node={node} />}
    <Section title={n.dangerZone}>
      <ul className="list">
        <SettingRow title={n.removeTitle} hint={n.removeHint}>
          <button className="btn quiet danger" onClick={() => void remove()}>{n.remove}</button>
        </SettingRow>
      </ul>
      {error && <p className="form-error">{error}</p>}
    </Section>
  </>;
}

// Settings → This device: only inside the Mac or Android app, only for the device it runs on.
export function LocalSettingsPanel({ nodes }: { nodes: Node[] | null }) {
  const t = useT().nodeSettings;
  const [localName, setLocalName] = useState<string | null>(null);
  const here = androidBridge()?.nodeId;
  useEffect(() => { desktop?.node.status().then(status => setLocalName(status.name), () => {}); }, []);
  const node = nodes?.find(n => here ? n.id === here : !!desktop && n.name === localName);
  const groups = (node?.settings?.groups ?? []).filter(deviceOnly);
  return <>
    <p className="group-hint">{t.localLead}</p>
    {desktop && <LocalNodeSettings />}
    {node && groups.map(group => <Group key={group.id} node={node} group={group} android={!!here} />)}
    {here && nodes && !node && <Empty title={t.noSettings} />}
  </>;
}

function Group({ node, group, android }: { node: Node; group: SettingGroup; android: boolean }) {
  return (
    <Section title={group.title} hint={group.hint}>
      <ul className="list">{group.items.map(item => <Item key={item.id} node={node} item={item} android={android} />)}</ul>
    </Section>
  );
}

function Item({ node, item, android }: { node: Node; item: SettingItem; android: boolean }) {
  const t = useT().nodeSettings;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [text, setText] = useState(item.control?.type === "text" ? item.control.value : "");
  const editing = useRef(false);
  useEffect(() => { if (item.control?.type === "text" && !editing.current) setText(item.control.value); }, [item.control]);
  const live = node.online;
  const alert = item.state === "warn" || item.state === "error";
  const deviceOnly = (item.actions ?? []).some(a => a.local) && !android;

  async function send(work: () => Promise<string | null | void>) {
    setBusy(true);
    setError("");
    try { const failed = await work(); if (failed) setError(failed); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  const change = (value: boolean | string) => send(async () => { await api.nodeSettings(node.id, { item: item.id, value }); });
  const run = (action: SettingAction) => {
    if (action.confirm && !confirm(action.confirm)) return;
    void send(async () => action.local ? androidBridge()!.run(item.id, action.id) : void await api.nodeSettings(node.id, { item: item.id, action: action.id }));
  };
  const actions = (item.actions ?? []).filter(a => !a.local || android);
  const hint = [item.detail, deviceOnly && t.onDevice(node.name)].filter(Boolean).join(" · ");

  return (
    <SettingRow
      title={<>{item.state && item.state !== "ok" && <i className={`state-dot ${item.state}`} aria-hidden />}{item.title}{item.titleSmall && <small>{item.titleSmall}</small>}</>}
      hint={(hint || error) && <>{hint && <span className={alert ? "alert" : undefined}>{hint}</span>}{error && <span className="form-error">{t.failed}：{error}</span>}</>}>
      {item.control?.type === "toggle" && (
        <Switch checked={item.control.value} disabled={!live || busy} label={item.title} onChange={value => void change(value)} />
      )}
      {item.control?.type === "text" && (
        <input className="setting-input" value={text} disabled={!live || busy} placeholder={item.control.placeholder} aria-label={item.title}
          onFocus={() => { editing.current = true; }}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          onBlur={() => {
            editing.current = false;
            const value = text.trim();
            if (item.control?.type === "text" && value && value !== item.control.value) void change(value);
          }} />
      )}
      {actions.map(action => (
        <button key={action.id} disabled={(!live && !action.local) || busy}
          className={action.style === "primary" ? "btn primary" : action.style === "danger" ? "btn quiet danger" : "btn"}
          onClick={() => run(action)}>{action.label}</button>
      ))}
    </SettingRow>
  );
}
