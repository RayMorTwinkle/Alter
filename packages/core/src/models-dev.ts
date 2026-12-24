import { readFileSync } from "node:fs";
import { join } from "node:path";
import { raceWithAbortSignal } from "@earendil-works/pi-ai/utils/abort";
import { record, upstreamCapabilities, writeModelJson, type ModelOverrides } from "./model-capabilities.ts";

const ttl = 24 * 60 * 60_000;

export function openModelsDev(dir: string, fetchCatalog: typeof fetch, now: () => number, changed: () => void) {
  const path = join(dir, "models.dev.json");
  let index = new Map<string, ModelOverrides>();
  let expiresAt = 0;
  let pending: Promise<void> | undefined;
  function install(data: unknown) {
    const catalog = record(data);
    if (!catalog) return false;
    const next = new Map<string, ModelOverrides>();
    for (const [provider, entry] of Object.entries(catalog)) {
      const models = record(record(entry)?.models);
      if (!models) continue;
      for (const [id, model] of Object.entries(models)) {
        if (!record(model)) continue;
        const caps = upstreamCapabilities(model);
        next.set(provider + "/" + id, caps);
        for (const name of [id, id.slice(id.lastIndexOf("/") + 1)]) {
          if (!next.has(name)) next.set(name, caps);
        }
      }
    }
    if (!next.size) return false;
    index = next;
    return true;
  }
  try {
    const cache = record(JSON.parse(readFileSync(path, "utf8")));
    if (typeof cache?.fetchedAt === "number" && cache.fetchedAt + ttl > now() && install(cache.data)) expiresAt = cache.fetchedAt + ttl;
  } catch { /* The public catalog is optional. */ }

  return {
    get: (id: string) => index.get(id) ?? index.get(id.slice(id.lastIndexOf("/") + 1)),
    load() {
      if (pending || now() < expiresAt) return pending;
      const signal = AbortSignal.timeout(5000);
      async function fetchData() {
        const response = await fetchCatalog("https://models.dev/api.json", { signal });
        if (response.ok) return response.json();
        await response.body?.cancel();
      }
      pending = (async () => {
        let success = false;
        try {
          const data: unknown = await raceWithAbortSignal(fetchData(), signal);
          success = install(data);
          if (success) writeModelJson(path, { fetchedAt: now(), data });
        } catch { /* Continue with the other capability sources. */ }
        expiresAt = now() + (success ? ttl : 5 * 60_000);
        if (success) changed();
        else if (index.size) { index = new Map(); changed(); }
      })().finally(() => { pending = undefined; });
      return pending;
    },
  };
}
