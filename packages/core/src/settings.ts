import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseBrowserSelection, type BrowserSelection } from "@alter/node-protocol";
import { defaultWorkspaceRoot, isWorkspaceRoot, workspacePath } from "@alter/task-workspace";
import { Document, isScalar, isSeq, parseDocument } from "yaml";

import { insideDirectory } from "./attachments.ts";
import { conversationDoc } from "./runtime.ts";
import type { FeedbackSettings } from "./feedback-settings.ts";
import { lockedSkill, validSkillName } from "./skills.ts";
import { atomicWrite, readRegularFile, settingsDiff, settingsHistory, type SettingsSource } from "./settings-history.ts";
import { isPrivatePluginField, pluginFieldValue, type NativePluginDescription } from "./plugin-settings.ts";

export const defaultCompactAtTokens = 400_000;
export const isCompactAtTokens = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export const AllowedCapabilities = conversationDoc<{ capabilities: string[] }>("always-allowed-capabilities", () => ({ capabilities: [] }));

export type ApprovalMode = "on" | "off";
export const isApprovalMode = (value: unknown): value is ApprovalMode => value === "on" || value === "off";
export const heartbeatFrequencies = { more: 0.5, default: 1, less: 2 } as const;
export type HeartbeatSettings = { enabled: boolean; start: string; end: string };
export type HeartbeatOverrides = { intervalHours: number | null; frequency: keyof typeof heartbeatFrequencies | null };
export type HeartbeatConfig = HeartbeatSettings & HeartbeatOverrides;
type Overrides = { approvalModel?: ApprovalMode; compactAtTokens?: number; workspaceRoot?: string; heartbeat?: Partial<HeartbeatConfig>;
  skills?: { disabled: string[] }; plugins?: Record<string, PluginOverrides>; nodes?: NodeOverrides };
type PluginOverrides = Record<string, string | boolean>;
type PluginFields = ReadonlyMap<string, NativePluginDescription["settings"]>;
export type NodeOverrides = Record<string, { browser: BrowserSelection }>;
export type SettingsApproval = { kind: "settings"; path: string; diff: string; fromLastValid: boolean };
type ConfigWrite = { content: string } | { historyId: string };
const reservedKey = (key: string) => key === "prototype" || Object.hasOwn(Object.prototype, key);
const validPluginId = (id: string) => /^[a-z][a-z0-9-]{0,47}$/.test(id) && !reservedKey(id);
const validNodeKey = (key: string) => !!key.trim() && key.length <= 256 && !reservedKey(key);
type Recommendation = { baseHours: number; minHours: number; maxHours: number; intervalHours: number; adoptionRate: number; demand: string };
export const configPaths = { systemPath: "config/system.yaml", userPath: "config/user.yaml" } as const;
const userTemplate = `# 在下方取消注释以覆盖 Alter 的默认配置。可只填写需要修改的键。
# heartbeat:
#   enabled: true       # 开启或关闭主会话巡检。
#   start: "08:00"      # 允许开始巡检的本地时间（含起点）。
#   end: "23:00"        # 停止开始巡检的本地时间（不含终点）。
#   intervalHours: 12   # 固定巡检间隔（小时），生效值限制在 1–72 小时。
#   frequency: default  # more 更频繁，default 标准，less 更少，覆盖学习到的频率偏好。
# approvalModel: "on"   # 开启或关闭自动审批模型。
# compactAtTokens: 400000 # 主会话触发上下文压缩的 token 阈值。
# workspaceRoot: "/path/to/workspace" # 任务工作区的根目录。
# skills: { disabled: [] } # 填写要停用的技能名称，alter 始终启用。
# plugins:
#   mail:
#     enabled: true
#     ALTER_MAIL_ADDRESS: "me@example.com" # 使用插件声明的普通字段；密钥、令牌和密码在设置界面填写。
# nodes:
#   "我的电脑":       # 可以用配对 ID；同一节点同时匹配时，ID 优先。
#     browser:
#       backend: existing # existing、ego 或 off。
#       browser: chrome   # existing 必填，使用 detect 返回的浏览器 ID。
`;

