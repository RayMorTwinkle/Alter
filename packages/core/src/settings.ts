import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkspaceRoot, isWorkspaceRoot, workspacePath } from "@alter/task-workspace";
import { Document, isSeq, parseDocument } from "yaml";

import { insideDirectory } from "./attachments.ts";
import { conversationDoc } from "./runtime.ts";
import type { FeedbackSettings } from "./feedback-settings.ts";
import { lockedSkill, validSkillName } from "./skills.ts";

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
  skills?: { disabled: string[] } };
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
`;

const isClock = (value: unknown): value is string => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
export function isHeartbeatSettings(value: unknown): value is HeartbeatSettings {
  if (!isMapping(value) || Object.keys(value).length !== 3) return false;
  return typeof value.enabled === "boolean" && isClock(value.start) && isClock(value.end) && value.start !== value.end;
}
function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export class SettingsError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
function overrides(value: unknown, patch = false): Overrides {
  if (!isMapping(value) || (patch && !Object.keys(value).length) ||
      Object.keys(value).some(key => !["approvalModel", "compactAtTokens", "workspaceRoot", "heartbeat", "skills"].includes(key))) {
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
        Object.keys(h).some(key => !["enabled", "start", "end", "intervalHours", "frequency"].includes(key))) {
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
  return value as Overrides;
}

function atomicWrite(path: string, content: string) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
}

export function openSettings(dir: string | undefined, defaults: HeartbeatSettings, feedback: () => Promise<Readonly<FeedbackSettings>>, workspaceBoundary?: string) {
  const userPath = dir && join(dir, configPaths.userPath);
  const systemPath = dir && join(dir, configPaths.systemPath);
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
  let document: Document = parseDocument(userTemplate);
  let seen: string | null | undefined;
  let configError: string | null = null;
  let systemWritten: { content: string; stamp: string | null } | undefined;
  function refresh() {
    if (!userPath) return;
    try {
      const signature = stamp(userPath);
      if (signature === seen) return;
      seen = signature;
      if (signature !== null && !lstatSync(userPath).isFile()) throw new SettingsError("Expected a regular YAML file");
      const next = parseDocument(signature === null ? userTemplate : readFileSync(userPath, "utf8"));
      if (next.errors.length) throw new SettingsError("Invalid YAML syntax" + (next.errors[0]?.linePos?.[0] ? ` (line ${next.errors[0].linePos[0].line})` : ""));
      let yaml: unknown;
      try { yaml = next.toJS({ maxAliasCount: 0 }); }
      catch { throw new SettingsError("YAML aliases are unsupported"); }
      current = effective(overrides(next.contents === null ? {} : yaml));
      document = next;
      configError = null;
    } catch (error) {
      if (!(error instanceof SettingsError)) seen = undefined;
      const next = `${configPaths.userPath}: ${error instanceof SettingsError ? error.message : "Could not read settings"}`;
      if (configError !== next) console.warn(next);
      configError = next;
    }
  }
  function write(patch: Overrides) {
    const next = document.clone();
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
      next.setIn(path, disabled);
    }
    for (const [key, value] of Object.entries(patch.heartbeat ?? {})) {
      if (value === null) {
        if (next.hasIn(["heartbeat", key])) next.deleteIn(["heartbeat", key]);
      } else next.setIn(["heartbeat", key], value);
    }
    const resolved = effective(overrides(next.toJS({ maxAliasCount: 0 }) ?? {}));
    if (userPath) {
      if (stamp(userPath) !== seen) throw new SettingsError("user.yaml changed while applying the patch; retry", 409);
      atomicWrite(userPath, next.toString());
      seen = stamp(userPath);
    }
    document = next;
    current = resolved;
  }
  function patch(value: unknown) {
    const changes = overrides(value, true);
    refresh();
    if (configError) throw new SettingsError(configError, 409);
    write(changes);
  }
  if (dir && userPath) {
    mkdirSync(join(dir, "config"), { recursive: true, mode: 0o700 });
    refresh();
    const legacyPath = join(dir, "settings.json"), migrated = legacyPath + ".migrated";
    if (!configError && !existsSync(migrated) && existsSync(legacyPath)) {
      const legacy = JSON.parse(readFileSync(legacyPath, "utf8"));
      if (!isMapping(legacy)) throw new SettingsError("Invalid saved settings");
      if (legacy.approvalModel === "shadow" || legacy.approvalModel === "auto") legacy.approvalModel = "on";
      const old = overrides(legacy);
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
      if (Object.keys(patch).length) write(patch);
      renameSync(legacyPath, migrated);
    }
    if (seen === null) {
      writeFileSync(userPath, userTemplate, { flag: "wx", mode: 0o600 });
      refresh();
    }
  }
  return {
    feedback, allowsWorkspaceRoot,
    get approvalModel() { refresh(); return current.approvalModel; },
    get heartbeat() { refresh(); return { ...current.heartbeat }; },
    get compactAtTokens() { refresh(); return current.compactAtTokens; },
    get workspaceRoot() { refresh(); return current.workspaceRoot; },
    get disabledSkills() { refresh(); return [...current.skills.disabled]; },
    view() {
      refresh();
      const { skills: _, ...rest } = current;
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
