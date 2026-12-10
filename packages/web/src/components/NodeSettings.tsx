import { Cloud, Desktop, DeviceTabletCamera, FolderSimple, Laptop } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import { desktop } from "../desktop.ts";
import type { AdapterPreset, Node, SettingAction, SettingGroup, SettingItem } from "../types.ts";
import { LocalNodeSettings } from "./LocalNode.tsx";
import { NodeAdapters, platformName } from "./Nodes.tsx";
import { NodeBrowser } from "./NodeBrowser.tsx";
import { Empty, ItemIcon, Section, SettingRow, Switch } from "./Ui.tsx";

// The Android app injects this into pages from its paired server; device-only actions (root fixes, system settings) run through it.
type AndroidBridge = { nodeId: string; run(item: string, action: string): Promise<string | null> };
const androidBridge = () => (globalThis as { AlterNode?: AndroidBridge }).AlterNode;

const nodeIcon = (node: Node) => node.cloud ? Cloud : node.platform === "android" ? DeviceTabletCamera : node.platform === "win32" ? Desktop : Laptop;

// Settings → Nodes: one card per node holding everything you can change on it. Android nodes describe their own settings;
// this Mac's folders and background behaviour come from the desktop bridge; adapters and browser work for any online node.
export function NodeSettingsPanel({ nodes, focus, onRefresh }: { nodes: Node[] | null; focus?: string; onRefresh: () => void }) {
  const t = useT().nodeSettings;
  const [presets, setPresets] = useState<AdapterPreset[]>([]);
  const [localName, setLocalName] = useState<string | null>(null);
  const here = androidBridge()?.nodeId;
  useEffect(() => {
    api.nodeAdapterPresets().then(setPresets, () => {});
    desktop?.node.status().then(status => setLocalName(status.name), () => {});
  }, []);
  useEffect(() => {
    if (focus) document.getElementById(`node-settings-${focus}`)?.scrollIntoView({ block: "start" });
  }, [focus, nodes === null]);

  if (!nodes) return null;
  if (!nodes.length) return <Empty title={t.none} />;
  const isHere = (node: Node) => node.id === here || (!!desktop && node.name === localName);
  const ordered = [...nodes].sort((a, b) => Number(isHere(b)) - Number(isHere(a)) || Number(b.online) - Number(a.online));
  return <>
    <p className="group-hint">{t.lead}</p>
    {ordered.map(node => (
      <NodeCard key={node.id} node={node} here={isHere(node)} mac={!!desktop && node.name === localName}
        android={node.id === here} presets={presets} onRefresh={onRefresh} />
    ))}
  </>;
}

function NodeCard({ node, here, mac, android, presets, onRefresh }: {
  node: Node; here: boolean; mac: boolean; android: boolean; presets: AdapterPreset[]; onRefresh: () => void;
}) {
  const all = useT();
  const t = all.nodeSettings;
  const n = all.nodes;
  const [error, setError] = useState("");
  const Icon = nodeIcon(node);
  const meta = [platformName(node.platform), here && t.thisDevice, node.online ? t.online : t.offline].filter(Boolean).join(" · ");
  async function remove() {
    if (!confirm(n.removeConfirm(node.name))) return;
    try { await api.deleteNode(node.id); onRefresh(); } catch (err) { setError((err as Error).message); }
  }
  return (
    <div className="node-settings" id={`node-settings-${node.id}`}>
      <div className="node-settings-head">
        <ItemIcon icon={Icon} state={node.online ? "on" : "off"} />
        <span className="list-main">
          <span className="list-title"><b>{node.name}</b></span>
          <span className="list-meta">{meta}</span>
        </span>
      </div>
      {node.settings && !node.online && node.settingsAt && <p className="group-hint">{t.snapshot(clock(node.settingsAt))}</p>}
      {/* In the Mac app, this Mac's folders use the native picker below instead of typed paths. */}
      {node.settings?.groups.filter(group => !(mac && group.id.startsWith("workspace")))
        .map(group => <Group key={group.id} node={node} group={group} android={android} />)}
      {mac && <LocalNodeSettings />}
      {!mac && !node.settings && node.platform !== "android" && !node.cloud && (
        <Section title={t.folders} count={node.roots.length || undefined} hint={t.macElsewhere}>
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
      {node.platform !== "android" && (node.online || (node.adapters && node.adapters.length > 0)) && <NodeAdapters node={node} presets={presets} onMutated={onRefresh} />}
      <Section title={n.dangerZone}>
        <ul className="list">
          <SettingRow title={n.removeTitle} hint={n.removeHint}>
            <button className="btn quiet danger" onClick={() => void remove()}>{n.remove}</button>
          </SettingRow>
        </ul>
        {error && <p className="form-error">{error}</p>}
      </Section>
    </div>
  );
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
