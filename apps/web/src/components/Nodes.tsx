import { CaretLeft, CaretRight, Cloud, Desktop, DeviceTabletCamera, GearSix, Laptop, Plus, TerminalWindow, Warning } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { CreatedNode, HarnessId, NativeSession, Node } from "../types.ts";
import { PairingCode } from "./Account.tsx";
import { Sheet } from "./Sheets.tsx";
import { NodeDetailBody } from "./NodeSettings.tsx";
import { desktop } from "../desktop.ts";
import { Empty, ItemIcon, Lead, Section, SettingRow } from "./Ui.tsx";

function Command({ text }: { text: string }) {
  const t = useT().nodes;
  const [copied, setCopied] = useState(false);
  return (
    <div className="node-command">
      <code>{text}</code>
      <button className="text-btn" onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => {})}>
        {copied ? t.copied : t.copy}
      </button>
    </div>
  );
}

// The token is shown once; the commands embed it, so they also vanish when the panel closes.
function Pairing({ created, onDone }: { created: CreatedNode; onDone: () => void }) {
  const t = useT().nodes;
  const [platform, setPlatform] = useState<"windows" | "unix">(navigator.userAgent.includes("Windows") ? "windows" : "unix");
  return (
    <div className="adapter">
      <p className="form-error">{t.onceWarning}</p>
      <div className="seg" role="radiogroup">
        {(["windows", "unix"] as const).map(p => (
          <button key={p} role="radio" aria-checked={platform === p} className={platform === p ? "active" : ""} onClick={() => setPlatform(p)}>
            {t.platforms[p]}
          </button>
        ))}
      </div>
      <p className="settings-hint">{t.installHint[platform]}</p>
      <Command text={platform === "windows" ? created.installCommandPowerShell : created.installCommandUnix} />
      <p className="settings-hint">{t.installAfter}</p>
      <div className="form-actions"><button className="btn" onClick={onDone}>{t.done}</button></div>
    </div>
  );
}

// Loaded on open: listing spawns the agent on the user's computer, so it should not run on every refresh.
const platformNames: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux", android: "Android" };
// What a signed-in app is called on each platform; the Mac name comes from strings.
export const appName = (node: Node, mac: string) => node.platform === "android" ? "Android App" : node.platform === "win32" ? "Windows App" : mac;
export const platformName = (platform?: string | null) => platform ? platformNames[platform] ?? platform : "";

// dsh model values are JSON pairs like ["amd","DeepSeek-V4-Flash"].
function modelName(value: string) {
  try { const parts = JSON.parse(value); if (Array.isArray(parts)) return parts.join("/"); } catch { /* plain name */ }
  return value;
}

// Each coding agent on one line: ready ones with version and model, the rest with what they still need.
function HarnessList({ node }: { node: Node }) {
  const t = useT().nodes;
  const shown = node.harnesses.filter(h => h.available || h.state === "needs_setup");
  if (!shown.length) return <Empty title={t.none} />;
  return (
    <ul className="list">
      {shown.map(h => (
        <li key={h.id} className="list-row">
          <ItemIcon icon={TerminalWindow} state={h.available ? "on" : "off"} />
          <span className="list-main">
            <span className="list-title"><b>{t.harnessNames[h.id] ?? h.id}</b>{h.version && <small>{h.version}</small>}</span>
            {(!h.available || h.model) && <span className="list-meta">{h.available ? `${t.model} ${modelName(h.model!)}` : h.reason ?? t.needsSetup}</span>}
          </span>
          <span className="list-trail"><span className={`tag${h.available ? "" : " muted"}`}>{h.available ? t.ready : t.needsSetup}</span></span>
        </li>
      ))}
    </ul>
  );
}

// Details of one computer: the parts reported by its node, editable from any device.
// Node details answer "is it working right now"; everything you can change lives in Settings → Nodes.
function NodeDetails({ node, onOpenTasks }: { node: Node; onOpenTasks?: () => void }) {
  const t = useT().nodes;
  return <>
    {node.harnesses.length > 0 && <Section title={t.harnesses} hint={t.harnessesHint}><HarnessList node={node} /></Section>}
    {onOpenTasks && node.online && node.harnesses.some(h => h.available && h.sessions) && (
      <Section title={t.sessions}>
        <ul className="list">
          <SettingRow title={t.sessionsTitle} hint={t.sessionsHint}>
            <button className="btn" onClick={onOpenTasks}>{t.sessionsOpen}</button>
          </SettingRow>
        </ul>
      </Section>
    )}
  </>;
}

