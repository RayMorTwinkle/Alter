import { randomUUID } from "node:crypto";
import { hostCapabilities, type HostErrorCode, type HostCapability, type HostDeclaration, type NodePluginReport } from "@alter/node-protocol";
import type { NodeBinding } from "./node-bindings.ts";
import { conversationDoc, ROOT_CONVERSATION_ID, type Tx } from "./runtime.ts";

export type SpeechCapability = Extract<HostCapability, `speech.${string}`>;
export const meteredCapabilities = new Set<HostCapability>(["model", "sync", "speech.asr", "speech.tts"]);

type Decision = { pluginId: string; capability: HostCapability; granted: boolean };
type Entry = {
  id: number; at: number; pluginId: string; capability: HostCapability; nodeId: string | null;
  callId?: string; thread?: string; errorCode?: HostErrorCode;
  usage?: { date: string; usedCalls: number; usedTokens: number; dailyCallLimit: number; dailyTokenLimit: number };
  result: "grant" | "revoke" | "allow" | "deny"; reason: string | null;
};
type State = { sequence: number; decisions: Decision[]; entries: Entry[] };
const Grants = conversationDoc<State>("host-grants", () => ({ sequence: 0, decisions: [], entries: [] }));
const state = (tx: Tx) => tx.doc(Grants, ROOT_CONVERSATION_ID);
export type GrantReport = Pick<NodePluginReport, "id" | "name" | "enabled" | "hostCapabilities" | "streams">;
export type Applicant = { defaultGrants?: HostCapability[]; id: string; name: string; enabled: boolean; declarations: HostDeclaration[]; nodeId: string | null };

export function nodeApplicant(nodeId: string, plugin: GrantReport, binding?: NodeBinding): Applicant {
  const { id, name, enabled } = plugin;
  const declarations = [...(binding?.hostCapabilities ?? plugin.hostCapabilities ?? [])];
  if (!binding && plugin.streams?.length && !declarations.some(d => d.capability === "stream"))
    declarations.push({ capability: "stream", purpose: "连接节点声明的媒体流" });
  return { id, name, enabled, defaultGrants: binding?.defaultGrants, declarations: declarations.filter(d => hostCapabilities.includes(d.capability)), nodeId };
}

function record(doc: State, at: number, pluginId: string, capability: HostCapability, nodeId: string | null,
  result: Entry["result"], reason: string | null) {
  doc.entries.push({ id: ++doc.sequence, at, pluginId, capability, nodeId, result, reason });
  if (doc.entries.length > 2000) doc.entries.splice(0, doc.entries.length - 2000);
}

function decision(doc: State, id: string, cap: HostCapability) {
  return doc.decisions.find(d => d.pluginId === id && d.capability === cap);
}

export async function initializeGrants(tx: Tx, applicants: Applicant[], at: number) {
  const doc = await state(tx);
  for (const p of applicants) {
    if (!p.enabled) continue;
    const defaults = p.defaultGrants;
    for (const { capability } of p.declarations) {
      if (capability === "sync" || decision(doc, p.id, capability)) continue;
      if (!defaults?.includes(capability)) continue;
      doc.decisions.push({ pluginId: p.id, capability, granted: true });
      record(doc, at, p.id, capability, p.nodeId, "grant", "default");
    }
  }
}

export async function listGrants(tx: Tx, applicants: Applicant[]) {
  const doc = await state(tx);
  const plugins = new Map<string, { pluginId: string; name: string; enabled: boolean;
    hostCapabilities: (HostDeclaration & { granted: boolean })[] }>();
  for (const p of applicants) {
    if (!p.declarations.length) continue;
    const row = plugins.get(p.id) ?? { pluginId: p.id, name: p.name, enabled: false, hostCapabilities: [] };
    row.enabled ||= p.enabled;
    for (const { capability, purpose } of p.declarations) {
      if (row.hostCapabilities.some(d => d.capability === capability)) continue;
      row.hostCapabilities.push({ capability, purpose, granted: decision(doc, p.id, capability)?.granted === true });
    }
    plugins.set(p.id, row);
  }
  return [...plugins.values()];
}