const isClock = (value: unknown): value is string => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
export function isHeartbeatSettings(value: unknown): value is HeartbeatSettings {
  if (!isMapping(value) || Object.keys(value).length !== 3) return false;
  return typeof value.enabled === "boolean" && isClock(value.start) && isClock(value.end) && value.start !== value.end;
}
function isMapping(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
export class SettingsError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export function configFailure(status: "invalid" | "conflict" | "failed" | "denied" | "reverted" | "expired",
  reason: string, nextStep: string, note?: string) {
  return {
    exitCode: 1,
    config: { status, path: configPaths.userPath, reason, nextStep, ...(note && { note }) },
    stdout: reason + "，" + nextStep + "。" + (note ? "用户留言：" + note : ""),
  };
}

export function configWriteFailure(error: unknown) {
  if (error instanceof SettingsError) {
    if (error.status === 409) return configFailure("conflict", error.message, "重新读取当前配置，再提交提案并等待用户批准");
    return configFailure("invalid", error.message, "修正 YAML 或选择有效的历史版本，再提交提案");
  }
  return configFailure("failed", "无法读写 config/user.yaml 或设置历史", "检查实例配置目录及权限后重新提交");
}

function changedSettings(before: unknown, after: unknown, path: string): string[] {
  if (isMapping(before) || isMapping(after)) {
    const old = isMapping(before) ? before : {};
    const next = isMapping(after) ? after : {};
    const keys = [...new Set([...Object.keys(old), ...Object.keys(next)])].sort();
    return keys.flatMap(key => changedSettings(Object.hasOwn(old, key) ? old[key] : undefined,
      Object.hasOwn(next, key) ? next[key] : undefined, path ? path + "." + key : key));
  }
  return isDeepStrictEqual(before, after) ? [] : [path];
}

type OverrideShape = { readonly [key: string]: OverrideShape | true } |
  ((key: string) => OverrideShape | true | undefined);
const heartbeatKeys = { enabled: true, start: true, end: true, intervalHours: true, frequency: true } as const;
const settingsKeys = { approvalModel: true, compactAtTokens: true, workspaceRoot: true, heartbeat: heartbeatKeys,
  skills: { disabled: true }, plugins: true, nodes: true } as const;

function publicPluginField(pluginFields: PluginFields | undefined, id: string, key: string) {
  const field = pluginFields?.get(id)?.find(field => field.key === key);
  return field && !isPrivatePluginField(field) ? field : undefined;
}

function omitUnsetOverrides(value: unknown, shape: OverrideShape): unknown {
  if (!isMapping(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
    const child = typeof shape === "function" ? shape(key) : Object.hasOwn(shape, key) ? shape[key] : undefined;
    // Keep unknown keys for the existing validators, even when left blank.
    if (child === undefined) return [[key, entry]];
    if (entry === null) return [];
    const normalized = child === true ? entry : omitUnsetOverrides(entry, child);
    return child !== true && isMapping(normalized) && !Object.keys(normalized).length ? [] : [[key, normalized]];
  }));
}

function setOverride(document: Document, path: string[], value: unknown) {
  for (let depth = 1; depth < path.length; depth++) {
    const parent = path.slice(0, depth);
    const previous = document.getIn(parent, true);
    if (!isScalar(previous) || previous.value !== null) continue;
    const mapping = document.createNode({});
    mapping.commentBefore = previous.commentBefore;
    mapping.comment = previous.comment;
    mapping.spaceBefore = previous.spaceBefore;
    document.setIn(parent, mapping);
  }
  document.setIn(path, value);
}

