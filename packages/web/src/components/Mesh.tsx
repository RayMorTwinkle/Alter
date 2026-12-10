import { ArrowLeft, ArrowsInSimple, ArrowsOutSimple, Brain, ChatsCircle, Clock, CloudArrowUp, Cpu, Desktop, Eye, Gauge, Lightning, ListChecks, Minus, Plus, PuzzlePiece,
  Rss, ShieldCheck, Sparkle, Stack, Wrench, X,
  type Icon } from "@phosphor-icons/react";
import { useEffect, useMemo, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { api, peek } from "../api.ts";
import { clock } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { CapabilityTools, CatalogItem, ExtPluginView, ModelPool, Node, Notification, PluginView, ScheduledTask, Settings, SkillSummary, SourceView, Task,
  TimelineItem, UsageRow, Watch } from "../types.ts";
import { appName } from "./Nodes.tsx";

// 萬物互聯: everything the Brain is wired to, as one living map. Nodes here are drawing nodes, not computers.
// Layout is a small spring simulation: children hang off their parent like balloons and push each other aside.

export type MeshJump = { tab?: "plugins" | "channels" | "sources" | "tools" | "skills"; plugin?: string; node?: string; settings?: "models" | "safety" | "proactive" | "usage" | "general"; task?: string; view?: "tasks" };
type State = "on" | "off" | "alert";
type Fact = [string, ReactNode];
type MNode = {
  id: string; label: string; sub?: string; level: number; icon?: Icon; state: State; count?: number;
  children: MNode[]; kind: string; facts: Fact[]; text?: string; jump?: MeshJump; jumpLabel?: string; busy?: boolean; cat?: string;
};
type Vis = { node: MNode; parent?: MNode; open: boolean };
type Body = { x: number; y: number; vx: number; vy: number; held?: boolean };

const SIZE = [38, 24, 15, 5];
const REST = [0, 150, 96, 62];
const sizeOf = (n: MNode) => SIZE[Math.min(n.level, 3)]!;
// Room a node needs, label included; leaves carry their label beside them.
const roomOf = (n: MNode) => n.level === 0 ? 72 : n.level === 1 ? 50 : n.level === 2 ? 38 : 10 + Math.min(68, n.label.length * 3.6);

function visibleOf(root: MNode, opened: Set<string>) {
  const out: Vis[] = [];
  const walk = (node: MNode, parent?: MNode) => {
    const open = node.level === 0 || (node.children.length > 0 && opened.has(node.id));
    out.push({ node, parent, open });
    if (open) for (const child of node.children) walk(child, node);
  };
  walk(root);
  return out;
}

// Built-in tools sorted into what they act on; the key order is the display order.
const coreCat = (name: string) =>
  /^(dispatch_task|task_|finish$|sleep$)/.test(name) ? "1task" : /^node_/.test(name) ? "2node" : /^memory_/.test(name) ? "3memory"
    : /^(schedule_|watch)/.test(name) ? "4time" : /^(enable_tool|read_skill|brain_bash)/.test(name) ? "5ability" : "6talk";
const isLeaf = (v: Vis) => v.node.level >= 3 && !v.open;
const catOf = (n: MNode) => n.cat ?? n.kind;

// Leaves don't float: they sit in order on an arc that faces away from their parent's own parent,
// grouped by category with a small gap between groups, so a long list reads like a list.
function leafSlots(vis: Vis[], bodies: Map<string, Body>, parentOf: Map<string, MNode | undefined>) {
  const slots = new Map<string, { x: number; y: number }>();
  const fans = new Map<string, number>();
  const byParent = new Map<string, MNode[]>();
  for (const v of vis) if (v.parent && isLeaf(v)) byParent.set(v.parent.id, [...(byParent.get(v.parent.id) ?? []), v.node]);
  for (const [pid, leaves] of byParent) {
    const p = bodies.get(pid)!, g = parentOf.get(pid);
    const o = g ? bodies.get(g.id)! : { x: 0, y: 0 };
    const base = Math.atan2(p.y - o.y, p.x - o.x) || 0;
    const sorted = [...leaves].sort((x, y) => catOf(x).localeCompare(catOf(y)) || x.label.localeCompare(y.label));
    const units: number[] = [];
    let u = 0;
    sorted.forEach((leaf, i) => { if (i && catOf(leaf) !== catOf(sorted[i - 1]!)) u += 0.8; units.push(u); u += 1; });
    const total = Math.max(1, u - 1);
    const span = Math.min(Math.PI * 1.4, Math.max(0.5, total * 0.2));
    const radius = Math.max(REST[3]! + 12, (total * 15) / span);
    // The fan's labels reach further out than its dots.
    fans.set(pid, radius + 70);
    sorted.forEach((leaf, i) => {
      const t = total ? units[i]! / total - 0.5 : 0;
      const angle = base + t * span;
      slots.set(leaf.id, { x: p.x + Math.cos(angle) * radius, y: p.y + Math.sin(angle) * radius });
    });
  }
  return { slots, fans };
}

function step(all: Vis[], bodies: Map<string, Body>, heat = 1) {
  // A frame can land between a render and the effect that creates new bodies; skip those nodes for one tick.
  const vis = all.filter(v => bodies.has(v.node.id) && (!v.parent || bodies.has(v.parent.id)));
  const parentOf = new Map(vis.map(v => [v.node.id, v.parent]));
  const force = new Map(vis.map(v => [v.node.id, { x: 0, y: 0 }]));
  const { slots, fans } = leafSlots(vis, bodies, parentOf);
  const leaves = new Set(vis.filter(isLeaf).map(v => v.node.id));
  for (const v of vis) {
    if (!v.parent) continue;
    const a = bodies.get(v.parent.id)!, b = bodies.get(v.node.id)!;
    const slot = slots.get(v.node.id);
    if (slot) {
      // Leaves are pulled firmly into their slot; the branch carries them along when it moves.
      force.get(v.node.id)!.x += (slot.x - b.x) * 0.14; force.get(v.node.id)!.y += (slot.y - b.y) * 0.14;
      continue;
    }
    // A spring to the parent, equal and opposite on both ends so no force pair can set the map turning.
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 0.01;
    const rest = REST[Math.min(v.node.level, 3)]! + (v.node.level === 1 ? 0 : roomOf(v.node) * 0.4);
    const f = (d - rest) * 0.045;
    const fx = (dx / d) * f, fy = (dy / d) * f;
    force.get(v.node.id)!.x -= fx; force.get(v.node.id)!.y -= fy;
    force.get(v.parent.id)!.x += fx; force.get(v.parent.id)!.y += fy;
  }
  // Nodes repel each other; overlapping balloons push apart hard. Leaves stay out of it: a parent with a fan
  // counts as one balloon as wide as the fan, which keeps every force central and the map from spinning.
  const solid = vis.filter(v => !leaves.has(v.node.id));
  const room = (n: MNode) => Math.max(roomOf(n), fans.get(n.id) ?? 0);
  for (let i = 0; i < solid.length; i++) {
    const ni = solid[i]!.node, a = bodies.get(ni.id)!;
    for (let j = i + 1; j < solid.length; j++) {
      const nj = solid[j]!.node, b = bodies.get(nj.id)!;
      let dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
      if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.5; }
      const d = Math.sqrt(d2), r = room(ni) + room(nj);
      if (d > r * 3.2) continue;
      let f = Math.min(4, (r * r * 0.35) / d2);
      if (d < r) f += (r - d) * 0.25;
      const fx = (dx / d) * f, fy = (dy / d) * f;
      force.get(ni.id)!.x -= fx; force.get(ni.id)!.y -= fy;
      force.get(nj.id)!.x += fx; force.get(nj.id)!.y += fy;
    }
  }
  let energy = 0;
  for (const v of vis) {
    const b = bodies.get(v.node.id)!;
    if (v.node.level === 0) { b.x = 0; b.y = 0; b.vx = 0; b.vy = 0; continue; }
    if (b.held) { b.vx = 0; b.vy = 0; continue; }
    const f = force.get(v.node.id)!;
    // Damped enough for one soft overshoot, then still.
    b.vx = (b.vx + f.x * heat) * 0.72; b.vy = (b.vy + f.y * heat) * 0.72;
    const speed = Math.hypot(b.vx, b.vy);
    if (speed > 22) { b.vx *= 22 / speed; b.vy *= 22 / speed; }
    b.x += b.vx; b.y += b.vy;
    energy = Math.max(energy, speed);
  }
  return energy;
}

