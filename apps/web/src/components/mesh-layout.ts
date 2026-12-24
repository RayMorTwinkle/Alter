import type { Icon } from "@phosphor-icons/react";
import { useEffect, useReducer, useRef, type ReactNode } from "react";
import type { CatalogItem } from "../types.ts";

// Layout is a small spring simulation: children hang off their parent like balloons and push each other aside.

export type MeshJump = {
  tab?: "plugins" | "channels" | "sources" | "tools" | "skills";
  plugin?: string;
  node?: string;
  settings?: "models" | "safety" | "proactive" | "usage" | "general";
  task?: string;
  view?: "tasks";
};
export type State = "on" | "off" | "alert";
export type Fact = [string, ReactNode];
export type MNode = {
  id: string; label: string; sub?: string; level: number; icon?: Icon; state: State; count?: number;
  children: MNode[]; kind: string; facts: Fact[]; text?: string; jump?: MeshJump; jumpLabel?: string; busy?: boolean; cat?: string;
};
export type Vis = { node: MNode; parent?: MNode; open: boolean };
export type Body = { x: number; y: number; vx: number; vy: number; held?: boolean };

export const SIZE = [38, 24, 15, 5];
export const REST = [0, 150, 96, 62];
export const sizeOf = (n: MNode) => SIZE[Math.min(n.level, 3)]!;
// Room a node needs, label included; leaves carry their label beside them.
export const roomOf = (n: MNode) => n.level === 0 ? 72 : n.level === 1 ? 50 : n.level === 2 ? 38 : 10 + Math.min(68, n.label.length * 3.6);

export function visibleOf(root: MNode, opened: Set<string>) {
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
export const coreCat = (name: string) =>
  /^(dispatch_task|task_|finish$|sleep$)/.test(name) ? "1task" : /^node_/.test(name) ? "2node" : /^memory_/.test(name) ? "3memory"
    : /^(schedule_|watch)/.test(name) ? "4time" : /^(enable_tool|read_skill|brain_bash)/.test(name) ? "5ability" : "6talk";
export const isLeaf = (v: Vis) => v.node.level >= 3 && !v.open;
export const catOf = (n: MNode) => n.cat ?? n.kind;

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

export function step(all: Vis[], bodies: Map<string, Body>, heat = 1) {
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
export function useSimulation(vis: Vis[]) {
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
      map.set(v.node.id, {
        x: p.x + Math.cos(angle) * out, y: p.y + Math.sin(angle) * out,
        vx: Math.cos(angle) * (first ? 0 : 4 + (i % 3)), vy: Math.sin(angle) * (first ? 0 : 4 + (i % 3)),
      });
    });
    // The first layout settles before it is drawn; later changes animate.
    if (first) for (let i = 0; i < 600 && step(vis, map) > 0.05; i++) { /* settle */ }
    kick();
  }, [vis]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  return { bodies: bodies.current, kick, onSettled: (fn: () => void) => { settled.current = fn; } };
}

export const stateOf = (ok: boolean, alert = false): State => alert ? "alert" : ok ? "on" : "off";
export const catalogState = (item: CatalogItem): State => item.state === "error" ? "alert" : item.enabled && item.state !== "off" ? "on" : "off";