function AgentChips({ node, full }: { node: Node; full?: boolean }) {
  const t = useT().nodes;
  const usable = node.harnesses.filter(h => h.available);
  // Installed but not logged in or without a model: Alter will not pick these, so say why.
  const setup = full ? node.harnesses.filter(h => h.state === "needs_setup") : [];
  if (!usable.length && !setup.length) return <p className="local-hint">{t.none}</p>;
  return (
    <div className="tags">
      {usable.map(h => (
        <span key={h.id} className="tag">
          {t.harnessNames[h.id] ?? h.id}{full && h.version ? ` ${h.version}` : ""}{full && h.model ? ` · ${modelName(h.model)}` : ""}
        </span>
      ))}
      {setup.map(h => (
        <span key={h.id} className="tag muted" title={h.reason}>
          {t.harnessNames[h.id] ?? h.id} · {h.reason ?? t.needsSetup}
        </span>
      ))}
    </div>
  );
}

// One line per computer: which agents it offers and what it is doing; versions and folders wait in its details.
function ComputerRow({ node, local, brain, running, onOpen }: { node: Node; local: boolean; brain: boolean; running: number; onOpen: () => void }) {
  const all = useT();
  const t = all.nodes;
  const s = all.shell;
  const agents = node.harnesses.filter(h => h.available).map(h => t.harnessNames[h.id] ?? h.id);
  // Phones and tablets run plugins, not coding agents or folders; show what they actually carry.
  const plugins = (node.plugins ?? []).map(p => all.pluginNames[p.id] ?? p.name);
  const meta = [
    ...(node.platform === "android" ? [plugins.join("、") || t.noPlugins] : [
      agents.length > 3 ? s.someAgents(agents.slice(0, 3).join("、"), agents.length) : agents.join("、") || t.none,
      node.roots.length ? s.folders(node.roots.length) : s.noFolders]),
    !node.online ? `${t.lastSeen} ${node.lastSeen ? clock(node.lastSeen) : t.never}` : running ? s.runningTasks(running) : s.idleComputer,
    ...(node.desktopPlugins?.upgradeRequired ? [t.updateApp] : []),
  ];
  return (
    <li className="list-row">
      <ItemIcon icon={node.cloud ? Cloud : node.platform === "android" ? DeviceTabletCamera : node.platform === "win32" ? Desktop : Laptop} state={!node.online ? "off" : running ? "live" : "on"} />
      <button className="list-main" onClick={onOpen}>
        <span className="list-title">
          <b>{node.name}</b>
          {local && <small>{s.thisComputer}</small>}{brain && <small>{s.localBrain}</small>}
          {node.platform && <small>{platformName(node.platform)}</small>}
        </span>
        <span className="list-meta">{meta.join(" · ")}</span>
      </button>
      <span className="list-trail"><CaretRight className="list-caret" /></span>
    </li>
  );
}

