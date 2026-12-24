import { permitsBorrow, serviceTimeoutMaxMs, validHostDeclarations, type HostDeclaration } from "@alter/core";
import { isIP } from "node:net";
import { toolArgumentError } from "@alter/core/tool-validation";

import { selectorIssue } from "@alter/plugin-sdk";
import type { Manifest as Declaration, Schema, Effect, ToolSet } from "@alter/plugin-sdk";
export type { Schema, Effect };
export type Manifest = Declaration & { defaultGrants?: NonNullable<Declaration["hostCapabilities"]>[number]["capability"][] } & Required<Pick<Declaration, "resources">>;
// A tool may wait for one full-length node operation and still report its outcome.
const toolTimeoutMaxMs = serviceTimeoutMaxMs + 120_000;
export class PluginError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new PluginError(message);
}
export const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export function fields(v: unknown, names: string): asserts v is Record<string, unknown> {
  const allowed = names ? names.split(" ") : [];
  check(record(v) && Object.keys(v).every(k => allowed.includes(k)), "Invalid object or unknown field");
}
function label(v: unknown): asserts v is string {
  check(typeof v === "string" && v.trim() && v.length <= 2048, "Expected nonempty text");
}
function identifier(v: unknown): asserts v is string {
  check(typeof v === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(v) && !Object.hasOwn(Object.prototype, v), "Invalid identifier");
}
function bounded(v: unknown, min: number, max: number) {
  check(typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max, 'Expected integer in range ' + min + '–' + max);
}
function array(v: unknown, verify: (item: unknown) => void, key?: (item: unknown) => unknown) {
  check(Array.isArray(v) && v.length <= 128, "Invalid list");
  v.forEach(verify);
  if (key) check(new Set(v.map(key)).size === v.length, "Duplicate entry");
}
const self = (v: unknown) => v;
const nameOf = (v: unknown) => (v as { name: string }).name;
const effects: Effect[] = ["read", "write", "irreversible"];
function schema(s: unknown, depth = 0) {
  check(depth <= 12 && record(s), "Invalid schema depth or type");
  if ("anyOf" in s) {
    fields(s,"anyOf");
    check(Array.isArray(s.anyOf) && s.anyOf.length > 0 && s.anyOf.length <= 8, "Invalid union");
    for (const entry of s.anyOf) schema(entry,depth+1);
    return;
  }
  const base = "type description enum maxLength minLength minimum maximum minItems uniqueItems";
  for (const key of ["maxLength", "minLength", "minimum", "maximum", "minItems"]) {
    if (key in s) check(Number.isSafeInteger(s[key]), "Invalid schema constraint");
  }
  if ("uniqueItems" in s) check(typeof s.uniqueItems === "boolean", "Invalid uniqueItems");
  fields(s, base + (s.type === "object" ? " properties required additionalProperties" : s.type === "array" ? " items" : ""));
  check((!s.type && Array.isArray(s.enum)) || ["object", "array", "string", "number", "integer", "boolean", "null"].includes(typeof s.type === "string" ? s.type : ""), "Invalid schema type");
  if ("description" in s) label(s.description);
  if ("enum" in s) {
    check(Array.isArray(s.enum) && s.enum.length > 0, "Empty schema enum");
    array(s.enum, v => check(v === null || ["number", "string", "boolean"].includes(typeof v), "Invalid enum"), self);
  }
  if ("properties" in s) {
    check(record(s.properties) && Object.keys(s.properties).length <= 128, "Invalid properties");
    for (const [k, v] of Object.entries(s.properties)) {
      check(!Object.hasOwn(Object.prototype, k) && k !== "prototype", "Invalid property name");
      schema(v, depth + 1);
    }
  }
  if ("required" in s) array(s.required, label, self);
  if ("additionalProperties" in s) check(typeof s.additionalProperties === "boolean", "Invalid additionalProperties");
  if ("items" in s) schema(s.items, depth + 1);
}

export function validateToolInput(tool: Manifest["tools"][number], value: unknown) {
  const rule = tool.requireAny;
  const issue = toolArgumentError(tool.inputSchema, value) ??
    (tool.selector && record(value) ? selectorIssue(tool.selector,value) : undefined) ??
    (rule && record(value) && !rule.keys.some(k => Object.hasOwn(value, k)) ? rule.message : undefined);
  if (issue) throw new PluginError("Invalid arguments for tool " + JSON.stringify(tool.name) + ": " + issue);
}

