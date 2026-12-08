import { ArrowsInSimple, ArrowsOutSimple, Brain, ChatsCircle, Cpu, Desktop, Lightning, Minus, Plus, PuzzlePiece, Rss, Sparkle, Wrench, X,
  type Icon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { api, peek } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { CapabilityTools, CatalogItem, ExtPluginView, Node, PluginView, SkillSummary } from "../types.ts";

// 萬物互聯: everything the Brain is wired to, as one radial map. Nodes here are drawing nodes, not computers.

export type MeshJump = { tab?: "plugins" | "channels" | "sources" | "tools" | "skills"; plugin?: string; node?: string };
type State = "on" | "off" | "alert";
type Fact = [string, ReactNode];
type MNode = {
  id: string; label: string; sub?: string; level: number; icon?: Icon; state: State; count?: number;
  children: MNode[]; kind: string; facts: Fact[]; text?: string; jump?: MeshJump; jumpLabel?: string;
};
type Placed = { node: MNode; x: number; y: number; angle: number; r: number; parent?: Placed; open: boolean };

const RADII = [0, 170, 300, 420, 520];
const SIZE = [44, 27, 17, 5, 4];

function polar(angle: number, r: number) { return { x: Math.cos(angle) * r, y: Math.sin(angle) * r }; }

// Radial tree: every node owns a wedge proportional to how many visible leaves hang below it.
function layout(root: MNode, opened: Set<string>) {
  const out: Placed[] = [];
  const isOpen = (n: MNode) => n.level === 0 || (n.children.length > 0 && opened.has(n.id));
  const weight = (n: MNode): number => {
    if (!isOpen(n)) return n.level === 1 ? 1.5 : 1;
    return Math.max(n.level === 1 ? 1.5 : 1, n.children.reduce((sum, c) => sum + weight(c), 0));
  };
  const place = (n: MNode, a0: number, a1: number, parent?: Placed) => {
    const angle = n.level === 0 ? 0 : (a0 + a1) / 2;
    const r = RADII[Math.min(n.level, RADII.length - 1)]!;
    const p: Placed = { node: n, ...polar(angle, r), angle, r, parent, open: isOpen(n) };
    out.push(p);
    if (!p.open) return;
    const total = n.children.reduce((sum, c) => sum + weight(c), 0) || 1;
    // A narrow wedge would pile children on one spot; let them spread a little past it.
    const span = n.level === 0 ? a1 - a0 : Math.max(a1 - a0, Math.min(Math.PI * 0.9, n.children.length * (n.level >= 2 ? 0.075 : 0.2)));
    let at = n.level === 0 ? a0 : angle - span / 2;
    for (const c of n.children) {
      const w = (weight(c) / total) * span;
      place(c, at, at + w, p);
      at += w;
    }
  };
  place(root, -Math.PI / 2, Math.PI * 1.5);
  return out;
}

function edgePath(from: Placed, to: Placed) {
  const mid = from.r + (to.r - from.r) * 0.55;
  const c1 = polar(from.r === 0 ? to.angle : from.angle, mid);
  const c2 = polar(to.angle, mid);
  return `M${from.x},${from.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${to.x},${to.y}`;
}

const stateOf = (ok: boolean, alert = false): State => alert ? "alert" : ok ? "on" : "off";
const catalogState = (item: CatalogItem): State => item.state === "error" ? "alert" : item.enabled && item.state !== "off" ? "on" : "off";

function useMeshData(liveNodes: Node[] | null | undefined) {
  const [catalog, setCatalog] = useState<CatalogItem[]>(() => peek<CatalogItem[]>("/api/catalog") ?? []);
  const [plugins, setPlugins] = useState<PluginView[]>(() => peek<PluginView[]>("/api/plugins") ?? []);
  const [tools, setTools] = useState<CapabilityTools[]>(() => peek<CapabilityTools[]>("/api/capabilities/tools") ?? []);
  const [skills, setSkills] = useState<SkillSummary[]>(() => peek<{ skills: SkillSummary[] }>("/api/skills")?.skills ?? []);
  const [nodes, setNodes] = useState<Node[]>(() => liveNodes ?? peek<Node[]>("/api/nodes") ?? []);
  useEffect(() => {
    api.catalog().then(setCatalog, () => {});
    api.plugins().then(setPlugins, () => {});
    api.capabilityTools().then(setTools, () => {});
    api.skills().then(list => setSkills(list.skills), () => {});
    if (!liveNodes) api.nodes().then(setNodes, () => {});
  }, []);
  useEffect(() => { if (liveNodes) setNodes(liveNodes); }, [liveNodes]);
  return { catalog, plugins, tools, skills, nodes };
}

export function MeshPage({ liveNodes, extPlugins = [], brain, onJump }: {
  liveNodes?: Node[] | null; extPlugins?: ExtPluginView[]; brain?: { location: string; online: boolean }; onJump: (jump: MeshJump) => void;
}) {
  const all = useT();
  const m = all.mesh;
  const k = all.capabilities;
  const { catalog, plugins, tools, skills, nodes } = useMeshData(liveNodes);

  const root = useMemo<MNode>(() => {
    const name = (id: string, fallback?: string): string => {
      // Node-provided capabilities are reported as "<capability>-<node id>".
      const scoped = /^(.+?)-([0-9a-f]{8}-[0-9a-f-]{27})$/.exec(id);
      if (scoped) return `${name(scoped[1]!)} · ${nodes.find(n => n.id === scoped[2])?.name ?? m.kinds.node}`;
      return all.pluginNames[id] ?? catalog.find(c => c.id === id)?.name ?? fallback ?? id;
    };
    const toolCount = tools.reduce((n, g) => n + g.tools.length, 0);

    const nodeItems: MNode[] = nodes.map(node => {
      const harnesses: MNode[] = (node.harnesses ?? []).map(h => ({
        id: `node:${node.id}:h:${h.id}`, label: all.nodes.harnessNames[h.id] ?? h.id, level: 3, kind: m.kinds.harness,
        state: stateOf(h.available, !!h.state && h.state !== "ready" && h.state !== "missing" && !h.available),
        children: [], facts: [[m.f.version, h.version ?? "—"], [m.f.state, h.available ? m.ready : (h.reason ?? h.detail ?? m.unavailable)]],
        jump: { node: node.id }, jumpLabel: m.openNode,
      }));
      const adapters: MNode[] = (node.adapters ?? []).map(a => ({
        id: `node:${node.id}:a:${a.id}`, label: a.name, level: 3, kind: m.kinds.adapter, state: a.state === "error" ? "alert" : a.enabled && a.state === "ok" ? "on" : "off",
        children: [], facts: [[m.f.type, a.kind.toUpperCase()], [m.f.tools, String(a.tools.length)], ...(a.detail ? [[m.f.detail, a.detail] as Fact] : [])],
        jump: { node: node.id }, jumpLabel: m.openNode,
      }));
      const caps: MNode[] = (node.capabilities ?? []).map(c => ({
        id: `node:${node.id}:c:${c}`, label: all.pluginNames[c] ?? c, level: 3, kind: m.kinds.provides, state: stateOf(node.online),
        children: [], facts: [[m.f.from, node.name]], jump: { node: node.id }, jumpLabel: m.openNode,
      }));
      return {
        id: `node:${node.id}`, label: node.name, sub: node.online ? (node.cloud ? m.cloud : m.online) : m.offline, level: 2, icon: Desktop,
        kind: m.kinds.node, state: stateOf(node.online), children: [...harnesses, ...caps, ...adapters], count: harnesses.length + adapters.length,
        facts: [[m.f.state, node.online ? m.online : node.lastSeen ? m.lastSeen(clock(node.lastSeen)) : m.offline],
          [m.f.platform, node.platform ?? "—"], [m.f.folders, node.roots?.length ? node.roots.join("\n") : "—"],
          [m.f.agents, (node.harnesses ?? []).filter(h => h.available).map(h => all.nodes.harnessNames[h.id] ?? h.id).join("、") || "—"]],
        jump: { node: node.id }, jumpLabel: m.openNode,
      };
    });

    const brainItems = catalog.filter(c => c.placement.type === "brain");
    const pluginItems: MNode[] = brainItems.map(item => {
      const view = plugins.find(p => p.id === item.id);
      const provided: MNode[] = [];
      const leaf = (key: string, label: string, tab: MeshJump["tab"]) =>
        provided.push({ id: `plugin:${item.id}:${key}`, label, level: 3, kind: m.kinds.provides, state: catalogState(item), children: [], facts: [[m.f.from, name(item.id, item.name)]], jump: { tab }, jumpLabel: m.openTab });
      if (item.registers.mainTools) leaf("tools", all.shell.counts.tools(item.registers.mainTools), "tools");
      if (item.registers.channels) leaf("channels", k.tabs.channels, "channels");
      if (item.registers.sources) leaf("sources", k.tabs.sources, "sources");
      for (const skill of view?.provides.skills ?? []) leaf(`skill:${skill}`, skill, "skills");
      return {
        id: `plugin:${item.id}`, label: name(item.id, item.name), level: 2, icon: PuzzlePiece, kind: m.kinds.plugin, state: catalogState(item), children: provided,
        facts: [[m.f.type, m.pluginKinds[item.kind] ?? item.kind], [m.f.state, item.enabled ? (item.detail ?? m.states[item.state] ?? item.state) : m.disabled],
          [m.f.registers, [item.registers.mainTools && all.shell.counts.tools(item.registers.mainTools), item.registers.channels && k.tabs.channels,
            item.registers.sources && k.tabs.sources, item.registers.skills && m.skillCount(item.registers.skills)].filter(Boolean).join(" · ") || "—"]],
        jump: { tab: "plugins", ...(view && { plugin: item.id }) }, jumpLabel: m.openPlugin,
      };
    });

    const toolGroups: MNode[] = tools.filter(g => g.tools.length).map(group => ({
      id: `tools:${group.id}`, label: name(group.id), level: 2, icon: Wrench, kind: m.kinds.toolGroup, state: "on", count: group.tools.length,
      children: group.tools.map(tool => ({
        id: `tool:${group.id}:${tool.name}`, label: tool.name, level: 3, kind: m.kinds.tool, state: "on" as State, children: [],
        text: tool.description, facts: [[m.f.effect, tool.effect === "write" ? m.write : tool.effect === "read" ? m.read : (tool.effect ?? "—")],
          [m.f.usedBy, tool.usedBy.map(u => m.usedBy[u]).join("、") || "—"],
          [m.f.params, Object.keys((tool.parameters as { properties?: Record<string, unknown> }).properties ?? {}).join(", ") || "—"]],
        jump: { tab: "tools" as const }, jumpLabel: m.openTab,
      })),
      facts: [[m.f.tools, String(group.tools.length)]], jump: { tab: "tools" }, jumpLabel: m.openTab,
    }));

    const skillItems: MNode[] = skills.map(skill => ({
      id: `skill:${skill.name}`, label: skill.name, level: 2, icon: Sparkle, kind: m.kinds.skill, state: stateOf(skill.enabled, !!skill.error), children: [],
      text: skill.description, facts: [[m.f.source, skill.pluginId ? m.fromPlugin(name(skill.pluginId)) : skill.source === "user" ? m.mine : m.builtin],
        [m.f.state, skill.enabled ? m.enabled : m.disabled]], jump: { tab: "skills" }, jumpLabel: m.openTab,
    }));

    const channelPlugins = plugins.filter(p => p.provides.channels.length);
    const channels: MNode[] = [
      { id: "channel:web", label: m.web, level: 2, icon: ChatsCircle, kind: m.kinds.channel, state: "on", children: [], facts: [[m.f.state, m.enabled]] },
      ...channelPlugins.map(p => ({ id: `channel:${p.id}`, label: name(p.id, p.name), level: 2, icon: ChatsCircle, kind: m.kinds.channel,
        state: stateOf(p.enabled && p.status.state === "ok", p.status.state === "error"), children: [],
        facts: [[m.f.state, p.enabled ? (p.status.detail ?? m.states[p.status.state] ?? p.status.state) : m.disabled]] as Fact[],
        jump: { tab: "plugins" as const, plugin: p.id }, jumpLabel: m.openPlugin })),
    ];

    const sourceItems: MNode[] = [
      ...plugins.filter(p => p.provides.sources.length).map(p => ({ id: `source:${p.id}`, label: name(p.id, p.name), level: 2, icon: Rss, kind: m.kinds.source,
        state: stateOf(p.enabled && p.status.state === "ok", p.status.state === "error"), children: [] as MNode[],
        facts: [[m.f.state, p.enabled ? (p.status.detail ?? m.states[p.status.state] ?? p.status.state) : m.disabled]] as Fact[],
        jump: { tab: "sources" as const }, jumpLabel: m.openTab })),
      ...extPlugins.flatMap(p => p.sources.map(s => ({ id: `source:${p.id}:${s.name}`, label: s.name, level: 2, icon: Rss, kind: m.kinds.source,
        state: stateOf(p.status === "enabled" && !s.paused, !!s.error), children: [] as MNode[],
        facts: [[m.f.from, p.manifest.displayName || p.id], [m.f.today, String(s.todayCount)], ...(s.error ? [[m.f.detail, s.error] as Fact] : [])] as Fact[],
        jump: { tab: "sources" as const }, jumpLabel: m.openTab }))),
    ];

    const group = (id: string, label: string, icon: Icon, children: MNode[], count: number, jump: MeshJump, extra: Fact[] = []): MNode => ({
      id, label, level: 1, icon, kind: m.kinds.group, state: children.some(c => c.state === "alert") ? "alert" : children.length ? "on" : "off",
      count, children, facts: [[m.f.count, String(count)], ...extra], jump, jumpLabel: m.openTab,
    });
    const online = nodes.filter(n => n.online).length;
    return {
      id: "brain", label: "Brain", sub: brain ? `${m.place[brain.location] ?? brain.location}` : undefined, level: 0, icon: Brain, kind: m.kinds.brain,
      state: brain && !brain.online ? "alert" : "on",
      children: [
        group("g:nodes", m.groups.nodes, Cpu, nodeItems, nodes.length, { node: "" }, [[m.f.online, `${online} / ${nodes.length}`]]),
        group("g:plugins", m.groups.plugins, PuzzlePiece, pluginItems, pluginItems.length, { tab: "plugins" }),
        group("g:tools", m.groups.tools, Wrench, toolGroups, toolCount, { tab: "tools" }),
        group("g:skills", m.groups.skills, Sparkle, skillItems, skillItems.length, { tab: "skills" }),
        group("g:channels", m.groups.channels, ChatsCircle, channels, channels.length, { tab: "channels" }),
        group("g:sources", m.groups.sources, Rss, sourceItems, sourceItems.length, { tab: "sources" }),
      ],
      facts: [[m.f.place, brain ? (m.place[brain.location] ?? brain.location) : "—"], [m.f.nodes, `${online} / ${nodes.length}`],
        [m.f.tools, String(toolCount)], [m.f.skills, String(skills.length)]],
    };
  }, [catalog, plugins, tools, skills, nodes, extPlugins, brain, all]);

  // Computers are few and the point of the map, so they start unfolded.
  const [opened, setOpened] = useState<Set<string>>(() => {
    try { const saved = JSON.parse(localStorage.getItem("alter.mesh.open") ?? "null"); if (Array.isArray(saved)) return new Set(saved); } catch { /* fresh */ }
    return new Set(["g:nodes"]);
  });
  useEffect(() => { try { localStorage.setItem("alter.mesh.open", JSON.stringify([...opened])); } catch { /* convenience only */ } }, [opened]);
  const toggle = (id: string) => setOpened(prev => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; });

  const target = useMemo(() => layout(root, opened), [root, opened]);
  const shown = useTween(target);
  const byId = new Map(shown.map(p => [p.node.id, p]));

  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const focusId = hover ?? selected;
  const lineage = new Set<string>();
  for (let p = target.find(x => x.node.id === focusId); p; p = p.parent) lineage.add(p.node.id);
  const picked = target.find(p => p.node.id === selected)?.node;

  const { ref, view, zoom, fit, reveal, handlers } = usePanZoom(target);

  return (
    <section className="page mesh-page">
      <header className="mesh-head">
        <h1>{m.title}</h1>
        <p>{m.lead}</p>
      </header>
      <div className="mesh-stage" ref={ref} {...handlers} onClick={() => setSelected(null)}>
        <svg className="mesh-svg" role="img" aria-label={m.title}>
          <defs>
            <radialGradient id="mesh-halo">
              <stop offset="0%" stopColor="var(--mesh-halo)" stopOpacity="1" />
              <stop offset="100%" stopColor="var(--mesh-halo)" stopOpacity="0" />
            </radialGradient>
            <pattern id="mesh-dots" width="22" height="22" patternUnits="userSpaceOnUse">
              <circle cx="1" cy="1" r="0.9" className="mesh-dot" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#mesh-dots)" />
          <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
            <circle r={RADII[2]! + 120} fill="url(#mesh-halo)" />
            {RADII.slice(1, 4).map((r, i) => <circle key={r} r={r} className={`mesh-ring ring-${i}`} />)}
            <g className="mesh-orbit"><circle r={RADII[1]! - 70} className="mesh-orbit-line" /><circle r="3" cx={RADII[1]! - 70} className="mesh-orbit-dot" /></g>
            {shown.filter(p => p.parent).map(p => {
              const parent = byId.get(p.parent!.node.id) ?? p.parent!;
              const lit = lineage.has(p.node.id);
              return <path key={"e" + p.node.id} d={edgePath(parent, p)}
                className={`mesh-edge l${p.node.level} ${p.node.state}${lit ? " lit" : ""}${focusId && !lit ? " dim" : ""}`} />;
            })}
            {shown.map(p => (
              <MeshNodeView key={p.node.id} p={p} selected={selected === p.node.id} dim={!!focusId && !lineage.has(p.node.id) && p.node.id !== focusId && p.parent?.node.id !== focusId}
                onSelect={() => { setSelected(p.node.id); reveal(p.x, p.y); }} onToggle={() => toggle(p.node.id)} onHover={on => setHover(on ? p.node.id : null)} />
            ))}
          </g>
        </svg>
        <div className="mesh-legend" onClick={e => e.stopPropagation()}>
          <span><i className="lg on" />{m.legend.on}</span><span><i className="lg off" />{m.legend.off}</span><span><i className="lg alert" />{m.legend.alert}</span>
        </div>
        <div className="mesh-controls" onClick={e => e.stopPropagation()}>
          <button className="icon-btn" title={m.zoomIn} aria-label={m.zoomIn} onClick={() => zoom(1.25)}><Plus /></button>
          <button className="icon-btn" title={m.zoomOut} aria-label={m.zoomOut} onClick={() => zoom(0.8)}><Minus /></button>
          <button className="icon-btn" title={m.fit} aria-label={m.fit} onClick={fit}><ArrowsInSimple /></button>
          <button className="icon-btn" title={m.expandAll} aria-label={m.expandAll}
            onClick={() => setOpened(prev => prev.size > 1 ? new Set(["g:nodes"]) : new Set(target.filter(p => p.node.children.length && p.node.level <= 2).map(p => p.node.id)))}>
            <ArrowsOutSimple />
          </button>
        </div>
        {picked && (
          <aside className="mesh-inspector" onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
            <div className="mesh-inspector-head">
              <span className={`mesh-badge ${picked.state}`}>{picked.icon ? <picked.icon /> : <Lightning />}</span>
              <div><small>{picked.kind}</small><b>{picked.label}</b></div>
              <button className="icon-btn ghost" aria-label={m.close} onClick={() => setSelected(null)}><X /></button>
            </div>
            {picked.text && <p className="mesh-text">{picked.text}</p>}
            <dl className="mesh-facts">{picked.facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
            {picked.children.length > 0 && (
              <button className="text-btn mesh-expand" onClick={() => toggle(picked.id)}>
                {opened.has(picked.id) || picked.level === 0 ? m.collapse : m.expand(picked.children.length)}
              </button>
            )}
            {picked.jump && <button className="btn mesh-go" onClick={() => onJump(picked.jump!)}>{picked.jumpLabel ?? m.openTab} →</button>}
          </aside>
        )}
      </div>
    </section>
  );
}

function MeshNodeView({ p, selected, dim, onSelect, onToggle, onHover }: {
  p: Placed; selected: boolean; dim: boolean; onSelect: () => void; onToggle: () => void; onHover: (on: boolean) => void;
}) {
  const n = p.node;
  const size = SIZE[Math.min(n.level, SIZE.length - 1)]!;
  const leaf = n.level >= 3;
  const Glyph = n.icon;
  const deg = (p.angle * 180) / Math.PI;
  const flip = Math.cos(p.angle) < 0;
  const toggleAt = { x: size * 0.74 + 5, y: -size * 0.74 - 5 };
  const cls = `mesh-node l${n.level} ${n.state}${selected ? " selected" : ""}${dim ? " dim" : ""}`;
  return (
    <g className={cls} transform={`translate(${p.x},${p.y})`}
      onClick={e => { e.stopPropagation(); onSelect(); }} onPointerEnter={() => onHover(true)} onPointerLeave={() => onHover(false)}>
      <circle r={Math.max(size + 10, 14)} className="mesh-hit" />
      {n.level === 0 && <>
        <circle r={size + 22} className="mesh-core-ring outer" />
        <circle r={size + 10} className="mesh-core-ring" />
      </>}
      <circle r={size} className="mesh-disc" />
      {Glyph && !leaf && <Glyph x={-size * 0.5} y={-size * 0.5} width={size} height={size} className="mesh-glyph" weight={n.level === 0 ? "fill" : "regular"} />}
      {n.state === "alert" && !leaf && <circle r="4" cx={-size * 0.72} cy={-size * 0.72} className="mesh-alert" />}
      {leaf ? (
        <text className="mesh-leaf-label" transform={`rotate(${flip ? deg + 180 : deg})`} x={flip ? -(size + 7) : size + 7} dy="0.33em" textAnchor={flip ? "end" : "start"}>
          {n.label.length > 28 ? n.label.slice(0, 27) + "…" : n.label}
        </text>
      ) : (
        <g className="mesh-label">
          <text y={size + 17} textAnchor="middle" className="mesh-title">{n.label.length > 18 ? n.label.slice(0, 17) + "…" : n.label}</text>
          {(n.sub || n.count !== undefined) && (
            <text y={size + 31} textAnchor="middle" className="mesh-sub">{[n.count !== undefined && n.level > 0 ? String(n.count) : null, n.sub].filter(Boolean).join(" · ")}</text>
          )}
        </g>
      )}
      {n.level > 0 && n.children.length > 0 && (
        <g className="mesh-toggle" transform={`translate(${toggleAt.x},${toggleAt.y})`} onClick={e => { e.stopPropagation(); onToggle(); }}>
          <circle r="11" className="mesh-hit" />
          <circle r="7.5" />
          <path d={p.open ? "M-3.5,0 H3.5" : "M-3.5,0 H3.5 M0,-3.5 V3.5"} />
        </g>
      )}
    </g>
  );
}

// Move nodes smoothly between layouts; new ones grow out of their parent.
function useTween(target: Placed[]) {
  const [shown, setShown] = useState(target);
  const last = useRef(new Map<string, { x: number; y: number }>());
  useEffect(() => {
    const from = new Map(last.current);
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    const duration = reduce ? 0 : 520;
    let frame = 0;
    const step = (now: number) => {
      const t = duration ? Math.min(1, (now - start) / duration) : 1;
      const e = 1 - Math.pow(1 - t, 3);
      const next = target.map(p => {
        const origin = from.get(p.node.id) ?? (p.parent && from.get(p.parent.node.id)) ?? { x: p.parent?.x ?? 0, y: p.parent?.y ?? 0 };
        return { ...p, x: origin.x + (p.x - origin.x) * e, y: origin.y + (p.y - origin.y) * e };
      });
      setShown(next);
      if (t < 1) frame = requestAnimationFrame(step);
      else last.current = new Map(target.map(p => [p.node.id, { x: p.x, y: p.y }]));
    };
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      last.current = new Map(target.map(p => [p.node.id, { x: p.x, y: p.y }]));
    };
  }, [target]);
  return shown;
}