function AddComputer({ gateway, onCreated }: { gateway?: boolean; onCreated: () => void }) {
  const all = useT();
  const t = all.nodes;
  const [name, setName] = useState("");
  const [created, setCreated] = useState<CreatedNode | null>(null);
  const [error, setError] = useState("");
  async function create() {
    setError("");
    try { setCreated(await api.createNode(name.trim())); setName(""); onCreated(); }
    catch (err) { setError((err as Error).message); }
  }
  const windows = desktop?.platform === "win32" || (!desktop && typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent));
  // The gateway pairs desktop apps by account or code. Standalone Brain pairs with a node token.
  if (gateway) return <>
    <p className="settings-hint">{all.shell.addComputerHint}</p>
    <p className="download-links">
      <a className={windows ? "btn" : "btn primary"} href="/gateway/desktop/download/dmg">{t.downloadDmg}</a>
      <a href="/gateway/desktop/download/pkg">{t.downloadPkg}</a>
      <a className={windows ? "btn primary" : "btn"} href="/gateway/desktop/download/exe">{t.downloadExe}</a>
      <small>{t.downloadNote}</small>
    </p>
    {!windows && <details className="first-open">
      <summary>{t.firstOpen}</summary>
      <p>{t.firstOpenSteps}</p>
      <p>{t.firstOpenFallback}</p>
      <Command text="xattr -dr com.apple.quarantine /Applications/Alter.app" />
    </details>}
    <PairingCode />
  </>;
  return <>
    {error && <p className="form-error">{error}</p>}
    {created ? <Pairing created={created} onDone={() => setCreated(null)} /> : (
      <div className="preset-options">
        <input value={name} placeholder={t.namePlaceholder} aria-label={t.name} onChange={event => setName(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter" && name.trim()) void create(); }} />
        <button className="btn primary" disabled={!name.trim()} onClick={() => void create()}>{t.create}</button>
      </div>
    )}
  </>;
}

export function ComputersPage({ liveNodes, onNodesChanged, onOpenTasks, onOpenLocalSettings, gateway, running = {}, openNode }: {
  liveNodes?: Node[] | null; onNodesChanged?: (nodes: Node[]) => void; onOpenTasks?: () => void; onOpenLocalSettings?: () => void;
  gateway?: boolean; running?: Record<string, number>; openNode?: string;
}) {
  const all = useT();
  const s = all.shell;
  const [nodes, setNodes] = useState<Node[] | null>(liveNodes ?? null);
  const [open, setOpen] = useState<string | null>(openNode ?? null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  // Inside the desktop app the node named like this app's helper is this computer.
  const [localName, setLocalName] = useState<string | null>(null);
  const [localBrain, setLocalBrain] = useState(false);
  useEffect(() => {
    if (liveNodes) setNodes(liveNodes);
  }, [liveNodes]);
  const load = () => void api.nodes().then(list => {
    setNodes(list);
    onNodesChanged?.(list);
  }, err => setError((err as Error).message));
  useEffect(() => {
    load();
    desktop?.node.status().then(status => setLocalName(status.name), () => {});
    desktop?.brain?.status().then(status => setLocalBrain(status.enabled), () => {});
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, []);
  const ordered = [...nodes ?? []].sort((a, b) => Number(b.name === localName) - Number(a.name === localName) || Number(b.online) - Number(a.online));
  const selected = ordered.find(node => node.id === open);

  if (selected) {
    const local = !!desktop && selected.name === localName;
    return (
      <section className="page wide">
        <button className="text-btn back" onClick={() => setOpen(null)}><CaretLeft />{s.back}</button>
        <header className="page-head detail-head">
          <h1>{selected.name}<span className={`status-pill${selected.online ? " on" : ""}`}>{selected.online ? all.nodes.online : all.nodes.offline}</span>
            {local && onOpenLocalSettings && <button className="btn quiet head-action" onClick={onOpenLocalSettings}><GearSix />{all.nodeSettings.localOpen}</button>}</h1>
          <p className="page-lead">{[platformName(selected.platform), local && all.nodeSettings.thisDevice, selected.cloud && all.nodes.cloud,
            !selected.online && `${all.nodes.lastSeen} ${selected.lastSeen ? clock(selected.lastSeen) : all.nodes.never}`].filter(Boolean).join(" · ")}</p>
        </header>
        <div className="page-body">
          {selected.desktopPlugins?.upgradeRequired && <p className="ext-warning"><Warning weight="fill" /><span>{all.nodes.updateAppHint}</span></p>}
          <NodeDetailBody node={selected} agents={<NodeDetails node={selected} onOpenTasks={onOpenTasks} />} onRemoved={() => { setOpen(null); load(); }} />
        </div>
      </section>
    );
  }

  return (
    <section className="page wide">
      <header className="page-head">
        <h1>{s.computers}<button className="btn quiet head-action" onClick={() => setAdding(true)}><Plus />{s.addComputer}</button></h1>
        <Lead text={s.computersLead} />
      </header>
      <div className="page-body">
        {error && <p className="form-error">{error}</p>}
        <ul className="list">
          {ordered.map(node => (
            <ComputerRow key={node.id} node={node} local={!!desktop && node.name === localName} running={running[node.id] ?? 0}
              brain={localBrain && node.name === localName} onOpen={() => setOpen(node.id)} />
          ))}
          {!ordered.length && nodes && <li className="list-empty empty">{all.nodes.empty}</li>}
        </ul>
      </div>
      {adding && <Sheet title={s.addComputer} onClose={() => setAdding(false)}><AddComputer gateway={gateway} onCreated={load} /></Sheet>}
    </section>
  );
}