// Output schemas keep their declared semantics. Unlike calls, outputs can carry
// undeclared properties unless their manifest explicitly closes the object.
export function matches(s: Schema, value: unknown): boolean {
  if ("anyOf" in s && Array.isArray(s.anyOf)) return s.anyOf.some(t => matches(t,value));
  if (s.enum && !s.enum.some(v => v === value)) return false;
  if (!s.type && s.enum) return true;
  if (s.type === "object") return record(value) && (s.required ?? []).every(k => Object.hasOwn(value, k)) &&
    Object.entries(value).every(([k, v]) => s.properties && Object.hasOwn(s.properties, k) ? matches(s.properties[k]!, v) : s.additionalProperties !== false);
  if (s.type === "array") return Array.isArray(value) && (!s.items || value.every(v => matches(s.items!, v)));
  if (s.type === "integer") return Number.isSafeInteger(value);
  if (s.type === "number") return Number.isFinite(value);
  return s.type === "null" ? value === null : typeof value === s.type;
}

export function parseManifest(v: unknown, origin: "builtin" | "worker" = "worker"): Manifest {
  fields(v, "apiVersion id version name description tools sources network requires secrets borrows resources hostCapabilities brain node web tasks records order settings skills command summary describe agenda dynamicSources eventSources watchSource ownMessages fileDelivery attachments channel guide statusHint dynamicTools taskEnd" + (origin === "builtin" ? " defaultGrants" : ""));
  if ("hostCapabilities" in v) check(validHostDeclarations(v.hostCapabilities), "Invalid hostCapabilities");
  check(v.apiVersion === 1, "Unsupported apiVersion");
  check(typeof v.id === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(v.id) && !Object.hasOwn(Object.prototype, v.id), "Invalid plugin id");
  fields(v.brain, "entry");
  check(typeof v.brain.entry === "string" && /^\.\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(mjs|ts)$/.test(v.brain.entry) &&
    (origin === "builtin" || v.brain.entry.endsWith(".mjs")), "Invalid Brain entry");
  v = { tools: [], sources: [], secrets: [], borrows: [], ...(origin === "builtin" ? {
    resources: { memoryMB: 128, timeoutMs: 30000, storageKB: 1024 } } : {}), ...v };
  check(record(v), "Invalid manifest");
  validateExtensions(v);
  {
    for (const name of ["channel","guide","describe","agenda","dynamicSources","watchSource","ownMessages","fileDelivery","attachments","taskEnd"]) if (name in v) check(v[name] === true, "Invalid declaration");
    if ("dynamicTools" in v) {
      fields(v.dynamicTools, "effect");
      check(effects.includes(v.dynamicTools.effect as Effect), "Unsupported effect");
      check(Array.isArray(v.tools) && !v.tools.length, "A plugin declares either tools or dynamicTools");
    }
    if ("order" in v) bounded(v.order, 0, 128);
    if ("summary" in v) label(v.summary);
    if ("eventSources" in v) {
      const owner = origin === "builtin" ? v.id : "ext-" + v.id;
      array(v.eventSources, s => check(typeof s === "string" && (s === owner || s.startsWith(owner + ":")) &&
        /^[a-z0-9_-]+(:[a-z0-9_-]+)?$/.test(s), "Event source must belong to this plugin"), self);
    }
    if (v.watchSource) check(Array.isArray(v.eventSources) && v.eventSources.includes(origin === "builtin" ? v.id : "ext-" + v.id), "Missing watch source");
    if ("settings" in v) array(v.settings, f => {
      fields(f, "key label type required help options default");
      check(typeof f.key === "string" && /^[A-Z][A-Z0-9_]+$/.test(f.key), "Invalid setting key");
      label(f.label); label(f.help);
      check(typeof f.type === "string" && ["text", "secret", "toggle", "select"].includes(f.type) && typeof f.required === "boolean", "Invalid field");
      if (f.type === "select") array(f.options, label, self);
      else check(!("options" in f), "Unexpected options");
      if ("default" in f) check(f.type !== "secret" && typeof f.default === (f.type === "toggle" ? "boolean" : "string") &&
        (f.type !== "select" || (f.options as string[]).includes(String(f.default))), "Invalid default");
    }, f => (f as { key: string }).key);
    if ("skills" in v) array(v.skills, n => check(typeof n === "string" && /^[a-z0-9_-]+$/.test(n), "Invalid skill"), self);
    if ("command" in v) {
      const c = v.command;
      fields(c, "name description examples"); identifier(c.name); label(c.description);
      if ("examples" in c) check(record(c.examples) && Object.values(c.examples).every(record), "Invalid examples");
    }
  }
  if ("tasks" in v) array(v.tasks, task => {
    fields(task, "name everyMs"); identifier(task.name);
    if ("everyMs" in task) bounded(task.everyMs, 1000, 2_147_483_647);
  }, nameOf);
  if ("records" in v) array(v.records, r => {
    fields(r, "kind name statuses fields"); identifier(r.kind); label(r.name);
    array(r.statuses, s => { fields(s, "name label failed"); identifier(s.name); label(s.label);
      check(!("failed" in s) || typeof s.failed === "boolean", "Invalid record status"); }, nameOf);
    array(r.fields, f => { fields(f, "name label"); identifier(f.name); label(f.label); }, nameOf);
  }, r => (r as { kind: string }).kind);
  if ("defaultGrants" in v) {
    const declared = (v.hostCapabilities ?? []) as HostDeclaration[];
    array(v.defaultGrants, cap => check(cap !== "sync" && declared.some(d => d.capability === cap), "Invalid default grant"), self);
  }
  if ("statusHint" in v) label(v.statusHint);
  label(v.version); label(v.name); label(v.description);
  array(v.tools, t => {
    fields(t, "name description effect inputSchema outputSchema replay timeoutMs requireAny selector");
    if ("timeoutMs" in t) bounded(t.timeoutMs, 1, toolTimeoutMaxMs);
    if ("selector" in t) {
      fields(t.selector,"keys discriminator"); array(t.selector.keys,label,self); label(t.selector.discriminator);
      const props = record(t.inputSchema) && t.inputSchema.properties;
      check(!t.requireAny && record(props) && Array.isArray(t.selector.keys) && t.selector.keys.length >= 2 &&
        [...t.selector.keys,t.selector.discriminator].every(k=>Object.hasOwn(props,k)),"Invalid selector");
    }
    if ("requireAny" in t) {
      fields(t.requireAny, "keys message"); label(t.requireAny.message); array(t.requireAny.keys, label, self);
      const props = record(t.inputSchema) && t.inputSchema.properties;
      check(record(props) && Array.isArray(t.requireAny.keys) && t.requireAny.keys.length &&
        t.requireAny.keys.every(k => Object.hasOwn(props, k)), "Invalid required alternatives");
    }
    if ("replay" in t) check(t.replay === "safe", "Invalid replay");
    identifier(t.name); label(t.description); check(effects.includes(t.effect as Effect), "Unsupported effect");
    schema(t.inputSchema, 0); check(record(t.inputSchema) && t.inputSchema.type === "object", "Expected object input schema");
    if ("outputSchema" in t) schema(t.outputSchema);
  }, nameOf);
  array(v.sources, s => { fields(s, "name minIntervalSeconds"); identifier(s.name); bounded(s.minIntervalSeconds, 1, 2_147_483); }, nameOf);
  if ("requires" in v) array(v.requires, label, self);
  if ("network" in v) array(v.network, r => {
    fields(r, "host methods pathPrefixes");
    check(typeof r.host === "string" && r.host.length <= 253 && (r.host.split(".").every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) || r.host.startsWith("[") && r.host.endsWith("]") && isIP(r.host.slice(1, -1)) === 6), "Invalid exact host");
    array(r.methods, m => check(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(typeof m === "string" ? m : ""), "Invalid method"), self);
    array(r.pathPrefixes, p => check(typeof p === "string" && /^\/[\w./~-]*$/.test(p) && !p.split("/").some(k => k === "." || k === ".."), "Invalid path prefix"), self);
    check((r.methods as unknown[]).length && (r.pathPrefixes as unknown[]).length, "Empty network rule");
  });
  array(v.secrets, s => { fields(s, "name purpose"); identifier(s.name); label(s.purpose); }, nameOf);
  array(v.borrows, n => check(typeof n === "string" && /^[a-z][a-z0-9_-]{0,95}$/.test(n), "Invalid borrowed tool"), self);
  fields(v.resources, "memoryMB timeoutMs storageKB");
  bounded(v.resources.memoryMB, 32, 1024); bounded(v.resources.timeoutMs, 1, 300_000); bounded(v.resources.storageKB, 0, 16384);
  const m = v as Manifest;
  if (m.guide) check(m.web?.some(r => r.setup && r.path === "/guide" && r.method === "GET"),"Missing guide route");
  check(m.channel || m.eventSources?.length || m.fileDelivery || m.ownMessages || m.dynamicSources || m.agenda || m.settings?.length || m.skills?.length || m.tasks?.length || m.sources.length || m.tools.length || m.dynamicTools || m.node?.routes?.length || m.node?.sources?.length ||
    m.node?.streams?.length || m.node?.tools?.length || m.node?.service?.length || m.web?.length, "Empty plugin declaration");
  return m;
}

