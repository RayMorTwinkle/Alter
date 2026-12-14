import { resolveCapabilities } from "@alter/core/model-capabilities";

export function modelChains(env: NodeJS.ProcessEnv) {
  const chains = new Map<string, string[]>();
  for (const [alias, value] of [["hub/task", env.ALTER_TASK_MODEL], ["hub/main", env.ALTER_MAIN_MODEL]] as const) {
    const ids = value?.split(",").map(id => id.trim()).filter(Boolean);
    if (ids?.length) chains.set(alias, ids);
  }
  return chains;
}

export function chainCapabilities(ids: string[]) {
  const models = ids.map(id => resolveCapabilities(id));
  return {
    contextWindow: Math.min(...models.map(model => model.contextWindow)),
    maxTokens: Math.min(...models.map(model => model.maxTokens)),
    input: models.every(model => model.input.includes("image")) ? ["text", "image"] : ["text"],
    reasoning: models.every(model => model.reasoning),
  };
}
