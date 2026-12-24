export type NodeSettings = { groups: SettingGroup[] };

export type SettingGroup = {
  id: string;
  title: string;
  scope?: "anywhere" | "device";
  hint?: string;
  pluginId?: string;
  items: SettingItem[];
};

export type SettingItem = {
  local?: true;
  id: string;
  title: string;
  titleSmall?: string;
  detail?: string;
  state?: "ok" | "warn" | "error" | "unknown";
  control?: { type: "toggle"; value: boolean } | { type: "text"; value: string; placeholder?: string };
  actions?: SettingAction[];
};

export type SettingAction = {
  id: string;
  label: string;
  style?: "primary" | "plain" | "danger";
  confirm?: string;
  local?: boolean;
};

export type SettingsChange = { item: string } & (
  | { value: boolean | string; action?: never }
  | { action: string; value?: never }
);
export type SettingsState = { type: "settings.state"; settings: NodeSettings };
export type SettingsApply = { type: "settings.apply"; seq: number } & SettingsChange;
export type SettingsResult = { type: "settings.result"; seq: number; ok: boolean; error?: string };

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;
const text = (v: unknown): v is string => typeof v === "string" && v.length <= 500;
const optionalText = (v: unknown) => v === undefined || text(v);
const oneOf = (v: unknown, ...choices: string[]) => typeof v === "string" && choices.includes(v);
const sequence = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function validAction(value: unknown): value is SettingAction {
  return record(value) && id(value.id) && text(value.label) && optionalText(value.confirm) &&
    (value.style === undefined || oneOf(value.style, "primary", "plain", "danger")) &&
    (value.local === undefined || typeof value.local === "boolean");
}

function validItem(value: unknown): value is SettingItem {
  if (!record(value) || (value.local !== undefined && value.local !== true) || !id(value.id) || !text(value.title) || !optionalText(value.titleSmall) || !optionalText(value.detail) ||
      (value.state !== undefined && !oneOf(value.state, "ok", "warn", "error", "unknown"))) return false;
  const { control, actions } = value;
  if (control !== undefined && (!record(control) || !(control.type === "toggle" && typeof control.value === "boolean" ||
      control.type === "text" && text(control.value) && optionalText(control.placeholder)))) return false;
  return actions === undefined || Array.isArray(actions) && actions.length <= 4 && actions.every(validAction) &&
    new Set(actions.map(action => action.id)).size === actions.length;
}

function validGroup(value: unknown): value is SettingGroup {
  return record(value) && id(value.id) && text(value.title) && optionalText(value.hint) &&
    (value.scope === undefined || oneOf(value.scope, "anywhere", "device")) &&
    (value.pluginId === undefined || id(value.pluginId)) &&
    Array.isArray(value.items) && value.items.length <= 40 && value.items.every(validItem);
}

export function validNodeSettings(value: unknown): value is NodeSettings {
  if (!record(value) || !Array.isArray(value.groups) || value.groups.length > 20 || !value.groups.every(validGroup)) return false;
  const items = value.groups.flatMap(group => group.items);
  return new Set(value.groups.map(group => group.id)).size === value.groups.length &&
    new Set(items.map(item => item.id)).size === items.length;
}

export function validSettingsChange(value: unknown): value is SettingsChange {
  return record(value) && id(value.item) && (value.action === undefined
    ? typeof value.value === "boolean" || text(value.value)
    : value.value === undefined && id(value.action));
}

export function validSettingsState(value: unknown): value is SettingsState {
  return record(value) && value.type === "settings.state" && validNodeSettings(value.settings);
}

export function validSettingsApply(value: unknown): value is SettingsApply {
  return record(value) && value.type === "settings.apply" && sequence(value.seq) && validSettingsChange(value);
}

export function validSettingsResult(value: unknown): value is SettingsResult {
  return record(value) && value.type === "settings.result" && sequence(value.seq) && typeof value.ok === "boolean" && optionalText(value.error);
}