type View = { x: number; y: number; k: number };
function zoomAt(v: View, factor: number, el: HTMLElement | null, cx?: number, cy?: number): View {
  const rect = el?.getBoundingClientRect();
  const px = cx ?? (rect ? rect.width / 2 : 0), py = cy ?? (rect ? rect.height / 2 : 0);
  const k = Math.min(2.5, Math.max(0.3, v.k * factor));
  const f = k / v.k;
  return { k, x: px - (px - v.x) * f, y: py - (py - v.y) * f };
}

function usePanZoom(target: Placed[]) {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  // Until the user pans or zooms, keep the whole map in view as it grows and shrinks.
  const manual = useRef(false);
  const fit = () => {
    const el = ref.current;
    if (!el) return;
    manual.current = false;
    const { width, height } = el.getBoundingClientRect();
    let x0 = -120, x1 = 120, y0 = -120, y1 = 120;
    for (const p of target) {
      const pad = p.node.level >= 3 ? 130 : 70;
      const ex = p.node.level >= 3 ? Math.cos(p.angle) * pad : 0, ey = p.node.level >= 3 ? Math.sin(p.angle) * pad : 0;
      x0 = Math.min(x0, p.x - 50, p.x + ex); x1 = Math.max(x1, p.x + 50, p.x + ex);
      y0 = Math.min(y0, p.y - 40, p.y + ey); y1 = Math.max(y1, p.y + 56, p.y + ey);
    }
    const top = width < 720 ? 70 : 40;
    const k = Math.min(1.15, Math.max(0.3, Math.min((width - 48) / (x1 - x0), (height - top - 40) / (y1 - y0))));
    setView({ k, x: width / 2 - ((x0 + x1) / 2) * k, y: top + (height - top) / 2 - ((y0 + y1) / 2) * k });
  };
  useEffect(() => { if (!manual.current) fit(); }, [target]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      manual.current = true;
      setView(v => zoomAt(v, Math.exp(-e.deltaY * 0.0015), el, e.clientX - rect.left, e.clientY - rect.top));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    const resize = new ResizeObserver(() => { if (!manual.current) fit(); });
    resize.observe(el);
    return () => { el.removeEventListener("wheel", wheel); resize.disconnect(); };
  }, [target.length]);
  const handlers = {
    onPointerDown: (e: ReactPointerEvent) => { drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false }; },
    onPointerMove: (e: ReactPointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      if (!d.moved) { d.moved = true; manual.current = true; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }
      setView(v => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
    },
    onPointerUp: () => { const d = drag.current; drag.current = null; if (d?.moved) suppressClick(); },
    onPointerCancel: () => { drag.current = null; },
  };
  // Keep a selected node clear of the inspector card on the right.
  const reveal = (x: number, y: number) => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    manual.current = true;
    setView(v => {
      const sx = v.x + x * v.k, sy = v.y + y * v.k;
      // Phones put the card at the bottom; desktops on the right.
      if (width < 720) return sy > height * 0.4 ? { ...v, y: v.y + height * 0.32 - sy } : v;
      const limit = width - 360;
      const dy = sy < 90 ? 90 - sy : sy > height - 60 ? height - 60 - sy : 0;
      return sx > limit || dy ? { ...v, x: v.x + Math.min(0, limit - sx), y: v.y + dy } : v;
    });
  };
  const zoom = (factor: number) => { manual.current = true; setView(v => zoomAt(v, factor, ref.current)); };
  return { ref, view, zoom, fit, reveal, handlers };
}

// A drag ends with a click on whatever is under the pointer; swallow that one.
function suppressClick() {
  const stop = (e: MouseEvent) => { e.stopPropagation(); e.preventDefault(); };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}