export async function setGrant(tx: Tx, applicants: Applicant[], pluginId: string, capability: string, granted: boolean, at: number) {
  const declaration = applicants.flatMap(p => p.id === pluginId ? p.declarations : []).find(d => d.capability === capability);
  if (!declaration) return false;
  const doc = await state(tx);
  const cap = declaration.capability;
  const current = decision(doc, pluginId, cap);
  if (current?.granted !== granted) {
    if (current) current.granted = granted;
    else doc.decisions.push({ pluginId, capability: cap, granted });
    record(doc, at, pluginId, cap, null, granted ? "grant" : "revoke", "manual");
  }
  return true;
}

export async function forgetGrants(tx: Tx, id: string, at: number) {
  const doc = await state(tx);
  for (const d of doc.decisions) {
    if (hostCapabilities.includes(d.capability) && d.pluginId === id && d.granted) record(doc, at, id, d.capability, null, "revoke", "uninstall");
  }
  doc.decisions = doc.decisions.filter(d => d.pluginId !== id);
}

function denial(doc: State, id: string, cap: HostCapability, applicant?: Applicant) {
  return !applicant?.enabled ? "plugin_disabled" :
    !applicant.declarations.some(d => d.capability === cap) ? "undeclared" :
    !decision(doc, id, cap)?.granted ? "not_granted" : null;
}

// Uploads and job polls run every few seconds and their outcome is visible in the records themselves,
// so only a new refusal reaches the ledger. Logging each call would push out the metered ones.
export async function checkStorage(tx: Tx, pluginId: string, capability: "records" | "schedule", nodeId: string | null,
  at: number, applicant?: Applicant) {
  const doc = await state(tx);
  const reason = denial(doc, pluginId, capability, applicant);
  if (!reason) return null;
  const last = doc.entries.findLast(e => e.pluginId === pluginId && e.capability === capability);
  if (last?.result !== "deny" || last.reason !== reason || last.nodeId !== nodeId) {
    record(doc, at, pluginId, capability, nodeId, "deny", reason);
    doc.entries.at(-1)!.errorCode = denialCode(reason);
  }
  return reason;
}

export async function checkGrant(tx: Tx, pluginId: string, capability: HostCapability, nodeId: string | null,
  at: number, applicant?: Applicant, unavailable?: string, usage?: Entry["usage"], callId: string = randomUUID(), thread?: string) {
  const doc = await state(tx);
  const reason = denial(doc, pluginId, capability, applicant) ?? unavailable ?? null;
  record(doc, at, pluginId, capability, nodeId, reason ? "deny" : "allow", reason);
  const entry = doc.entries.at(-1)!;
  entry.callId = callId;
  if (thread) entry.thread = thread;
  if (reason) entry.errorCode = denialCode(reason);
  if (usage) entry.usage = { ...usage, usedCalls: usage.usedCalls + (reason ? 0 : 1) };
  return reason;
}

export async function grantLedger(tx: Tx, before: number, limit: number, thread?: string) {
  const { entries } = await state(tx);
  const items: Entry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (!hostCapabilities.includes(entry.capability) || entry.id >= before || thread && entry.thread !== thread) continue;
    if (items.length === limit) return { items, nextBefore: items.at(-1)!.id };
    items.push({ ...entry, ...(entry.usage && { usage: { ...entry.usage } }) });
  }
  return { items, nextBefore: null };
}

export function denialCode(reason: string): HostErrorCode {
  if (reason === "quota_exceeded" || reason === "storage_exceeded") return "quota";
  if (["not_granted", "plugin_disabled", "undeclared"].includes(reason)) return "revoked";
  return "unavailable";
}

export async function failGrant(tx: Tx, callId: string, code: HostErrorCode) {
  const row = (await state(tx)).entries.findLast(e => e.callId === callId);
  if (row) row.errorCode = code;
}