const jsonSize = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
/** Check what `listTools` returned. Nodes are those running this plugin's node half. */
export function parseToolSets(value: unknown, m: Manifest, nodes: readonly { id: string }[]): ToolSet[] {
  const management = new Map<string, boolean>();
  array(value, set => {
    fields(set, "node revision tools");
    check(set.node === null || nodes.some(n => n.id === set.node), "Tools offered for an unknown node");
    check(set.node === null ? set.revision === undefined : typeof set.revision === "string", "Tools of a node need its revision");
    array(set.tools, t => {
      fields(t, "name description effect inputSchema replay timeoutMs readWhen management");
      identifier(t.name); label(t.description);
      check(effects.includes(t.effect as Effect) && permitsBorrow(m.dynamicTools!.effect, t.effect as Effect), "Tool exceeds the approved effect");
      if ("replay" in t) check(t.replay === "safe", "Invalid replay");
      if ("timeoutMs" in t) bounded(t.timeoutMs, 1, toolTimeoutMaxMs);
      if ("management" in t) check(t.management === true && set.node !== null, "Invalid management tool");
      check((management.get(t.name) ?? !!t.management) === !!t.management, "Management differs between nodes");
      management.set(t.name, !!t.management);
      if ("readWhen" in t) check(record(t.readWhen) && Object.keys(t.readWhen).length && Object.values(t.readWhen).every(v =>
        Array.isArray(v) && v.length && v.every(x => ["string", "number", "boolean"].includes(typeof x))), "Invalid readWhen");
      const s = t.inputSchema;
      check(record(s) && s.type === "object" && jsonSize(s) <= 65_536 &&
        (s.properties === undefined || record(s.properties) && !Object.hasOwn(s.properties, "node")), "Invalid tool input schema");
      try { toolArgumentError(s, {}); }
      catch { throw new PluginError("Invalid tool input schema"); }
    }, nameOf);
  }, set => (set as { node: unknown }).node);
  check(jsonSize(value) <= 2 * 1024 * 1024, "Tool list exceeds 2 MiB");
  return value as ToolSet[];
}

