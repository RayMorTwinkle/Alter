import { AdapterError } from "./types.ts";
import { check, fields } from "./config.ts";
import type { AdapterCreate, AdapterPreset, CliConfig } from "./types.ts";

export const adapterPresets: AdapterPreset[] = [
  { id: "github", name: "GitHub", kind: "cli", description: "通过 GitHub CLI 访问仓库、议题和拉取请求。",
    authMethods: ["gh", "token"], variants: ["full", "readonly"] },
];

const githubEffects: NonNullable<CliConfig["effects"]> = {
  read: [["pr", "view"], ["pr", "list"], ["pr", "diff"], ["pr", "checks"], ["pr", "status"],
    ["issue", "view"], ["issue", "list"], ["issue", "status"], ["repo", "view"], ["repo", "list"],
    ["run", "view"], ["run", "list"], ["search"], ["api", "--method", "GET"], ["release", "list"],
    ["release", "view"], ["status"], ["browse", "-n"]],
  irreversible: [["pr", "merge"], ["pr", "close"], ["issue", "close"], ["issue", "delete"], ["repo", "delete"],
    ["repo", "archive"], ["release", "delete"], ["run", "cancel"]],
};

export function presetConfig(presetId: string, input: Record<string, unknown>): AdapterCreate {
  const preset = adapterPresets.find(p => p.id === presetId);
  if (!preset) throw new AdapterError(404, "Unknown adapter preset");
  fields(input, "auth token variant id name");
  const { auth, token, variant = "full", id = preset.id, name = preset.name } = input;
  check(auth === "gh" || auth === "token", "Expected gh or token authentication");
  check(variant === "readonly" || variant === "full", "Expected readonly or full variant");
  if (auth === "token") check(typeof token === "string" && token.trim(), "Expected GitHub token");
  else check(token === undefined, "Unexpected token for gh authentication");
  check(typeof id === "string" && typeof name === "string", "Expected preset ID and name");
  return { kind: "cli", id, name, config: { command: "gh", effects: githubEffects,
    ...(variant === "readonly" && { readOnly: true }),
    ...(auth === "token" && { env: { GH_TOKEN: "{{secret:GITHUB_TOKEN}}" } }) },
    ...(typeof token === "string" ? { secrets: { GITHUB_TOKEN: token.trim() } } : {}) };
}