// Runs the simulation while anything is still moving; new nodes pop out of their parent.
function useSimulation(vis: Vis[]) {
  const bodies = useRef(new Map<string, Body>());
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const frame = useRef(0);
  const visRef = useRef(vis);
  visRef.current = vis;
  const settled = useRef<(() => void) | null>(null);
  // Heat scales every force and cools each frame, so motion lands quickly and then stops instead of creeping.
  const heat = useRef(0);
  const kick = (warmth = 1) => {
    heat.current = Math.max(heat.current, warmth);
    if (frame.current) return;
    const tick = () => {
      const held = [...bodies.current.values()].some(b => b.held);
      if (held) heat.current = Math.max(heat.current, 0.6);
      const energy = step(visRef.current, bodies.current, heat.current);
      heat.current *= 0.965;
      redraw();
      if (!held && (heat.current < 0.02 || energy < 0.03)) { frame.current = 0; heat.current = 0; settled.current?.(); return; }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  };
  useEffect(() => {
    const map = bodies.current;
    const ids = new Set(vis.map(v => v.node.id));
    for (const id of [...map.keys()]) if (!ids.has(id)) map.delete(id);
    const first = map.size === 0;
    vis.forEach((v, i) => {
      if (map.has(v.node.id)) return;
      if (!v.parent) { map.set(v.node.id, { x: 0, y: 0, vx: 0, vy: 0 }); return; }
      const p = map.get(v.parent.id) ?? { x: 0, y: 0 };
      const siblings = v.parent.children.filter(c => ids.has(c.id));
      const k = siblings.findIndex(c => c.id === v.node.id);
      const base = Math.atan2(p.y, p.x) || 0;
      const angle = v.parent.level === 0 ? (k / Math.max(1, siblings.length)) * Math.PI * 2 - Math.PI / 2
        : base + ((k + 0.5) / siblings.length - 0.5) * Math.min(Math.PI * 1.4, siblings.length * 0.5);
      const out = first ? REST[Math.min(v.node.level, 3)]! * 0.9 : 6;
      map.set(v.node.id, { x: p.x + Math.cos(angle) * out, y: p.y + Math.sin(angle) * out,
        vx: Math.cos(angle) * (first ? 0 : 4 + (i % 3)), vy: Math.sin(angle) * (first ? 0 : 4 + (i % 3)) });
    });
    // The first layout settles before it is drawn; later changes animate.
    if (first) for (let i = 0; i < 600 && step(vis, map) > 0.05; i++) { /* settle */ }
    kick();
  }, [vis]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  return { bodies: bodies.current, kick, onSettled: (fn: () => void) => { settled.current = fn; } };
}

const stateOf = (ok: boolean, alert = false): State => alert ? "alert" : ok ? "on" : "off";
const catalogState = (item: CatalogItem): State => item.state === "error" ? "alert" : item.enabled && item.state !== "off" ? "on" : "off";

function useMeshData(liveNodes: Node[] | null | undefined, brainOnline: boolean | undefined) {
  const [catalog, setCatalog] = useState<CatalogItem[]>(() => peek<CatalogItem[]>("/api/catalog") ?? []);
  const [plugins, setPlugins] = useState<PluginView[]>(() => peek<PluginView[]>("/api/plugins") ?? []);
  const [tools, setTools] = useState<CapabilityTools[]>(() => peek<CapabilityTools[]>("/api/capabilities/tools") ?? []);
  const [skills, setSkills] = useState<SkillSummary[]>(() => peek<{ skills: SkillSummary[] }>("/api/skills")?.skills ?? []);
  const [sources, setSources] = useState<SourceView[]>(() => peek<SourceView[]>("/api/sources") ?? []);
  const [nodes, setNodes] = useState<Node[]>(() => liveNodes ?? peek<Node[]>("/api/nodes") ?? []);
  const [usage, setUsage] = useState<UsageRow[]>(() => peek<UsageRow[]>("/api/usage") ?? []);
  const [pool, setPool] = useState<ModelPool | null>(() => peek<ModelPool>("/api/model-pool") ?? null);
  const [settings, setSettings] = useState<Settings | null>(() => peek<Settings>("/api/settings") ?? null);
  // Loads again when the Brain comes online; a new account's Brain may still be starting, so failed loads retry too.
  useEffect(() => {
    let alive = true;
    const load = <T,>(fetch: () => Promise<T>, set: (value: T) => void, tries = 6) => fetch().then(
      value => { if (alive) set(value); },
      () => { if (alive && tries > 1) setTimeout(() => void load(fetch, set, tries - 1), 2000); });
    void load(() => api.usage(), setUsage);
    void load(() => api.modelPool(), setPool);
    void load(() => api.settings(), setSettings);
    void load(() => api.catalog(), setCatalog);
    void load(() => api.plugins(), setPlugins);
    void load(() => api.capabilityTools(), setTools);
    void load(() => api.skills(), list => setSkills(list.skills));
    void load(() => api.sources(), setSources);
    if (!liveNodes) void load(() => api.nodes(), setNodes);
    return () => { alive = false; };
  }, [brainOnline]);
  useEffect(() => { if (liveNodes) setNodes(liveNodes); }, [liveNodes]);
  return { catalog, plugins, tools, skills, sources, nodes, usage, pool, settings };
}

export function MeshPage({ liveNodes, extPlugins = [], brain, hub, tasks, timeline, schedules, watches, notifications, onJump, onBack }: {
  liveNodes?: Node[] | null; extPlugins?: ExtPluginView[]; brain?: { location: string; online: boolean }; hub: boolean;
  tasks: Task[]; timeline: TimelineItem[]; schedules: ScheduledTask[]; watches: Watch[]; notifications: Notification[];
  onJump: (jump: MeshJump) => void; onBack: () => void;
}) {
  const all = useT();
  const m = all.mesh;
  const k = all.capabilities;
  const { catalog, plugins, tools, skills, sources, nodes, usage, pool, settings } = useMeshData(liveNodes, brain?.online);
  const active = tasks.filter(task => task.status === "running" || task.status === "queued");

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
        busy: active.some(task => task.status === "running" && (task.runner?.node === node.id || task.runner?.node === node.name)),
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
      id: `tools:${group.id}`, label: group.id === "core" ? m.more.core : name(group.id), level: 2, icon: Wrench, text: group.id === "core" ? m.coreText : undefined, kind: m.kinds.toolGroup, state: "on", count: group.tools.length,
      children: group.tools.map(tool => ({
        id: `tool:${group.id}:${tool.name}`, label: tool.name, level: 3, kind: m.kinds.tool, state: "on" as State, children: [],
        cat: group.id === "core" ? coreCat(tool.name) : tool.name.split(/[_.]/)[0],
        text: tool.description, facts: [...(group.id === "core" ? [[m.f.category, m.toolCats[coreCat(tool.name)]] as Fact] : []),[m.f.effect, tool.effect === "write" ? m.write : tool.effect === "read" ? m.read : (tool.effect ?? "—")],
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
      // Every app signed in to this account is a place to chat, as on the capabilities page.
      ...nodes.filter(n => !n.cloud).map(node => ({ id: `channel:app:${node.id}`, label: node.name, level: 2, icon: ChatsCircle, kind: m.kinds.channel,
        state: stateOf(node.online), children: [] as MNode[], facts: [[m.f.type, appName(node, k.app)], [m.f.state, node.online ? m.online : m.offline]] as Fact[],
        jump: { node: node.id }, jumpLabel: m.openNode })),
    ];

    const sourceItems: MNode[] = [
      ...sources.map(src => ({ id: `source:feed:${src.id}`, label: src.name, level: 2, icon: Rss, kind: m.kinds.source,
        state: stateOf(src.enabled && (src as { online?: boolean }).online !== false, !!src.status.error), children: [] as MNode[],
        facts: [[m.f.today, String(src.status.todayCount)], ...(src.status.error ? [[m.f.detail, src.status.error] as Fact] : [])] as Fact[],
        jump: { tab: "sources" as const }, jumpLabel: m.openTab })),
      ...plugins.filter(p => p.provides.sources.length).map(p => ({ id: `source:${p.id}`, label: name(p.id, p.name), level: 2, icon: Rss, kind: m.kinds.source,
        state: stateOf(p.enabled && p.status.state === "ok", p.status.state === "error"), children: [] as MNode[],
        facts: [[m.f.state, p.enabled ? (p.status.detail ?? m.states[p.status.state] ?? p.status.state) : m.disabled]] as Fact[],
        jump: { tab: "sources" as const }, jumpLabel: m.openTab })),
      ...extPlugins.flatMap(p => p.sources.map(s => ({ id: `source:${p.id}:${s.name}`, label: s.name, level: 2, icon: Rss, kind: m.kinds.source,
        state: stateOf(p.status === "enabled" && !s.paused, !!s.error), children: [] as MNode[],
        facts: [[m.f.from, p.manifest.displayName || p.id], [m.f.today, String(s.todayCount)], ...(s.error ? [[m.f.detail, s.error] as Fact] : [])] as Fact[],
        jump: { tab: "sources" as const }, jumpLabel: m.openTab }))),
    ];

    const fmt = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
    const usageOf = (provider: string, model: string) =>
      usage.filter(row => row.model === model || row.model === `${provider}/${model}` || row.model.endsWith(`/${model}`));
    const seenModels = new Map<string, MNode>();
    for (const role of ["main", "task"] as const) for (const [i, entry] of (pool?.chains[role] ?? []).entries()) {
      const key = `${entry.provider}/${entry.model}`;
      const existing = seenModels.get(key);
      const roleText = `${m.roles[role]}${i ? ` · ${i + 1}` : ""}`;
      if (existing) { existing.facts[0] = [m.mf.role, `${existing.facts[0]![1]}、${roleText}`]; continue; }
      const rows = usageOf(entry.provider, entry.model);
      const sum = (pick: (row: UsageRow) => number) => rows.reduce((n, row) => n + pick(row), 0);
      const providerName = pool?.providers.find(p => p.id === entry.provider)?.name ?? entry.provider;
      seenModels.set(key, {
        id: `model:${key}`, label: entry.model, sub: i === 0 ? m.roles[role] : undefined, level: 2, icon: Gauge, kind: m.moreKinds.model,
        state: i === 0 ? "on" : "off", children: [],
        facts: [[m.mf.role, roleText], [m.mf.provider, providerName], [m.mf.calls, String(sum(r => r.calls))],
          [m.mf.tokens, `${fmt(sum(r => r.inputTokens))} / ${fmt(sum(r => r.outputTokens))}`],
          ...(rows[0] ? [[m.mf.latency, `${(rows[0].p50Ms / 1000).toFixed(1)}s / ${(rows[0].p95Ms / 1000).toFixed(1)}s`] as Fact, [m.mf.failure, rows[0].failureRate] as Fact] : [])],
        jump: { settings: "usage" }, jumpLabel: m.openTab,
      });
    }
    const modelItems = [...seenModels.values()];
    const totalTokens = usage.reduce((n, row) => n + row.inputTokens + row.outputTokens, 0);

    const hb = settings?.heartbeat;
    const scheduleItems: MNode[] = schedules.map(item => ({
      id: `schedule:${item.id}`, label: item.brief.length > 28 ? item.brief.slice(0, 27) + "…" : item.brief, level: 3, kind: m.moreKinds.schedule,
      state: item.paused ? "off" : "on", children: [], text: item.brief, jump: { view: "tasks" }, jumpLabel: m.openTasks,
      facts: [[m.mf.next, item.nextAt ? clock(item.nextAt) : m.none], [m.f.type, item.action]],
    }));
    const watchItems: MNode[] = watches.filter(w => w.status === "running").map(w => ({
      id: `watch:${w.id}`, label: w.brief.length > 28 ? w.brief.slice(0, 27) + "…" : w.brief, level: 3, kind: m.moreKinds.watch,
      state: w.pollError ? "alert" : "on", children: [], text: w.brief, jump: { view: "tasks" }, jumpLabel: m.openTasks,
      facts: [[m.f.from, w.where.contact ?? w.where.chatId ?? w.where.channel], [m.mf.until, clock(w.until)], [m.mf.wakes, String(w.wakes)]],
    }));
    const mechanisms: MNode[] = [
      { id: "mech:heartbeat", label: m.mech.heartbeat, level: 2, icon: Eye, kind: m.moreKinds.mechanism, state: hb?.enabled ? "on" : "off", children: [],
        text: m.heartbeatText, jump: { settings: "proactive" }, jumpLabel: m.openTab, facts: [[m.mf.status, hb?.enabled ? m.on : m.off], ...(hb ? [[m.mf.window, `${hb.start} – ${hb.end}`] as Fact] : []),
          ...(hb?.intervalHours ? [[m.mf.every, m.hours(hb.intervalHours)] as Fact] : [])] },
      { id: "mech:approval", label: m.mech.approval, level: 2, icon: ShieldCheck, kind: m.moreKinds.mechanism, state: settings?.approvalModel === "on" ? "on" : "off",
        children: [], text: m.approvalText, jump: { settings: "safety" }, jumpLabel: m.openTab, facts: [[m.mf.status, settings?.approvalModel === "on" ? m.on : m.off]] },
      { id: "mech:schedules", label: m.mech.schedules, level: 2, icon: Clock, kind: m.moreKinds.mechanism, state: scheduleItems.some(i => i.state === "on") ? "on" : "off",
        count: scheduleItems.length, children: scheduleItems, facts: [[m.f.count, String(scheduleItems.length)]], jump: { view: "tasks" }, jumpLabel: m.openTasks },
      { id: "mech:watches", label: m.mech.watches, level: 2, icon: Eye, kind: m.moreKinds.mechanism, state: watchItems.length ? "on" : "off",
        count: watchItems.length, children: watchItems, facts: [[m.f.count, String(watchItems.length)]], jump: { view: "tasks" }, jumpLabel: m.openTasks },
      ...(settings ? [{ id: "mech:compact", label: m.mech.compact, level: 2, icon: Stack, kind: m.moreKinds.mechanism, state: "on" as State, children: [],
        text: m.compactText(fmt(settings.compactAtTokens)), facts: [] as Fact[], jump: { settings: "models" as const }, jumpLabel: m.openTab }] : []),
    ];

    const taskItems: MNode[] = active.map(task => {
      const node = nodes.find(n => n.id === task.runner?.node || n.name === task.runner?.node);
      const title = task.headline ?? task.brief;
      return {
        id: `task:${task.taskId}`, label: title.length > 18 ? title.slice(0, 17) + "…" : title, sub: node?.name, level: 2, icon: ListChecks,
        kind: m.moreKinds.task, state: task.pending.length ? "alert" : "on", busy: task.status === "running", children: [], text: task.brief,
        jump: { task: task.taskId }, jumpLabel: m.openTask,
        facts: [[m.mf.status, m.taskStatus[task.status] ?? task.status], [m.mf.node, node?.name ?? m.none],
          [m.mf.agent, task.runner ? (all.nodes.harnessNames[task.runner.harness] ?? task.runner.harness) : m.none], [m.mf.started, clock(task.createdAt)]],
      };
    });

    const group = (id: string, label: string, icon: Icon, children: MNode[], count: number, jump: MeshJump, extra: Fact[] = []): MNode => ({
      id, label, level: 1, icon, kind: m.kinds.group, state: children.some(c => c.state === "alert") ? "alert" : children.length ? "on" : "off",
      count, children, facts: [[m.f.count, String(count)], ...extra], jump, jumpLabel: m.openTab,
    });
    const online = nodes.filter(n => n.online).length;
    return {
      id: "brain", label: "Brain", sub: brain ? `${m.place[brain.location] ?? brain.location}` : undefined, level: 0, icon: Brain, kind: m.kinds.brain,
      jump: { settings: "general" }, jumpLabel: m.openTab,
      state: brain && !brain.online ? "alert" : "on",
      children: [
        group("g:nodes", m.groups.nodes, Cpu, nodeItems, nodes.length, { node: "" }, [[m.f.online, `${online} / ${nodes.length}`]]),
        group("g:plugins", m.groups.plugins, PuzzlePiece, pluginItems, pluginItems.length, { tab: "plugins" }),
        group("g:tools", m.groups.tools, Wrench, toolGroups, toolCount, { tab: "tools" }),
        group("g:skills", m.groups.skills, Sparkle, skillItems, skillItems.length, { tab: "skills" }),
        group("g:channels", m.groups.channels, ChatsCircle, channels, channels.length, { tab: "channels" }),
        group("g:sources", m.groups.sources, Rss, sourceItems, sourceItems.length, { tab: "sources" }),
        group("g:models", m.more.models, Gauge, modelItems, modelItems.length, { settings: "models" }, [[m.mf.total, fmt(totalTokens)]]),
        group("g:mechanisms", m.more.mechanisms, Eye, mechanisms, mechanisms.length, { settings: "proactive" }),
        { ...group("g:tasks", m.more.tasks, ListChecks, taskItems, taskItems.length, { view: "tasks" }), jumpLabel: m.openTasks, busy: taskItems.some(t => t.busy) },
        ...(hub ? [{ id: "hub", label: m.more.hub, sub: brain ? m.place[brain.location] ?? brain.location : undefined, level: 1, icon: CloudArrowUp,
          kind: m.moreKinds.hub, state: (brain && !brain.online ? "alert" : "on") as State, children: [], text: m.hubText,
          facts: [[m.f.place, brain ? (m.place[brain.location] ?? brain.location) : "—"]] as Fact[] }] : []),
      ],
      facts: [[m.f.place, brain ? (m.place[brain.location] ?? brain.location) : "—"], [m.f.nodes, `${online} / ${nodes.length}`],
        [m.f.tools, String(toolCount)], [m.f.skills, String(skills.length)]],
    };
  }, [catalog, plugins, tools, skills, nodes, extPlugins, brain, all, usage, pool, settings, schedules, watches, tasks, hub]);

  // Computers are few and the point of the map, so they start unfolded.
  const [opened, setOpened] = useState<Set<string>>(() => {
    try { const saved = JSON.parse(localStorage.getItem("alter.mesh.open") ?? "null"); if (Array.isArray(saved)) return new Set(saved); } catch { /* fresh */ }
    return new Set(["g:nodes"]);
  });
  useEffect(() => { try { localStorage.setItem("alter.mesh.open", JSON.stringify([...opened])); } catch { /* convenience only */ } }, [opened]);
  const toggle = (id: string) => setOpened(prev => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; });

  const vis = useMemo(() => visibleOf(root, opened), [root, opened]);
  const sim = useSimulation(vis);
  const parentOf = new Map(vis.map(v => [v.node.id, v.parent?.id]));

  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const focusId = hover ?? selected;
  const lineage = new Set<string>();
  for (let id: string | undefined = focusId ?? undefined; id; id = parentOf.get(id)) lineage.add(id);
  const picked = vis.find(v => v.node.id === selected)?.node;

  const { ref, view, zoom, fit, reveal, toWorld, handlers, manual, pinching } = usePanZoom(sim.bodies, vis);
  sim.onSettled(() => { if (!manual.current) fit(true); });

  // Dragging a node: it follows the pointer and its branch swings after it; let go and it springs back into place.
  function grab(e: ReactPointerEvent, id: string) {
    if (id === "brain") return;
    e.stopPropagation();
    const body = sim.bodies.get(id);
    if (!body) return;
    const start = { x: e.clientX, y: e.clientY };
    let moved = false;
    const move = (ev: PointerEvent) => {
      // A second finger turns this into a pinch; the node lets go instead of following either finger.
      if (pinching()) { if (body.held) { body.held = false; sim.kick(0.8); } return; }
      if (ev.pointerId !== e.pointerId) return;
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
      moved = true;
      const p = toWorld(ev.clientX, ev.clientY);
      body.held = true; body.x = p.x; body.y = p.y;
      sim.kick();
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      body.held = false;
      if (moved) { suppressClick(); sim.kick(0.8); }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  const pos = (id: string) => sim.bodies.get(id) ?? { x: 0, y: 0 };
  const visible = new Set(vis.map(v => v.node.id));
  // Arriving data gives the receiver a little nudge, so the map answers with a bounce.
  const [pings, setPings] = useState<{ id: string; at: number }[]>([]);
  const pulses = usePulses(root, { tasks, timeline, notifications }, visible, id => {
    const b = id !== "brain" ? sim.bodies.get(id) : undefined;
    if (b) { const d = Math.hypot(b.x, b.y) || 1; b.vx += (b.x / d) * 4; b.vy += (b.y / d) * 4; sim.kick(0.4); }
    const at = performance.now();
    setPings(list => [...list.filter(p => at - p.at < 900), { id, at }]);
  });
  const now = performance.now();
  const flowing = new Set<string>();
  const comets: { x1: number; y1: number; x2: number; y2: number; key: string }[] = [];
  for (const [i, pulse] of pulses.entries()) {
    const path = pulse.path.filter(id => visible.has(id));
    if (path.length < 2) continue;
    const hops = path.length - 1, t = Math.min(hops, (now - pulse.born) / HOP_MS);
    const hop = Math.min(hops - 1, Math.floor(t)), f = t - hop;
    const a = pos(path[hop]!), b = pos(path[hop + 1]!);
    flowing.add(parentOf.get(path[hop]!) === path[hop + 1] ? path[hop]! : path[hop + 1]!);
    const tail = Math.max(0, f - 0.35);
    comets.push({ key: `${i}:${pulse.born}`, x1: a.x + (b.x - a.x) * tail, y1: a.y + (b.y - a.y) * tail, x2: a.x + (b.x - a.x) * f, y2: a.y + (b.y - a.y) * f });
  }
  const livePings = pings.filter(p => now - p.at < 900 && visible.has(p.id));
  return (
    <section className="page mesh-page">
      <header className="mesh-head">
        <button className="mesh-back" onClick={onBack}><ArrowLeft /> {m.back}</button>
        <h1>{m.title}</h1>
        <p>{m.lead}</p>
      </header>
      <div className="mesh-stage" ref={ref} {...handlers} onClick={() => setSelected(null)}>
        <svg className="mesh-svg" role="img" aria-label={m.title}>
          <defs>
            <pattern id="mesh-dots" width="24" height="24" patternUnits="userSpaceOnUse"
              patternTransform={`translate(${view.x % (24 * view.k)},${view.y % (24 * view.k)}) scale(${view.k})`}>
              <circle cx="1" cy="1" r="0.8" className="mesh-dot" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#mesh-dots)" />
          <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
            {vis.filter(v => v.parent).map(v => {
              const a = pos(v.parent!.id), b = pos(v.node.id);
              const lit = lineage.has(v.node.id);
              return <line key={"e" + v.node.id} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                className={`mesh-edge l${v.node.level} ${v.node.state}${lit ? " lit" : ""}${flowing.has(v.node.id) ? " flow" : ""}${focusId && !lit ? " dim" : ""}`} />;
            })}
            {comets.map(c => <line key={c.key} className="mesh-comet" x1={c.x1} y1={c.y1} x2={c.x2} y2={c.y2} />)}
            {livePings.map(p => {
              const b = pos(p.id), t = (now - p.at) / 900, n = vis.find(v => v.node.id === p.id)?.node;
              return <circle key={p.id + p.at} className="mesh-ping" cx={b.x} cy={b.y} r={(n ? sizeOf(n) : 20) + 4 + t * 22} opacity={1 - t} />;
            })}
            {vis.map(v => {
              const b = pos(v.node.id);
              const p = v.parent ? pos(v.parent.id) : null;
              return (
                <MeshNodeView key={v.node.id} node={v.node} x={b.x} y={b.y} right={!p || b.x >= p.x} ray={p ? Math.atan2(b.y - p.y, b.x - p.x) : 0} open={v.open}
                  selected={selected === v.node.id} dim={!!focusId && !lineage.has(v.node.id) && v.parent?.id !== focusId}
                  onGrab={e => grab(e, v.node.id)} onSelect={() => { setSelected(v.node.id); reveal(b.x, b.y); }}
                  onToggle={() => toggle(v.node.id)} onHover={on => setHover(on ? v.node.id : null)} />
              );
            })}
          </g>
        </svg>
        <div className="mesh-legend" onClick={e => e.stopPropagation()}>
          <span><i className="lg on" />{m.legend.on}</span><span><i className="lg off" />{m.legend.off}</span><span><i className="lg alert" />{m.legend.alert}</span>
        </div>
        <div className="mesh-controls" onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
          <button className="icon-btn" title={m.zoomIn} aria-label={m.zoomIn} onClick={() => zoom(1.25)}><Plus /></button>
          <button className="icon-btn" title={m.zoomOut} aria-label={m.zoomOut} onClick={() => zoom(0.8)}><Minus /></button>
          <button className="icon-btn" title={m.fit} aria-label={m.fit} onClick={() => fit(true)}><ArrowsInSimple /></button>
          <button className="icon-btn" title={m.expandAll} aria-label={m.expandAll}
            onClick={() => setOpened(prev => prev.size > 1 ? new Set(["g:nodes"]) : new Set(vis.flatMap(v => v.node.level === 1 ? [v.node.id, ...v.node.children.filter(c => c.children.length).map(c => c.id)] : [])))}>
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
            {picked.children.length > 0 && picked.level > 0 && (
              <button className="text-btn mesh-expand" onClick={() => toggle(picked.id)}>
                {opened.has(picked.id) ? m.collapse : m.expand(picked.children.length)}
              </button>
            )}
            {picked.jump && <button className="btn mesh-go" onClick={() => onJump(picked.jump!)}>{picked.jumpLabel ?? m.openTab} →</button>}
          </aside>
        )}
      </div>
    </section>
  );
}

function MeshNodeView({ node: n, x, y, right, ray, open, selected, dim, onGrab, onSelect, onToggle, onHover }: {
  node: MNode; x: number; y: number; right: boolean; ray: number; open: boolean; selected: boolean; dim: boolean;
  onGrab: (e: ReactPointerEvent) => void; onSelect: () => void; onToggle: () => void; onHover: (on: boolean) => void;
}) {
  const size = sizeOf(n);
  const leaf = n.level >= 3;
  const Glyph = n.icon;
  const cls = `mesh-node l${n.level} ${n.state}${n.busy ? " busy" : ""}${selected ? " selected" : ""}${dim ? " dim" : ""}`;
  const toggleAt = { x: size * 0.72 + 4, y: -size * 0.72 - 4 };
  return (
    <g className={cls} transform={`translate(${x},${y})`} onPointerDown={onGrab}
      onClick={e => { e.stopPropagation(); onSelect(); }} onPointerEnter={() => onHover(true)} onPointerLeave={() => onHover(false)}>
      <circle r={Math.max(size + 8, 14)} className="mesh-hit" />
      {n.level === 0 && <circle r={size + 9} className="mesh-core-ring" />}
      {n.busy && <circle r={size + 5} className="mesh-busy" />}
      <circle r={size} className="mesh-disc" />
      {Glyph && !leaf && <Glyph x={-size * 0.5} y={-size * 0.5} width={size} height={size} className="mesh-glyph" weight={n.level === 0 ? "fill" : "regular"} />}
      {n.state === "alert" && !leaf && <circle r="4" cx={-size * 0.72} cy={-size * 0.72} className="mesh-alert" />}
      {leaf ? (
        // Leaf labels run along the ray from their parent, flipped on the left so they never read upside down.
        <text className="mesh-leaf-label" x={right ? size + 6 : -(size + 6)} dy="0.33em" textAnchor={right ? "start" : "end"}
          transform={`rotate(${((right ? ray : ray + Math.PI) * 180) / Math.PI})`}>
          {n.label.length > 24 ? n.label.slice(0, 23) + "…" : n.label}
        </text>
      ) : (
        <g className="mesh-label">
          <text y={size + 16} textAnchor="middle" className="mesh-title">{n.label.length > 13 ? n.label.slice(0, 12) + "…" : n.label}</text>
          {(n.sub || (n.count !== undefined && n.level > 0)) && (
            <text y={size + 29} textAnchor="middle" className="mesh-sub">{[n.count !== undefined && n.level > 0 ? String(n.count) : null, n.sub].filter(Boolean).join(" · ")}</text>
          )}
        </g>
      )}
      {n.level > 0 && n.children.length > 0 && (
        <g className="mesh-toggle" transform={`translate(${toggleAt.x},${toggleAt.y})`} onPointerDown={e => e.stopPropagation()}
          onClick={e => { e.stopPropagation(); onToggle(); }}>
          <circle r="11" className="mesh-hit" />
          <circle r="7.5" />
          <path d={open ? "M-3.5,0 H3.5" : "M-3.5,0 H3.5 M0,-3.5 V3.5"} />
        </g>
      )}
    </g>
  );
}

// A pulse is one thing travelling along the tree: a message coming in, a task going out.
type Pulse = { path: string[]; born: number };
const HOP_MS = 360;

// Turns live events into pulses. History present at mount is ignored; only what happens while you watch moves.
function usePulses(root: MNode, events: { tasks: Task[]; timeline: TimelineItem[]; notifications: Notification[] }, shown: Set<string>, onArrive: (id: string) => void) {
  const pulses = useRef<Pulse[]>([]);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const frame = useRef(0);
  const arrive = useRef(onArrive);
  arrive.current = onArrive;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const linger = useRef(0);
  const parents = useMemo(() => {
    const map = new Map<string, string>();
    const walk = (n: MNode) => { for (const c of n.children) { map.set(c.id, n.id); walk(c); } };
    walk(root);
    return map;
  }, [root]);
  const ids = useMemo(() => { const set: string[] = []; const walk = (n: MNode) => { set.push(n.id); n.children.forEach(walk); }; walk(root); return set; }, [root]);
  const lineTo = (id: string) => { const path = [id]; for (let p = parents.get(id); p; p = parents.get(p)) path.unshift(p); return path; };
  const send = (target: string | undefined, inward: boolean) => {
    if (!target || !parents.has(target)) return;
    // Data for a folded branch stops at the deepest node you can see.
    const path = lineTo(target).filter(id => shownRef.current.has(id));
    if (path.length < 2) return;
    pulses.current.push({ path: inward ? path.reverse() : path, born: performance.now() });
    if (frame.current) return;
    const tick = (now: number) => {
      pulses.current = pulses.current.filter(p => {
        const done = now - p.born > (p.path.length - 1) * HOP_MS;
        if (done) { arrive.current(p.path[p.path.length - 1]!); linger.current = now + 900; }
        return !done;
      });
      redraw();
      frame.current = pulses.current.length || now < linger.current ? requestAnimationFrame(tick) : 0;
    };
    frame.current = requestAnimationFrame(tick);
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const channelOf = (source?: string) => {
    const key = source?.replace(/^user-/, "");
    if (!key) return undefined;
    return key === "web" ? "channel:web" : ids.find(id => id.startsWith("channel:") && id.includes(key));
  };
  const lastChannel = useRef<string | undefined>("channel:web");
  const seenItems = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!seenItems.current) { seenItems.current = new Set(events.timeline.map(i => i.id)); return; }
    for (const item of events.timeline) {
      if (seenItems.current.has(item.id)) continue;
      seenItems.current.add(item.id);
      if (item.kind === "user") { lastChannel.current = channelOf(item.source) ?? "channel:web"; send(lastChannel.current, true); }
      else if (item.kind === "assistant") send(lastChannel.current, false);
      else if (item.kind === "message") send(channelOf(item.source) ?? lastChannel.current, false);
      else if (item.kind === "tool" && item.tool) send(ids.find(id => id.startsWith("tool:") && id.endsWith(`:${item.tool}`)) ?? "g:tools", false);
    }
  }, [events.timeline]);
  const seenTasks = useRef<Map<string, Task["status"]> | null>(null);
  useEffect(() => {
    const nodeOf = (task: Task) => ids.find(id => id === `node:${task.runner?.node}`) ?? (task.runner ? "g:nodes" : undefined);
    if (!seenTasks.current) { seenTasks.current = new Map(events.tasks.map(t => [t.taskId, t.status])); return; }
    for (const task of events.tasks) {
      const before = seenTasks.current.get(task.taskId);
      seenTasks.current.set(task.taskId, task.status);
      if (before === task.status) continue;
      const live = task.status === "running" || task.status === "queued";
      if (!before && live) { send(`task:${task.taskId}`, false); send(nodeOf(task), false); }
      else if (before && !live) send(nodeOf(task) ?? "g:tasks", true);
    }
  }, [events.tasks]);
  const seenNotes = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!seenNotes.current) { seenNotes.current = new Set(events.notifications.map(n => n.id)); return; }
    for (const note of events.notifications) {
      if (seenNotes.current.has(note.id)) continue;
      seenNotes.current.add(note.id);
      send(ids.find(id => id.startsWith("source:") && id.includes(note.source)) ?? channelOf(note.channel) ?? "g:sources", true);
    }
  }, [events.notifications]);
  return pulses.current;
}