const effectLabels = { read: "读取数据", write: "写入数据", irreversible: "执行不可逆操作" };
function toolPermission(t: Manifest["tools"][number]) {
  return "工具 " + t.name + " 可" + effectLabels[t.effect] + " (" + t.effect + ")";
}
export function permissions(m: Manifest) {
  return [
    ...m.tools.map(toolPermission),
    ...(m.dynamicTools ? ["运行时决定提供哪些工具，最多可" + effectLabels[m.dynamicTools.effect] + " (" + m.dynamicTools.effect + ")"] : []),
    ...(m.taskEnd ? ["任务结束时清理"] : []),
    ...(m.settings ?? []).map(f => "设置 " + f.key + " " + f.type),
    ...(m.skills ?? []).map(name => "技能 " + name),
    ...(m.command ? ["命令 " + m.command.name] : []),
    ...(m.agenda ? ["发布日程"] : []),
    ...(m.eventSources ?? []).map(s => "投递事件 " + s),
    ...(m.attachments ? ["读写工作区附件"] : []),
    ...(m.channel ? ["对话渠道：可读取通知和审批，代表主人发消息和批准或拒绝操作。仅安装完全信任的渠道。"] : []),
    ...m.web?.filter(r => r.publicCallback).map(r => "免登录 GET /api/ext-" + m.id + r.path) ?? [],
    ...(m.fileDelivery ? ["交付文件"] : []),
    ...(m.watchSource ? ["监听消息"] : []),
    ...(m.ownMessages ? ["提供本人消息"] : []),
    ...(m.dynamicSources ? ["发布消息来源和外部事件"] : []),
    ...(m.describe ? ["提供审批上下文"] : []),
    ...(m.node?.sources ?? []).map(s => "节点来源 " + s.sourceId + (s.bypassDisabled ? "（分诊关闭时仍处理）" : "")),
    ...(m.node?.tools ?? []).map(t => "节点工具 " + t.name + " " + t.caller + " " + t.effect),
    ...(m.node?.service ?? []).map(op => "调用自己的节点插件 " + op.name + " " + op.effect + (op.management ? "（节点后端关闭时仍可用）" : "")),
    ...(m.node?.routes ?? []).map(r => "节点接口 " + r.method + " " + r.path),
    ...(m.node?.streams ?? []).map(id => "节点流 " + id),
    ...(m.web ?? []).map(r => "网页接口 " + r.method + " " + r.path + (r.setup ? "（停用时仍可配置）" : "")),
    ...(m.hostCapabilities ?? []).map(h => "申请宿主能力 " + h.capability + " " + h.purpose),
    ...m.sources.map(s => "订阅 " + s.name),
    ...(m.requires ?? []).map(item => "外部程序或设备 " + item),
    ...(m.network ?? []).flatMap(r => r.methods.flatMap(method => r.pathPrefixes.map(p => method + " https://" + r.host + p))),
    ...m.secrets.map(s => "密钥 " + s.name),
    ...m.borrows.map(b => "借用 " + b),
  ];
}
export function expanded(old: Manifest | undefined, next: Manifest) {
  const previous = new Set(old ? permissions(old) : []);
  for (const tool of next.tools) {
    const before = old?.tools.find(t => t.name === tool.name);
    if (before && effects.indexOf(tool.effect) < effects.indexOf(before.effect)) {
      previous.add(toolPermission(tool));
    }
  }
  return permissions(next).filter(p => !previous.has(p));
}