function overrides(value: unknown, patch = false, pluginFields?: PluginFields): Overrides {
  if (!isMapping(value) || (patch && !Object.keys(value).length) ||
      Object.keys(value).some(key => !Object.hasOwn(settingsKeys, key) || patch && (key === "plugins" || key === "nodes"))) {
    throw new SettingsError("Invalid settings keys");
  }
  if ("approvalModel" in value && !isApprovalMode(value.approvalModel)) throw new SettingsError("approvalModel must be on or off");
  if ("compactAtTokens" in value && !isCompactAtTokens(value.compactAtTokens)) throw new SettingsError("Invalid compactAtTokens");
  if ("workspaceRoot" in value && !isWorkspaceRoot(value.workspaceRoot)) throw new SettingsError("Invalid workspaceRoot");
  if ("skills" in value) {
    const skills = value.skills;
    if (!isMapping(skills) || Object.keys(skills).length !== 1 || !Array.isArray(skills.disabled) ||
        !skills.disabled.every(name => validSkillName(name) && name !== lockedSkill)) {
      throw new SettingsError("Invalid skills.disabled (expected skill names other than alter)");
    }
  }
  if ("heartbeat" in value) {
    const h = value.heartbeat;
    if (!isMapping(h) || (patch && !Object.keys(h).length) ||
        Object.keys(h).some(key => !Object.hasOwn(heartbeatKeys, key))) {
      throw new SettingsError("Invalid heartbeat keys");
    }
    if (("enabled" in h && typeof h.enabled !== "boolean") || ("start" in h && !isClock(h.start)) || ("end" in h && !isClock(h.end))) {
      throw new SettingsError("Invalid heartbeat window");
    }
    if ("intervalHours" in h && !(patch && h.intervalHours === null) &&
        (typeof h.intervalHours !== "number" || !Number.isFinite(h.intervalHours))) throw new SettingsError("Invalid heartbeat.intervalHours");
    if ("frequency" in h && !(patch && h.frequency === null) &&
        (typeof h.frequency !== "string" || !Object.hasOwn(heartbeatFrequencies, h.frequency))) throw new SettingsError("Invalid heartbeat.frequency");
  }
  if ("plugins" in value) {
    if (!isMapping(value.plugins)) throw new SettingsError("Invalid plugins mapping");
    for (const [id, entries] of Object.entries(value.plugins)) {
      if (!validPluginId(id) || !isMapping(entries)) throw new SettingsError("Invalid plugin override");
      for (const [key, entry] of Object.entries(entries)) {
        if (key === "enabled" && typeof entry === "boolean") continue;
        const field = publicPluginField(pluginFields, id, key);
        if (!field || entry === null || pluginFieldValue(field, entry) === undefined)
          throw new SettingsError("Invalid plugin override: only declared non-secret settings and boolean enabled are allowed");
      }
    }
  }
  if ("nodes" in value) {
    if (!isMapping(value.nodes)) throw new SettingsError("Invalid nodes mapping");
    for (const [key, entry] of Object.entries(value.nodes)) {
      if (!validNodeKey(key) || !isMapping(entry) ||
          Object.keys(entry).some(key => key !== "browser") || !parseBrowserSelection(entry.browser)) {
        throw new SettingsError("Invalid nodes browser override (expected backend and, for existing, a browser ID)");
      }
    }
  }
  return value as Overrides;
}

function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
}

