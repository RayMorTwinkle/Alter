import { resolveCapabilities } from "@alter/core/model-capabilities";

export function modelChains(env: NodeJS.ProcessEnv) {
  const chains = new Map<string, string[]>();
  for (const [alias, value] of [["hub/task", env.ALTER_TASK_MODEL], ["hub/main", env.ALTER_MAIN_MODEL]] as const) {
    const ids = value?.split(",").map(id => id.trim()).filter(Boolean);
    if (ids?.length) chains.set(alias, ids);
  }
  return chains;
}

// Provider-specific route missing from the bundled catalog. Keep private IDs inside Hub.
const textOnlyRoutes = new Set(["qwenwork/glm-5.4"]);

export function publicCapabilities(id: string) {
  const { contextWindow, maxTokens, input, reasoning } = resolveCapabilities(id, textOnlyRoutes.has(id) ? { input: ["text"] } : {});
  return { contextWindow, maxTokens, input, reasoning };
}

export function chainHealth(now: () => number) {
  const cooldown = new Map<string, number>();
  const imageCooldown = new Map<string, number>();
  const until = (id: string) => cooldown.get(id) ?? 0;
  const capabilities = (id: string) => {
    const caps = publicCapabilities(id);
    if ((imageCooldown.get(id) ?? 0) > now()) caps.input = ["text"];
    return caps;
  };
  return {
    current(ids: string[]) {
      const at = now();
      return capabilities(ids.find(id => until(id) <= at) ?? ids.reduce((a, b) => until(a) <= until(b) ? a : b));
    },
    candidates(ids: string[], images: boolean) {
      const at = now();
      return ids.filter(id => until(id) <= at && (!images || capabilities(id).input.includes("image")));
    },
    failed(id: string) { cooldown.set(id, now() + 30_000); },
    rejectedImages(id: string) { imageCooldown.set(id, now() + 30_000); },
  };
}

export function hasImages(messages: unknown) {
  return Array.isArray(messages) && messages.some(message => Array.isArray(message?.content) &&
    message.content.some((part: { type?: string }) => part?.type === "image_url" || part?.type === "input_image"));
}