function validateExtensions(v: Record<string, unknown>) {
  function routes(value: unknown, node: boolean) {
    const paths = new Set<string>();
    array(value, r => {
      fields(r, "name method path maxBodyBytes setup publicCallback");
      if ("publicCallback" in r) check(!node && r.publicCallback === true && r.method === "GET" && !r.setup &&
        typeof r.path === "string" && !r.path.includes(":"), "Invalid public callback");
      if ("setup" in r) check(!node && r.setup === true, "Invalid setup route");
      identifier(r.name);
      check(r.method === "POST" || (!node && (r.method === "PATCH" || r.method === "GET" || r.method === "DELETE")), "Invalid route method");
      check(typeof r.path === "string" && /^(\/(?:[a-z0-9_-]+|:[a-z][a-z0-9_]*))+$/.test(r.path), "Invalid route path");
      const params = r.path.split("/").filter(s => s.startsWith(":"));
      check(new Set(params).size === params.length, "Duplicate parameter");
      check(node || r.method !== "POST" || r.path !== "/check", "Reserved plugin path");
      const key = r.method + r.path.replace(/:[^/]+/g, ":");
      check(!paths.has(key), "Duplicate route");
      paths.add(key);
      if ("maxBodyBytes" in r) bounded(r.maxBodyBytes, 1, 2_097_152);
    }, nameOf);
  }
  if ("web" in v) routes(v.web, false);
  if (!("node" in v)) return;
  const n = v.node;
  fields(n, "sources tools streams routes service");
  if ("service" in n) {
    check(!("tools" in n), "A node plugin offers either tools or a service");
    array(n.service, op => {
      fields(op, "name effect management timeoutMs");
      identifier(op.name);
      check(effects.includes(op.effect as Effect), "Unsupported effect");
      if ("management" in op) check(op.management === true, "Invalid management operation");
      if ("timeoutMs" in op) bounded(op.timeoutMs, 1, serviceTimeoutMaxMs);
    }, nameOf);
  }
  if ("routes" in n) routes(n.routes, true);
  if ("streams" in n) array(n.streams, identifier, self);
  const ids = new Set<string>();
  if ("sources" in n) array(n.sources, s => {
    fields(s, "name sourceId bypassDisabled");
    identifier(s.name);
    check(typeof s.sourceId === "string" && /^[a-z0-9_-]{1,96}$/.test(s.sourceId) && !ids.has(s.sourceId), "Invalid node source");
    ids.add(s.sourceId);
    if ("bypassDisabled" in s) check(typeof s.bypassDisabled === "boolean", "Invalid bypassDisabled");
  }, nameOf);
  if ("tools" in n) array(n.tools, t => {
    fields(t, "name caller effect allowErroredPlugin errorSuffix validator");
    identifier(t.name);
    check((t.caller === "user" || t.caller === "adapter") && effects.includes(t.effect as Effect), "Invalid tool policy");
    if ("validator" in t) identifier(t.validator);
    if ("errorSuffix" in t) label(t.errorSuffix);
    if ("allowErroredPlugin" in t) check(typeof t.allowErroredPlugin === "boolean", "Invalid policy");
  }, nameOf);
}