export function openSettings(dir: string | undefined, defaults: HeartbeatSettings, feedback: () => Promise<Readonly<FeedbackSettings>>, workspaceBoundary?: string, now = Date.now, plugins: readonly NativePluginDescription[] = []) {
  const userPath = dir && join(dir, configPaths.userPath);
  const systemPath = dir && join(dir, configPaths.systemPath);
  const history = dir && settingsHistory(dir, now);
  const pluginFields = new Map(plugins.map(({ id, settings }) => [id, settings]));
  const userShape: OverrideShape = { ...settingsKeys,
    plugins: id => validPluginId(id)
      ? key => key === "enabled" || publicPluginField(pluginFields, id, key) ? true : undefined
      : undefined,
    nodes: key => validNodeKey(key) ? { browser: { backend: true, browser: true } } : undefined,
  };
  const approval = process.env.ALTER_APPROVAL_MODEL ?? "on";
  const mode = approval === "shadow" || approval === "auto" ? "on" : approval;
  if (!isApprovalMode(mode)) throw new Error("approvalModel must be on or off");
  const system = { approvalModel: mode, compactAtTokens: defaultCompactAtTokens, workspaceRoot: workspaceBoundary ?? defaultWorkspaceRoot };
  const allowsWorkspaceRoot = (value: string) => !workspaceBoundary || insideDirectory(workspaceBoundary, workspacePath(value));
  const initialHeartbeat: HeartbeatConfig = { ...defaults, intervalHours: null, frequency: null };
  function effective(user: Overrides) {
    const { heartbeat: h, ...other } = user;
    const heartbeat = { ...initialHeartbeat, ...h };
    if (heartbeat.start === heartbeat.end) throw new SettingsError("Invalid heartbeat window: start and end must differ");
    if (other.workspaceRoot && !allowsWorkspaceRoot(other.workspaceRoot)) throw new SettingsError("Workspace path is outside the instance workspace");
    return { ...system, ...other, heartbeat, skills: other.skills ?? { disabled: [] } };
  }
  let current = effective({});
  let userOverrides: Overrides = {};
  let document: Document = parseDocument(userTemplate);
  let content = userTemplate;
  let initialized = false;
  let seen: string | null | undefined;
  let configError: string | null = null;
  let systemWritten: { content: string; stamp: string | null } | undefined;
  let shellBaseline: { stamp: string | null; content: string | undefined } | undefined;

  function parse(raw: string) {
    const doc = parseDocument(raw);
    if (doc.errors.length) throw new SettingsError("Invalid YAML syntax" + (doc.errors[0]?.linePos?.[0] ? ` (line ${doc.errors[0].linePos[0].line})` : ""));
    let yaml: unknown;
    try { yaml = doc.toJS({ maxAliasCount: 0 }); }
    catch { throw new SettingsError("YAML aliases are unsupported"); }
    const user = overrides(omitUnsetOverrides(doc.contents === null ? {} : yaml, userShape), false, pluginFields);
    return { doc, user, resolved: effective(user) };
  }
  function activate(raw: string, next: ReturnType<typeof parse>) {
    document = next.doc;
    current = next.resolved;
    userOverrides = next.user;
    content = raw;
    initialized = true;
    configError = null;
  }
  function checkpoint(raw: string) {
    if (!history) return;
    try { history.checkpoint(raw); history.prune(); }
    catch (error) { console.warn("Could not update settings history checkpoint", error); }
  }
  function refresh() {
    if (!userPath || shellBaseline) return;
    let signature: string | null | undefined;
    try {
      signature = stamp(userPath);
      if (signature === seen) return;
      if (!initialized && history) {
        const saved = history.last();
        if (saved !== undefined) {
          try { activate(saved, parse(saved)); }
          catch (error) { if (!(error instanceof SettingsError)) throw error; }
        }
      }
      const raw = signature === null ? userTemplate : readRegularFile(userPath);
      if (raw === undefined) throw new SettingsError("Expected a regular YAML file");
      const next = parse(raw);
      if (stamp(userPath) !== signature) return;
      const snapshot = initialized && raw !== content && history ? history.save(content, raw, "manual") : undefined;
      if (stamp(userPath) !== signature) { snapshot?.undo(); return; }
      if (!initialized || raw !== content) checkpoint(raw);
      activate(raw, next);
      seen = signature;
    } catch (error) {
      seen = error instanceof SettingsError ? signature : undefined;
      const next = `${configPaths.userPath}: ${error instanceof SettingsError ? error.message : "Could not read or archive settings"}`;
      if (configError !== next) console.warn(next);
      configError = next;
    }
  }
  function commit(raw: string, source: SettingsSource) {
    const next = parse(raw);
    let historyId: string | undefined;
    if (userPath) {
      const signature = stamp(userPath);
      if (signature !== (shellBaseline ? shellBaseline.stamp : seen)) throw new SettingsError("user.yaml changed while applying the patch; retry", 409);
      if (signature !== null && readRegularFile(userPath) === undefined) throw new SettingsError("Expected a regular YAML file", 409);
      if (raw === content && !configError && signature !== null && source !== "restore") return;
      const snapshot = initialized && (raw !== content || configError || source === "restore") && history
        ? history.save(content, raw, source) : undefined;
      try {
        atomicWrite(userPath, raw, () => {
          if (stamp(userPath) !== signature) throw new SettingsError("user.yaml changed while applying the patch; retry", 409);
        });
      } catch (error) { snapshot?.undo(); throw error; }
      historyId = snapshot?.id;
      seen = stamp(userPath);
      if (shellBaseline) shellBaseline = { stamp: seen, content: raw };
      checkpoint(raw);
    }
    activate(raw, next);
    return { historyId };
  }
  function writableDocument() {
    refresh();
    if (configError) throw new SettingsError(configError, 409);
    return document.clone();
  }
  function configProposal(write: ConfigWrite) {
    refresh();
    if (!userPath || shellBaseline) throw new SettingsError("Settings are busy; retry", 409);
    const next = "content" in write ? write.content : history ? history.read(write.historyId) : undefined;
    if (next === undefined) throw new SettingsError("Settings version not found", 404);
    const { user } = parse(next);
    const digest = createHash("sha256").update(JSON.stringify([seen, content, next])).digest("hex");
    return { next, user, digest, approval: { kind: "settings", path: configPaths.userPath,
      diff: settingsDiff(content, next), fromLastValid: !!configError } satisfies SettingsApproval };
  }
  function write(patch: Overrides, source: SettingsSource = "api") {
    const next = writableDocument();
    for (const [key, value] of Object.entries(patch)) {
      if (key !== "heartbeat" && key !== "skills") next.set(key, value);
    }
    if (patch.skills) {
      const path = ["skills", "disabled"];
      const previous = next.getIn(path, true);
      const disabled = next.createNode(patch.skills.disabled);
      if (isSeq(previous)) {
        disabled.commentBefore = previous.commentBefore;
        disabled.comment = previous.comment;
      }
      setOverride(next, path, disabled);
    }
    for (const [key, value] of Object.entries(patch.heartbeat ?? {})) {
      if (value === null) {
        if (next.hasIn(["heartbeat", key])) next.deleteIn(["heartbeat", key]);
      } else setOverride(next, ["heartbeat", key], value);
    }
    commit(next.toString(), source);
  }
  function patch(value: unknown) {
    write(overrides(value, true));
  }
  function patchPath(path: string[], changes: Record<string, string | boolean | null>) {
    const next = writableDocument();
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) {
        if (next.hasIn([...path, key])) next.deleteIn([...path, key]);
      } else setOverride(next, [...path, key], value);
    }
    const updated = next.toString();
    if (document.toString() !== updated) commit(updated, "api");
  }
  if (dir && userPath) {
    mkdirSync(join(dir, "config"), { recursive: true, mode: 0o700 });
    refresh();
    const legacyPath = join(dir, "settings.json"), migrated = legacyPath + ".migrated";
    if (!configError && !existsSync(migrated) && existsSync(legacyPath)) {
      const legacy = JSON.parse(readFileSync(legacyPath, "utf8"));
      if (!isMapping(legacy)) throw new SettingsError("Invalid saved settings");
      if (legacy.approvalModel === "shadow" || legacy.approvalModel === "auto") legacy.approvalModel = "on";
      const old = overrides(legacy, false, pluginFields);
      const patch: Overrides = {};
      if (old.approvalModel !== undefined && old.approvalModel !== system.approvalModel && !document.has("approvalModel")) patch.approvalModel = old.approvalModel;
      if (old.compactAtTokens !== undefined && old.compactAtTokens !== system.compactAtTokens && !document.has("compactAtTokens")) patch.compactAtTokens = old.compactAtTokens;
      if (old.workspaceRoot !== undefined && old.workspaceRoot !== system.workspaceRoot && allowsWorkspaceRoot(old.workspaceRoot) && !document.has("workspaceRoot")) patch.workspaceRoot = old.workspaceRoot;
      for (const key of ["enabled", "start", "end"] as const) {
        const value = old.heartbeat?.[key];
        if (value !== undefined && value !== defaults[key] && !document.hasIn(["heartbeat", key])) {
          Object.assign(patch.heartbeat ??= {}, { [key]: value });
        }
      }
      if (patch.heartbeat && (patch.heartbeat.start ?? current.heartbeat.start) === (patch.heartbeat.end ?? current.heartbeat.end)) {
        delete patch.heartbeat.start;
        delete patch.heartbeat.end;
      }
      if (Object.keys(patch).length) write(patch, "migration");
      renameSync(legacyPath, migrated);
    }
    if (seen === null) {
      writeFileSync(userPath, userTemplate, { flag: "wx", mode: 0o600 });
      refresh();
    }
  }
  return {
    feedback, allowsWorkspaceRoot,
    declarePluginSettings(descriptions: readonly NativePluginDescription[]) {
      const added = descriptions.filter(({ id, settings }) => pluginFields.get(id) !== settings);
      if (!added.length) return;
      for (const { id, settings } of added) pluginFields.set(id, settings);
      seen = undefined;
      refresh();
    },
    plugin(id: string): PluginOverrides {
      refresh();
      return Object.hasOwn(current.plugins ?? {}, id) ? current.plugins![id]! : {};
    },
    get nodeOverrides() { refresh(); return current.nodes ?? {}; },
    patchPlugin(id: string, changes: Record<string, string | boolean | null>) {
      patchPath(["plugins", id], changes);
    },
    patchNodeBrowser(key: string, selection: BrowserSelection, expected: BrowserSelection) {
      refresh();
      if (JSON.stringify(current.nodes?.[key]?.browser) !== JSON.stringify(expected))
        throw new SettingsError("Node browser override changed while applying the patch; retry", 409);
      patchPath(["nodes", key, "browser"], { backend: selection.backend, browser: selection.browser ?? null });
    },
    history() { refresh(); return history ? history.entries() : []; },
    restore(id: string) {
      refresh();
      const raw = history ? history.read(id) : undefined;
      if (raw === undefined) throw new SettingsError("Settings version not found", 404);
      commit(raw, "restore");
    },
    configProposal,
    applyShell(write: ConfigWrite, digest?: string) {
      if (!digest) throw new SettingsError("Missing approval digest for config/user.yaml", 409);
      const prepared = configProposal(write);
      if (digest !== prepared.digest) throw new SettingsError("Settings changed since the approval preview; submit the change again", 409);
      const changed = changedSettings(userOverrides, prepared.user, "");
      const result = commit(prepared.next, "bash");
      return result ? { status: "applied" as const, changed, historyId: result.historyId ?? null }
        : { status: "unchanged" as const, changed, historyId: null };
    },
    async guardShell<T>(run: () => Promise<T>) {
      if (!userPath) return { result: await run(), changed: false };
      refresh();
      const baseline = { stamp: stamp(userPath), content: readRegularFile(userPath) };
      if (baseline.stamp !== null && baseline.content === undefined) throw new SettingsError("Expected a regular YAML file", 409);
      shellBaseline = baseline;
      let changed = false;
      try {
        const result = await run().finally(() => {
          const saved = shellBaseline!;
          changed = stamp(userPath) !== saved.stamp;
          if (!changed) return;
          if (saved.content === undefined) rmSync(userPath, { force: true });
          else atomicWrite(userPath, saved.content);
          seen = stamp(userPath);
        });
        return { result, changed };
      } finally { shellBaseline = undefined; }
    },
    get approvalModel() { refresh(); return current.approvalModel; },
    get heartbeat() { refresh(); return { ...current.heartbeat }; },
    get compactAtTokens() { refresh(); return current.compactAtTokens; },
    get workspaceRoot() { refresh(); return current.workspaceRoot; },
    get disabledSkills() { refresh(); return [...current.skills.disabled]; },
    view() {
      refresh();
      const { skills: _, plugins: _plugins, nodes: _nodes, ...rest } = current;
      return { ...rest, heartbeat: { ...current.heartbeat }, config: configPaths, configError };
    },
    fileStamp: () => userPath ? stamp(userPath) : null,
    validateUserFile() { refresh(); return configError; },
    patch,
    set(value: ApprovalMode, window?: HeartbeatSettings, threshold?: number, root?: string) {
      patch({ approvalModel: value, ...(window && { heartbeat: window }),
        ...(threshold !== undefined && { compactAtTokens: threshold }), ...(root !== undefined && { workspaceRoot: root }) });
    },
    writeSystem(recommendation: Recommendation) {
      if (!systemPath) return;
      const doc = new Document({ heartbeat: { ...defaults, ...recommendation }, ...system });
      doc.commentBefore = " 由 Alter 自动维护，修改会被覆盖；要改请写 user.yaml";
      const content = doc.toString();
      if (systemWritten?.content === content && stamp(systemPath) === systemWritten.stamp) return;
      atomicWrite(systemPath, content);
      systemWritten = { content, stamp: stamp(systemPath) };
    },
  };
}
