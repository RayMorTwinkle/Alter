import { CaretLeft, Plus } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { AdapterPreset, CreatedNode, HarnessId, NativeSession, Node, NodeAdapterSummary } from "../types.ts";
import { PairingCode } from "./Account.tsx";
import { AdapterCard, AddAdapter, nodeAdapterDisplay, PresetCard } from "./Adapters.tsx";
import { Sheet } from "./Sheets.tsx";
import { LocalPage } from "./LocalNode.tsx";
import { desktop } from "../desktop.ts";
import { Lead } from "./Ui.tsx";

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
function Sessions({ node, harness }: { node: Node; harness: HarnessId }) {
  const t = useT().nodes;
  const [items, setItems] = useState<NativeSession[] | null>(null);
  const [error, setError] = useState("");
  const load = () => { if (!items && !error) api.nodeSessions(node.id, harness).then(list => setItems(list.slice(0, 8)), err => setError((err as Error).message)); };
  return (
    <details className="node-sessions" onToggle={event => { if ((event.target as HTMLDetailsElement).open) load(); }}>
      <summary>{t.harnessNames[harness]} · {t.sessions}</summary>
      {error && <p className="form-error">{error}</p>}
      {!items && !error && <p className="settings-hint">{t.loadingSessions}</p>}
      {items?.length === 0 && <p className="settings-hint">{t.noSessions}</p>}
      {items && items.length > 0 && (
        <ul>
          {items.map(item => (
            <li key={item.sessionId} title={item.cwd}>
              <span>{item.title || t.untitled}</span>
              {item.updatedAt && <time>{clock(item.updatedAt)}</time>}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

const platformNames: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
const platformName = (platform?: string | null) => platform ? platformNames[platform] ?? platform : "";

// dsh model values are JSON pairs like ["amd","DeepSeek-V4-Flash"].
function modelName(value: string) {
  try { const parts = JSON.parse(value); if (Array.isArray(parts)) return parts.join("/"); } catch { /* plain name */ }
  return value;
}

function NodeAdapters({ node, presets, onMutated }: { node: Node; presets: AdapterPreset[]; onMutated: () => void }) {
  const all = useT();
  const t = all.nodes;
  const [adapters, setAdapters] = useState<NodeAdapterSummary[]>(node.adapters ?? []);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (node.adapters) setAdapters(node.adapters);
  }, [node.adapters]);

  useEffect(() => load(), [node.online]);
  function load() {
    if (!node.online || loaded) return;
    setError("");
    void api.nodeAdapters(node.id).then(res => {
      setAdapters(res.adapters);
      setLoaded(true);
    }, err => setError((err as Error).message));
  }
  const upsert = (next: NodeAdapterSummary) => {
    setAdapters(list => list.some(a => a.id === next.id) ? list.map(a => a.id === next.id ? next : a) : [...list, next]);
    onMutated();
  };
  const remove = (id: string) => {
    setAdapters(list => list.filter(a => a.id !== id));
    onMutated();
  };

  return (
    <>
      <h2>{t.adapters}</h2>
      <div className="node-adapters-body">
        <p className="local-hint">{t.adaptersHint}</p>
        {!node.online && <p className="settings-hint">{t.adaptersOffline}</p>}
        {error && <p className="form-error">{error}</p>}
        {adapters.map(adapter => (
          <AdapterCard key={adapter.id} adapter={nodeAdapterDisplay(adapter)}
            onUpdate={async patch => upsert(await api.updateNodeAdapter(node.id, adapter.id, patch))}
            onRefresh={async () => upsert(await api.refreshNodeAdapter(node.id, adapter.id))}
            onRemove={async () => { await api.deleteNodeAdapter(node.id, adapter.id); remove(adapter.id); }} />
        ))}
        {node.online && presets.filter(p => !adapters.some(a => a.id === p.id)).map(preset => (
          <PresetCard key={preset.id} preset={preset}
            onCreate={async input => upsert(await api.createNodeAdapterFromPreset(node.id, preset.id, input))} />
        ))}
        {node.online && <AddAdapter onCreate={async input => upsert(await api.createNodeAdapter(node.id, input))} />}
      </div>
    </>
  );
}

// Details of one computer: the parts reported by its node, editable from any device.
function NodeDetails({ node, presets, onRemoved, onRefresh, local }: {
  node: Node; presets: AdapterPreset[]; onRemoved: () => void; onRefresh: () => void; local?: boolean;
}) {
  const t = useT().nodes;
  const [error, setError] = useState("");
  const usable = node.harnesses.filter(h => h.available);
  async function remove() {
    if (!confirm(t.removeConfirm(node.name))) return;
    try { await api.deleteNode(node.id); onRemoved(); } catch (err) { setError((err as Error).message); }
  }
  return (
    <div className="detail-sections">
      {!local && <>
        <section className="local-section">
          <h2>{t.harnesses}</h2>
          <AgentChips node={node} full />
        </section>
        <section className="local-section">
          <h2>{t.roots}</h2>
          {node.roots.length ? <ul className="folder-list">{node.roots.map(root => <li key={root}><code>{root}</code></li>)}</ul>
            : <p className="local-hint">{t.noRoots}</p>}
        </section>
      </>}
      {node.online && usable.some(h => h.sessions) && (
        <section className="local-section">
          <h2>{t.sessions}</h2>
          {usable.filter(h => h.sessions).map(h => <Sessions key={h.id} node={node} harness={h.id} />)}
          <p className="local-hint">{t.sessionsHint}</p>
        </section>
      )}
      {(node.online || (node.adapters && node.adapters.length > 0)) && (
        <section className="local-section"><NodeAdapters node={node} presets={presets} onMutated={onRefresh} /></section>
      )}
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions"><button className="text-btn danger" onClick={() => void remove()}>{t.remove}</button></div>
    </div>
  );
}

function AgentChips({ node, full }: { node: Node; full?: boolean }) {
  const t = useT().nodes;
  const usable = node.harnesses.filter(h => h.available);
  if (!usable.length) return <p className="local-hint">{t.none}</p>;
  return (
    <div className="tags">
      {usable.map(h => (
        <span key={h.id} className="tag">
          {t.harnessNames[h.id] ?? h.id}{full && h.version ? ` ${h.version}` : ""}{full && h.model ? ` · ${modelName(h.model)}` : ""}
        </span>
      ))}
    </div>
  );
}

function ComputerCard({ node, local, brain, onOpen }: { node: Node; local: boolean; brain: boolean; onOpen: () => void }) {
  const all = useT();
  const t = all.nodes;
  const s = all.shell;
  return (
    <button className={`card computer-card${node.online ? " online" : ""}`} onClick={onOpen}>
      <header>
        <span className={`node-state${node.online ? " online" : ""}`}><i /></span>
        <b>{node.name}</b>
        {node.platform && <small>{platformName(node.platform)}</small>}
      </header>
      <div className="tags">
        {local && <span className="tag place">{s.thisMac}</span>}
        {brain && <span className="tag place">{s.localBrain}</span>}
      </div>
      <AgentChips node={node} />
      <footer>
        <span>{node.roots.length ? s.folders(node.roots.length) : s.noFolders}</span>
        <span>{node.online ? t.online : `${t.lastSeen} ${node.lastSeen ? clock(node.lastSeen) : t.never}`}</span>
      </footer>
    </button>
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
  // Behind the gateway computers join through the Mac app; a standalone Brain has no pairing codes, so it keeps the command.
  if (gateway) return <>
    <p className="settings-hint">{all.shell.addComputerHint}</p>
    <p className="download-links">
      <a className="btn primary" href="/gateway/desktop/download/dmg">{t.downloadDmg}</a>
      <a href="/gateway/desktop/download/pkg">{t.downloadPkg}</a>
      <small>{t.downloadNote}</small>
    </p>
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

export function ComputersPage({ liveNodes, onNodesChanged, gateway }: {
  liveNodes?: Node[] | null; onNodesChanged?: (nodes: Node[]) => void; gateway?: boolean;
}) {
  const all = useT();
  const s = all.shell;
  const [nodes, setNodes] = useState<Node[] | null>(liveNodes ?? null);
  const [presets, setPresets] = useState<AdapterPreset[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  // Inside the Mac app the node named like this app's helper is this computer.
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
    api.nodeAdapterPresets().then(setPresets, () => {});
    desktop?.node.status().then(status => setLocalName(status.name), () => {});
    desktop?.brain?.status().then(status => setLocalBrain(status.enabled), () => {});
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, []);
  const ordered = [...nodes ?? []].sort((a, b) => Number(b.name === localName) - Number(a.name === localName) || Number(b.online) - Number(a.online));
  const selected = ordered.find(node => node.id === open);

  if (selected) {
    const local = !!desktop && selected.name === localName;
    const details = <NodeDetails node={selected} presets={presets} local={local} onRefresh={load} onRemoved={() => { setOpen(null); load(); }} />;
    return local ? <LocalPage onBack={() => setOpen(null)}>{details}</LocalPage> : (
      <section className="page">
        <header className="page-head detail-head">
          <button className="text-btn back" onClick={() => setOpen(null)}><CaretLeft />{s.back}</button>
          <h1><span className={`node-state${selected.online ? " online" : ""}`}><i /></span>{selected.name}</h1>
          <p className="page-lead">{platformName(selected.platform)}{selected.platform && " · "}{selected.online ? all.nodes.online
            : `${all.nodes.lastSeen} ${selected.lastSeen ? clock(selected.lastSeen) : all.nodes.never}`}</p>
        </header>
        <div className="page-body">{details}</div>
      </section>
    );
  }

  return (
    <section className="page wide">
      <header className="page-head"><h1>{s.computers}</h1><Lead text={s.computersLead} /></header>
      <div className="page-body">
        {error && <p className="form-error">{error}</p>}
        <div className="card-grid">
          {ordered.map(node => (
            <ComputerCard key={node.id} node={node} local={!!desktop && node.name === localName}
              brain={localBrain && node.name === localName} onOpen={() => setOpen(node.id)} />
          ))}
          <button className="card add-card" onClick={() => setAdding(true)}><Plus />{s.addComputer}</button>
        </div>
      </div>
      {adding && <Sheet title={s.addComputer} onClose={() => setAdding(false)}><AddComputer gateway={gateway} onCreated={load} /></Sheet>}
    </section>
  );
}