type View = { x: number; y: number; k: number };
function zoomAt(v: View, factor: number, el: HTMLElement | null, cx?: number, cy?: number): View {
  const rect = el?.getBoundingClientRect();
  const px = cx ?? (rect ? rect.width / 2 : 0), py = cy ?? (rect ? rect.height / 2 : 0);
  const k = Math.min(3, Math.max(0.15, v.k * factor));
  const f = k / v.k;
  return { k, x: px - (px - v.x) * f, y: py - (py - v.y) * f };
}

function usePanZoom(bodies: Map<string, Body>, vis: Vis[]) {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  // Until the user pans or zooms, the map keeps itself in view as it grows and shrinks.
  const manual = useRef(false);
  const glide = useRef(0);
  const animateTo = (target: View) => {
    cancelAnimationFrame(glide.current);
    const from = viewRef.current, start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 420), e = 1 - Math.pow(1 - t, 3);
      setView({ x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e });
      if (t < 1) glide.current = requestAnimationFrame(tick);
    };
    glide.current = requestAnimationFrame(tick);
  };
  const fit = (smooth = false) => {
    const el = ref.current;
    if (!el) return;
    manual.current = false;
    const { width, height } = el.getBoundingClientRect();
    let x0 = -100, x1 = 100, y0 = -100, y1 = 100;
    for (const v of vis) {
      const b = bodies.get(v.node.id);
      if (!b) continue;
      const room = v.node.level >= 3 ? roomOf(v.node) * 2 : roomOf(v.node);
      x0 = Math.min(x0, b.x - room); x1 = Math.max(x1, b.x + room);
      y0 = Math.min(y0, b.y - room * (v.node.level >= 3 ? 0.4 : 1)); y1 = Math.max(y1, b.y + room);
    }
    const top = 96, side = width < 720 ? 16 : 40;
    const k = Math.min(1.2, Math.max(0.2, Math.min((width - side * 2) / (x1 - x0), (height - top - 72) / (y1 - y0))));
    const target = { k, x: width / 2 - ((x0 + x1) / 2) * k, y: top + (height - top - 56) / 2 - ((y0 + y1) / 2) * k };
    if (smooth) animateTo(target); else setView(target);
  };
  useEffect(() => { fit(); }, []);
  const toWorld = (cx: number, cy: number) => {
    const rect = ref.current!.getBoundingClientRect(), v = viewRef.current;
    return { x: (cx - rect.left - v.x) / v.k, y: (cy - rect.top - v.y) / v.k };
  };
  const reveal = (x: number, y: number) => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const v = viewRef.current;
    const sx = v.x + x * v.k, sy = v.y + y * v.k;
    if (width < 720) { if (sy > height * 0.4) { manual.current = true; animateTo({ ...v, y: v.y + height * 0.32 - sy }); } return; }
    const limit = width - 360;
    const dy = sy < 100 ? 100 - sy : sy > height - 60 ? height - 60 - sy : 0;
    if (sx > limit || dy) { manual.current = true; animateTo({ ...v, x: v.x + Math.min(0, limit - sx), y: v.y + dy }); }
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      manual.current = true;
      cancelAnimationFrame(glide.current);
      const rect = el.getBoundingClientRect();
      setView(v => zoomAt(v, Math.exp(-e.deltaY * 0.0015), el, e.clientX - rect.left, e.clientY - rect.top));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    const resize = new ResizeObserver(() => { if (!manual.current) fit(); });
    resize.observe(el);
    return () => { el.removeEventListener("wheel", wheel); resize.disconnect(); };
  }, [vis]);
  // Touch: one finger pans, two fingers pinch around their midpoint and pan with it. Touches are tracked in the capture
  // phase so a pinch still works when a finger lands on a node, whose own drag stops the event from bubbling.
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; mx: number; my: number } | null>(null);
  const pinchState = () => {
    const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
    const rect = ref.current!.getBoundingClientRect();
    return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2 - rect.left, my: (a.y + b.y) / 2 - rect.top };
  };
  const release = (e: ReactPointerEvent) => {
    touches.current.delete(e.pointerId);
    // Lifting a finger ends the pinch; the click that follows must not select anything.
    if (pinch.current && touches.current.size < 2) { pinch.current = null; suppressClick(); }
  };
  const handlers = {
    onPointerDownCapture: (e: ReactPointerEvent) => {
      if (e.pointerType !== "touch") return;
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.current.size !== 2) return;
      cancelAnimationFrame(glide.current);
      drag.current = null;
      manual.current = true;
      pinch.current = pinchState();
    },
    onPointerMoveCapture: (e: ReactPointerEvent) => {
      if (!touches.current.has(e.pointerId)) return;
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const p = pinch.current;
      if (!p || touches.current.size !== 2) return;
      const next = pinchState();
      pinch.current = next;
      setView(v => {
        const zoomed = zoomAt(v, next.dist / p.dist, ref.current, next.mx, next.my);
        return { ...zoomed, x: zoomed.x + next.mx - p.mx, y: zoomed.y + next.my - p.my };
      });
    },
    onPointerUpCapture: release,
    onPointerCancelCapture: release,
    onPointerDown: (e: ReactPointerEvent) => {
      cancelAnimationFrame(glide.current);
      if (pinch.current) return;
      drag.current = { x: e.clientX, y: e.clientY, vx: viewRef.current.x, vy: viewRef.current.y, moved: false };
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const d = drag.current;
      if (!d || pinch.current) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      if (!d.moved) { d.moved = true; manual.current = true; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }
      setView(v => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
    },
    onPointerUp: () => { const d = drag.current; drag.current = null; if (d?.moved) suppressClick(); },
    onPointerCancel: () => { drag.current = null; },
  };
  const pinching = () => pinch.current !== null;
  const zoom = (factor: number) => { manual.current = true; animateTo(zoomAt(viewRef.current, factor, ref.current)); };
  return { ref, view, zoom, fit, reveal, toWorld, handlers, manual, pinching };
}

// A drag ends with a click on whatever is under the pointer; swallow that one.
function suppressClick() {
  const stop = (e: MouseEvent) => { e.stopPropagation(); e.preventDefault(); };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}
