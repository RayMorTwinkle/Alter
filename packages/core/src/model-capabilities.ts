import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, ModelInputModality, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { hasApi } from "@earendil-works/pi-ai/models";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { arr, bool, compile, int, lit, map, nullable, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";

const count = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const effort = opt(nullable(str({ minLength: 1 })));
const overrideFields = {
  contextWindow: opt(count), maxTokens: opt(count), reasoning: opt(bool()),
  input: opt(arr(oneOf(["text", "image"]), { minItems: 1, uniqueItems: true })),
  thinkingLevelMap: opt(obj({ off: effort, minimal: effort, low: effort, medium: effort, high: effort, xhigh: effort, max: effort })),
};
const overrides = obj(overrideFields);
const stored = obj({ ...overrideFields, learnedTextOnly: opt(lit(true)) });
const validFile = compile(map(stored));
export const modelOverrideSchema = overrides;
export const validModelOverrides = compile(overrides);
export type ModelOverrides = Static<typeof overrides>;
export type StoredModelOverrides = Static<typeof stored>;
const defaultInput: ModelInputModality[] = ["text", "image"];
const textInput: ModelInputModality[] = ["text"];
const aliases = new Map([["codex", "openai-codex"]]);
const exact = new Map<string, Model<Api>>();
const byName = new Map<string, Model<Api>>();
function lookup(id: string) {
  if (!exact.size) {
    for (const provider of getBuiltinProviders()) for (const model of getBuiltinModels(provider)) {
      exact.set(provider + "/" + model.id, model);
      if (!byName.has(model.id)) byName.set(model.id, model);
    }
  }
  const slash = id.indexOf("/");
  const prefix = id.slice(0, slash);
  const name = id.slice(slash + 1);
  return exact.get((aliases.get(prefix) ?? prefix) + "/" + name) ?? byName.get(id) ?? byName.get(name);
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const contextFields = ["context_length", "context_window", "max_context_length", "max_model_len", "contextWindow", "max_input_tokens"];
const outputFields = ["max_completion_tokens", "max_output_tokens", "max_tokens", "maxTokens"];
const visionFields = ["supports_images", "supports_image", "supports_image_input", "supports_vision", "supportsImages", "supportsVision",
  "vision", "image", "image_input", "multimodal"];
const reasoningFields = ["reasoning", "supports_reasoning", "supports_thinking", "supportsReasoning", "supportsThinking", "thinking"];
const listFields = ["input", "input_modalities", "supported_parameters"];
const thinkingFields = ["thinking_level_map", "thinkingLevelMap"];
const valueFields = [...contextFields, ...outputFields, ...visionFields, ...reasoningFields, ...listFields, ...thinkingFields];
const nestedFields = ["top_provider", "architecture", "modalities", "capabilities", "limit"];

function thinkingMap(value: unknown) {
  const options = { thinkingLevelMap: value };
  if (validModelOverrides.check(options)) return options.thinkingLevelMap;
}

export function capabilitySnapshot(row: Record<string, unknown>) {
  function pick(value: Record<string, unknown>, keys: string[]) {
    return Object.fromEntries(keys.flatMap<[string, unknown]>(key => {
      const item = value[key];
      if (thinkingFields.includes(key)) {
        const map = thinkingMap(item);
        return map ? [[key, map]] : [];
      }
      if (typeof item === "number" || typeof item === "boolean" || typeof item === "string") return [[key, item]];
      if (Array.isArray(item) && item.every(v => typeof v === "string")) return [[key, item]];
      const detail = record(item);
      return detail && typeof detail.supported === "boolean" ? [[key, { supported: detail.supported }]] : [];
    }));
  }
  const snapshot = pick(row, valueFields);
  for (const key of nestedFields) {
    const nested = record(row[key]);
    const modalities = record(nested?.modalities);
    if (nested) snapshot[key] = { ...pick(nested, [...valueFields, "context", "output"]),
      ...(key === "capabilities" && modalities ? { modalities: pick(modalities, listFields) } : {}) };
  }
  return snapshot;
}

function tokenCount(...values: unknown[]) {
  const numbers = values.map(value => typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
  return numbers.find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function boolean(...values: unknown[]) {
  return values.map(value => record(value)?.supported ?? value).find((value): value is boolean => typeof value === "boolean");
}

function stringList(...values: unknown[]) {
  return values.find((value): value is string[] => Array.isArray(value) && value.every(v => typeof v === "string"));
}

export function upstreamCapabilities(value: unknown): ModelOverrides {
  const row = record(value) ?? {};
  const top = record(row.top_provider) ?? {};
  const caps = record(row.capabilities) ?? {};
  const limit = record(row.limit);
  const fields = (keys: string[]) => [row, top, caps].flatMap(source => keys.map(key => source[key]));
  const input = stringList(record(row.architecture)?.input_modalities, record(row.modalities)?.input,
    row.input_modalities, row.input, record(caps.modalities)?.input, caps.input_modalities, caps.input);
  const vision = input ? input.some(modality => modality.toLowerCase() === "image") : boolean(...fields(visionFields));
  const parameters = stringList(row.supported_parameters, caps.supported_parameters);
  return { contextWindow: tokenCount(...fields(contextFields), limit?.context),
    maxTokens: tokenCount(...fields(outputFields), limit?.output),
    input: vision === undefined ? undefined : vision ? defaultInput : textInput,
    reasoning: boolean(...fields(reasoningFields)) ?? parameters?.some(param => /^(?:reasoning|include_reasoning|reasoning_effort)$/.test(param)),
    thinkingLevelMap: fields(thinkingFields).map(thinkingMap).find(value => value !== undefined) };
}

export function resolveCapabilities(id: string, manual: ModelOverrides = {}, learnedTextOnly = false,
    upstream: ModelOverrides = {}, modelsDev: ModelOverrides = {}) {
  const catalog = lookup(id);
  const sources = { manual, provider: upstream, catalog, modelsdev: modelsDev };
  const source = (key: keyof ModelOverrides) => (Object.keys(sources) as (keyof typeof sources)[])
    .find(name => sources[name]?.[key] !== undefined) ?? "default";
  const value = <K extends keyof ModelOverrides>(key: K) => manual[key] ?? upstream[key] ?? catalog?.[key] ?? modelsDev[key];
  const learned = learnedTextOnly && manual.input === undefined;
  const thinkingLevelMap: ThinkingLevelMap | null = value("thinkingLevelMap") ?? null;
  return {
    id, contextWindow: value("contextWindow") ?? 1_000_000, maxTokens: value("maxTokens") ?? 131_072,
    input: learned ? textInput : value("input") ?? defaultInput,
    reasoning: value("reasoning") ?? true, thinkingLevelMap,
    sources: { contextWindow: source("contextWindow"), maxTokens: source("maxTokens"),
      input: learned ? "learned" as const : source("input"),
      reasoning: source("reasoning"), thinkingLevelMap: source("thinkingLevelMap") },
  };
}
export type ModelCapabilities = ReturnType<typeof resolveCapabilities>;

export function gatewayCompat(id: string): Model<"openai-completions">["compat"] {
  const catalog = lookup(id);
  // Provider-specific wire formats are meaningful only on an exact completions match.
  const compat = catalog && exact.get(id) === catalog && hasApi(catalog, "openai-completions") ? catalog.compat : undefined;
  return { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: compat?.supportsReasoningEffort ?? true,
    maxTokensField: "max_tokens", thinkingFormat: compat?.thinkingFormat,
    requiresReasoningContentOnAssistantMessages: compat?.requiresReasoningContentOnAssistantMessages };
}

export function writeModelJson(path: string, value: unknown) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function openLegacyModelCapabilities(dir: string) {
  const path = join(dir, "model-capabilities.json");
  let saved: Record<string, StoredModelOverrides> = {};
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!validFile.check(data)) throw new Error("Invalid model-capabilities.json");
    saved = data;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return {
    get: (id: string) => Object.hasOwn(saved, id) ? saved[id] : undefined,
    save(id: string, values: StoredModelOverrides) {
      const next = { ...saved, [id]: values };
      if (!Object.keys(values).length) delete next[id];
      writeModelJson(path, next);
      saved = next;
    },
  };
}
