import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openSecrets } from "@alter/adapters";
import { arr, bool, compile, int, lit, nullable, obj, oneOf, opt, str, unknown, type Static } from "@earendil-works/pi-schema";
import { thinkingLevels, type gatewayConfig } from "./config.ts";
import { capabilitySnapshot, modelOverrideSchema, openLegacyModelCapabilities, record, resolveCapabilities,
  upstreamCapabilities, writeModelJson, type ModelCapabilities, type ModelOverrides } from "./model-capabilities.ts";
import { containsKey, fetchModel, modelEndpointReachable, modelId, ModelPoolError, modelProxyPath, noModel, requestModelJson,
  type ModelCooldown, type ModelFetch } from "./model-upstream.ts";
import { migrateModelHistory } from "./model-migration.ts";
import { openModelsDev } from "./models-dev.ts";

const idField = str({ minLength: 1, maxLength: 512 });
const nameField = str({ minLength: 1, maxLength: 128 });
const addressField = str({ minLength: 1, maxLength: 2048 });
const keyField = str({ maxLength: 8192, pattern: "^[\\x20-\\x7e]*$" });
const ref = obj({ provider: idField, model: idField, thinking: opt(oneOf(thinkingLevels)) });
const chainsSchema = obj({ main: arr(ref), task: arr(ref) });
const storedModel = obj({ id: idField, enabled: bool(), raw: opt(unknown()), overrides: opt(modelOverrideSchema),
  manual: opt(lit(true)), learnedTextOnly: opt(lit(true)) });
const storedProvider = obj({ id: idField, name: nameField, baseUrl: addressField, modelsFetchedAt: nullable(int({ minimum: 0 })),
  models: arr(storedModel), error: opt(str()) });
const fileSchema = obj({ opaque: opt(lit(true)), providers: arr(storedProvider), chains: opt(chainsSchema) });
const validFile = compile(fileSchema);
const createInput = compile(obj({ name: nameField, baseUrl: addressField, apiKey: keyField }));
const patchInput = compile(obj({ name: opt(nameField), baseUrl: opt(addressField), apiKey: opt(keyField) }));
const modelInput = compile(obj({ id: idField }));
const modelPatch = compile(obj({ enabled: opt(bool()), overrides: opt(modelOverrideSchema) }));
const chainInput = compile(chainsSchema);
const testInput = compile(obj({ model: opt(idField) }));

export type ModelPoolRef = Static<typeof ref>;
export type ModelPoolChains = Static<typeof chainsSchema>;
type PoolFile = Static<typeof fileSchema>;
type StoredProvider = Static<typeof storedProvider>;
type StoredModel = Static<typeof storedModel>;
type Environment = ReturnType<ReturnType<typeof gatewayConfig>["environmentModels"]>;
export type ModelPoolProvider = {
  id: string; name: string; baseUrl: string; readonly: boolean; opaque?: true; key: { set: boolean; last4?: string };
  models: { id: string; enabled: boolean; thinkingLocked?: true; capabilities: ModelCapabilities; cooldown?: ModelCooldown }[]; fetchedAt?: number; error?: string;
};
export type ModelPoolView = { providers: ModelPoolProvider[]; chains: ModelPoolChains };
export type ModelPoolOptions = { fetch?: typeof fetch; providerFetch?: ModelFetch; now?: () => number };

function normalizeUrl(value: string) {
  const url = URL.parse(value.trim());
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ModelPoolError(400, "请输入 HTTP(S) Base URL，地址不能包含凭证、查询参数或片段");
  }
  return url.href.replace(/\/+$/, "");
}

function providerName(value: string) {
  const name = value.trim();
  if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new ModelPoolError(400, "无效的供应商名称");
  return name;
}

function idForModel(id: unknown): string {
  if (!modelId(id)) throw new ModelPoolError(400, "无效的模型 ID");
  return id;
}

function withChains(chains: ModelPoolChains, filter: (ref: ModelPoolRef) => boolean): ModelPoolChains {
  return { main: chains.main.filter(filter), task: chains.task.filter(filter) };
}

function modelHealth(now: () => number) {
  let state: { cooldown: ModelCooldown; retried?: ModelCooldown } | undefined;
  const read = () => state && state.cooldown.until > now() ? state.cooldown : undefined;
  return { read, begin() {
    const cooldown = read();
    if (cooldown) return { cooldown } as const;
    const observed = state?.cooldown;
    return { finish(reason?: ModelCooldown["reason"]) {
      if (!reason) {
        if (observed && (state?.cooldown === observed || state?.retried === observed)) state = undefined;
        return;
      }
      // In-flight requests from one retry window count as one failure.
      if (state?.cooldown !== observed) return;
      const durationMs = observed ? Math.min(observed.durationMs * 2, 60 * 60_000) : 10 * 60_000;
      state = { retried: observed, cooldown: { reason, durationMs, until: now() + durationMs } };
    } };
  } };
}

type EnvironmentModels = Pick<Environment, "main" | "task" | "aliases">;

function isAlias(env: EnvironmentModels, provider: string, model: string) {
  return provider === "env" && !!env.aliases &&
    (Object.hasOwn(env.aliases, model) || env.main.includes(model) || env.task.includes(model));
}

function clearAliasThinking(env: EnvironmentModels, chains: ModelPoolChains) {
  let changed = false;
  for (const ref of [...chains.main, ...chains.task]) {
    if (ref.thinking !== undefined && isAlias(env, ref.provider, ref.model)) {
      delete ref.thinking;
      changed = true;
    }
  }
  return changed;
}

export function prepareModelPool(dir: string, environment: EnvironmentModels) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "models.json");
  let state: PoolFile = { providers: [] };
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!validFile.check(data) || data.providers.some(provider => provider.id === "env")) throw new Error("Invalid models.json");
    chmodSync(path, 0o600);
    state = data;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (!!environment.aliases !== !!state.opaque) {
    const opaque = !!environment.aliases;
    if (opaque) migrateModelHistory(dir);
    if (state.chains) {
      for (const role of ["main", "task"] as const) {
        let replaced = false;
        state.chains[role] = state.chains[role].flatMap(ref => {
          if (ref.provider !== "env") return [ref];
          if (replaced) return [];
          replaced = true;
          return environment[role].map(model => ({ provider: "env", model }));
        });
      }
    }
    if (opaque) state.opaque = true;
    else delete state.opaque;
    writeModelJson(path, state);
  } else if (state.chains && clearAliasThinking(environment, state.chains)) {
    writeModelJson(path, state);
  }
  return { path, state };
}

export function openModelPool(dir: string, readEnv: () => Environment, changed: () => void, options: ModelPoolOptions = {}) {
  let environment = readEnv();
  const prepared = prepareModelPool(dir, environment);
  const path = prepared.path;
  let state = prepared.state;
  let secretStore: ReturnType<typeof openSecrets> | undefined;
  const secrets = () => secretStore ??= openSecrets(dir, "model-secrets.json");
  const legacy = openLegacyModelCapabilities(dir);
  const now = options.now ?? Date.now;
  const send = options.providerFetch ?? fetchModel;
  const catalog = openModelsDev(dir, options.fetch ?? fetch, now, changed);
  let envCatalog: { models?: Map<string, Record<string, unknown>>; modelsFetchedAt?: number; error?: string } = {};
  const refreshes = new Map<string, object>();
  const health = new Map<string, Map<string, ReturnType<typeof modelHealth>>>();

  function trackedModel({ provider, model }: ModelPoolRef) {
    const models = health.get(provider) ?? new Map<string, ReturnType<typeof modelHealth>>();
    health.set(provider, models);
    const tracker = models.get(model) ?? modelHealth(now);
    models.set(model, tracker);
    return tracker;
  }
  function cooldownField(provider: string, model: string) {
    const cooldown = health.get(provider)?.get(model)?.read();
    return cooldown ? { cooldown } : {};
  }
  function pruneHealth(provider: string, models: readonly { id: string }[]) {
    const trackers = health.get(provider);
    if (trackers) for (const id of trackers.keys()) if (!models.some(model => model.id === id)) trackers.delete(id);
  }

  function envProvider(): StoredProvider | undefined {
    const { baseUrl, apiKey, main, task } = environment;
    const ids = environment.aliases && envCatalog.models ? envCatalog.models.keys() : [...main, ...task];
    if (baseUrl || apiKey || main.length || task.length) return { id: "env", name: "默认", baseUrl,
      modelsFetchedAt: envCatalog.modelsFetchedAt ?? null, error: envCatalog.error,
      models: Array.from(new Set(ids), id => ({ id, enabled: !!baseUrl, raw: envCatalog.models?.get(id) ?? environment.aliases?.[id] })) };
  }
  const providers = () => {
    const env = envProvider();
    return env ? [env, ...state.providers] : state.providers;
  };
  const getProvider = (id: string) => id === "env" ? envProvider() : state.providers.find(provider => provider.id === id);
  const key = (id: string) => {
    const value = id === "env" ? environment.apiKey : secrets().get(id);
    return typeof value === "string" ? value : "";
  };
  function checkProvider(id: string, writable = false) {
    if (writable && id === "env") throw new ModelPoolError(403, "默认供应商由环境变量管理");
    const provider = getProvider(id);
    if (!provider) throw new ModelPoolError(404, "找不到供应商");
    return provider;
  }
  function checkModel(provider: StoredProvider, id: string) {
    const model = provider.models.find(model => model.id === id);
    if (!model) throw new ModelPoolError(404, "找不到模型");
    return model;
  }
  function resolveModel({ provider, model }: ModelPoolRef) {
    const target = getProvider(provider);
    const item = target?.models.find(item => item.id === model && item.enabled);
    if (target?.baseUrl && item && (provider !== "env" || !containsKey(model, environment.apiKey))) return { target, item };
  }
  const effectiveChains = () => withChains(state.chains ?? {
    main: environment.main.map(model => ({ provider: "env", model })), task: environment.task.map(model => ({ provider: "env", model })),
  }, ref => !!resolveModel(ref));
  function capabilities(provider: string, model: StoredModel) {
    if (isAlias(environment, provider, model.id)) return resolveCapabilities(model.id, {}, false, upstreamCapabilities(model.raw));
    const previous = provider === "env" ? legacy.get(model.id) : undefined;
    return resolveCapabilities(model.id, model.overrides ?? previous, model.learnedTextOnly ?? previous?.learnedTextOnly,
      upstreamCapabilities(model.raw), catalog.get(model.id));
  }
  function loadCatalog() {
    if (state.providers.some(provider => provider.models.length) || environment.main.length || environment.task.length) return catalog.load();
  }
  function syncEnvironment() {
    const next = readEnv();
    if (JSON.stringify(next) !== JSON.stringify(environment)) {
      if (next.baseUrl !== environment.baseUrl || next.apiKey !== environment.apiKey) health.delete("env");
      environment = next;
      envCatalog = {};
      pruneHealth("env", envProvider()?.models ?? []);
      changed();
    }
    void loadCatalog();
  }
  function connected(provider: StoredProvider) {
    return { baseUrl: provider.baseUrl, apiKey: key(provider.id) };
  }
  function visible(provider: StoredProvider): ModelPoolProvider {
    const apiKey = key(provider.id);
    const baseUrl = URL.parse(provider.baseUrl);
    if (baseUrl) baseUrl.search = "";
    const opaque = provider.id === "env" && environment.aliases;
    const url = baseUrl?.href.replace(/\/+$/, "") ?? "";
    return { id: provider.id, name: provider.name, ...(opaque && { opaque: true as const }), baseUrl: opaque || containsKey(url, apiKey) ? "" : url, readonly: provider.id === "env",
      key: { set: !!apiKey, last4: !opaque && apiKey.length > 4 ? apiKey.slice(-4) : undefined }, fetchedAt: provider.modelsFetchedAt ?? undefined, error: provider.error,
      models: provider.models.filter(model => !containsKey(model.id, apiKey)).map(model => modelView(provider, model)) };
  }
  const modelView = (provider: StoredProvider, model: StoredModel) => ({ id: model.id, enabled: model.enabled,
    ...(isAlias(environment, provider.id, model.id) && { thinkingLocked: true as const }),
    capabilities: capabilities(provider.id, model), ...cooldownField(provider.id, model.id) });
  function save(next: PoolFile, secret?: { id: string; value: string | null }) {
    const previous = secret && key(secret.id);
    if (secret?.value) secrets().patch({ [secret.id]: secret.value });
    try {
      writeModelJson(path, next);
      if (secret?.value === null && previous) {
        try { secrets().patch({ [secret.id]: null }); }
        catch (error) { writeModelJson(path, state); throw error; }
      }
    } catch (error) {
      if (secret?.value) secrets().patch({ [secret.id]: previous || null });
      throw error;
    }
    for (const id of health.keys()) {
      if (id === "env") continue;
      const provider = next.providers.find(provider => provider.id === id);
      if (!provider || getProvider(id)?.baseUrl !== provider.baseUrl || (secret?.id === id && (secret.value ?? "") !== previous)) health.delete(id);
      else pruneHealth(id, provider.models);
    }
    state = next;
    changed();
    void loadCatalog();
  }
  function saveProvider(provider: StoredProvider, next = { ...state }, secret?: { id: string; value: string | null }) {
    next.providers = next.providers.map(old => old.id === provider.id ? provider : old);
    save(next, secret);
  }
  async function fetchModels(conn: ReturnType<typeof connected>, fetchList = send) {
    try {
      const data = (await requestModelJson(fetchList, conn, "/models"))?.data;
      if (!Array.isArray(data)) throw new ModelPoolError(400, "模型供应商未返回有效的模型列表");
      const models = new Map<string, Record<string, unknown>>();
      for (const row of data) {
        const item = record(row);
        if (item && modelId(item.id) && !containsKey(item.id, conn.apiKey)) {
          const raw = capabilitySnapshot(item);
          if (!containsKey(JSON.stringify(raw), conn.apiKey)) models.set(item.id, raw);
          else models.set(item.id, {});
        }
      }
      return { models, modelsFetchedAt: now() };
    } catch (error) {
      return { error: error instanceof ModelPoolError ? error.message : "无法拉取模型列表" };
    }
  }
  async function refreshEnvironment() {
    const provider = checkProvider("env");
    if (!provider.baseUrl) throw new ModelPoolError(400, noModel);
    const snapshot = environment;
    const result = await fetchModels(connected(provider), fetchModel);
    syncEnvironment();
    if (snapshot === environment) {
      envCatalog = { ...envCatalog, ...result, error: result.error };
      changed();
    }
  }
  function setModel(provider: StoredProvider, model: StoredModel) {
    const next = { ...state };
    if (!model.enabled && next.chains) next.chains = withChains(next.chains, ref => ref.provider !== provider.id || ref.model !== model.id);
    saveProvider({ ...provider, models: provider.models.map(old => old.id === model.id ? model : old) }, next);
    return visible(checkProvider(provider.id));
  }
  function legacyRefs() {
    syncEnvironment();
    const { main, task } = effectiveChains();
    const refs = new Map<string, ModelPoolRef>();
    for (const ref of [...main, ...task]) if (!refs.has(ref.model)) refs.set(ref.model, ref);
    return refs;
  }
  function legacyCapabilities(ref: ModelPoolRef) {
    const entry = resolveModel(ref)!;
    const caps = capabilities(ref.provider, entry.item);
    const source = <T extends ModelCapabilities["sources"]["input"]>(value: T) => value === "provider" || value === "modelsdev" ? "catalog" : value;
    return { ...caps, ...cooldownField(ref.provider, ref.model), sources: { contextWindow: source(caps.sources.contextWindow), maxTokens: source(caps.sources.maxTokens),
      input: source(caps.sources.input), reasoning: source(caps.sources.reasoning), thinkingLevelMap: source(caps.sources.thinkingLevelMap) } };
  }

  let refreshing: Promise<void> | undefined;
  return {
    syncEnvironment, loadCatalog,
    refreshAliases() {
      if (environment.aliases && environment.baseUrl) return refreshing ??= refreshEnvironment().finally(() => { refreshing = undefined; });
    },
    async reachable(mainModel: string, taskModel: string) {
      const chains = effectiveChains();
      const probes = new Map<string, Promise<boolean>>();
      const deadline = AbortSignal.timeout(2500);
      function probe(ref: ModelPoolRef) {
        const { target } = resolveModel(ref)!;
        const connection = connected(target);
        const url = URL.parse(connection.baseUrl);
        const path = url?.pathname.replace(/\/+$/, "") === modelProxyPath ? "/health" : "/models";
        const key = JSON.stringify([connection.baseUrl, connection.apiKey]);
        let pending = probes.get(key);
        if (!pending) {
          pending = modelEndpointReachable(ref.provider === "env" ? fetchModel : send, connection, path, deadline);
          probes.set(key, pending);
        }
        return pending;
      }
      async function check(refs: ModelPoolRef[], id: string) {
        const targets = id === "chain" ? refs : refs.filter(ref => ref.model === id).slice(0, 1);
        const results = await Promise.all(targets.map(probe));
        return !results.length || results.some(Boolean);
      }
      const results = await Promise.all([check(chains.main, mainModel), check(chains.task, taskModel)]);
      return results.every(Boolean);
    },
    candidates(role: keyof ModelPoolChains, includeEnabled = false) {
      const refs = effectiveChains()[role];
      if (includeEnabled) {
        const selected = new Set(refs.map(ref => JSON.stringify([ref.provider, ref.model])));
        for (const provider of providers()) for (const model of provider.models) {
          const ref = { provider: provider.id, model: model.id };
          if (!selected.has(JSON.stringify([ref.provider, ref.model])) && resolveModel(ref)) refs.push(ref);
        }
      }
      return refs.map(ref => {
        const { target, item } = resolveModel(ref)!;
        return { ref, thinkingLocked: isAlias(environment, ref.provider, ref.model), ...connected(target), capabilities: capabilities(ref.provider, item), health: trackedModel(ref),
          fetch: ref.provider === "env" ? undefined : send };
      });
    },
    learnTextOnly(ref: ModelPoolRef, baseUrl: string) {
      const provider = getProvider(ref.provider);
      const model = provider?.models.find(model => model.id === ref.model);
      if (!provider || !model || provider.baseUrl !== baseUrl) return;
      if (ref.provider === "env") {
        const previous = legacy.get(ref.model);
        if (!previous?.learnedTextOnly) {
          legacy.save(ref.model, { ...previous, learnedTextOnly: true });
          changed();
        }
      } else if (!model.learnedTextOnly) setModel(provider, { ...model, learnedTextOnly: true });
    },
    legacy: {
      dataDir: dir,
      list: () => Array.from(legacyRefs().values(), legacyCapabilities),
      get(id: string) {
        const ref = legacyRefs().get(id);
        return ref ? legacyCapabilities(ref) : resolveCapabilities(id);
      },
      replace(id: string, values: ModelOverrides) {
        const ref = legacyRefs().get(id);
        if (!ref || isAlias(environment, ref.provider, id)) return;
        if (ref.provider === "env") {
          legacy.save(id, { ...values, ...(legacy.get(id)?.learnedTextOnly && { learnedTextOnly: true }) });
          changed();
        } else {
          const { target, item } = resolveModel(ref)!;
          setModel(target, { ...item, overrides: values });
        }
        return legacyCapabilities(ref);
      },
    },
    view(): ModelPoolView {
      syncEnvironment();
      return { providers: providers().map(visible), chains: effectiveChains() };
    },
    async create(input: unknown) {
      if (!createInput.check(input)) throw new ModelPoolError(400, "需要 name、baseUrl 和 apiKey");
      const name = providerName(input.name), baseUrl = normalizeUrl(input.baseUrl), apiKey = input.apiKey.trim();
      if ([name, baseUrl].some(value => containsKey(value, apiKey))) throw new ModelPoolError(400, "请将密钥单独填入 apiKey");
      const id = randomUUID();
      const result = await fetchModels({ baseUrl, apiKey });
      const provider: StoredProvider = { id, name, baseUrl, modelsFetchedAt: result.modelsFetchedAt ?? null, error: result.error,
        models: Array.from(result.models ?? [], ([id, raw]) => ({ id, raw, enabled: false })) };
      save({ ...state, providers: [...state.providers, provider] }, apiKey ? { id, value: apiKey } : undefined);
      await loadCatalog();
      return visible(checkProvider(id));
    },
    patch(id: string, input: unknown) {
      const provider = checkProvider(id, true);
      if (!patchInput.check(input)) throw new ModelPoolError(400, "无效的供应商设置");
      const name = input.name === undefined ? provider.name : providerName(input.name);
      const baseUrl = input.baseUrl === undefined ? provider.baseUrl : normalizeUrl(input.baseUrl);
      const apiKey = input.apiKey?.trim() ?? key(id);
      if ([name, baseUrl, ...provider.models.map(model => model.id)].some(value => containsKey(value, apiKey))) {
        throw new ModelPoolError(400, "请将密钥单独填入 apiKey");
      }
      const next = { ...provider, name, baseUrl };
      if (baseUrl !== provider.baseUrl) {
        next.modelsFetchedAt = null;
        next.models = next.models.map(({ raw: _raw, learnedTextOnly: _learned, ...model }) => model);
      }
      if (baseUrl !== provider.baseUrl || input.apiKey !== undefined) {
        refreshes.delete(id);
        next.error = undefined;
      }
      saveProvider(next, { ...state }, input.apiKey !== undefined ? { id, value: apiKey || null } : undefined);
      return visible(next);
    },
    remove(id: string) {
      checkProvider(id, true);
      refreshes.delete(id);
      save({ ...state, providers: state.providers.filter(provider => provider.id !== id),
        chains: state.chains && withChains(state.chains, ref => ref.provider !== id) }, { id, value: null });
    },
    async refresh(id: string) {
      if (id === "env") {
        syncEnvironment();
        await refreshEnvironment();
        await loadCatalog();
        return visible(checkProvider(id));
      }
      const provider = checkProvider(id, true);
      const refresh = {};
      refreshes.set(id, refresh);
      try {
        const result = await fetchModels(connected(provider));
        const current = checkProvider(id, true);
        if (refreshes.get(id) !== refresh) return visible(current);
        const next = { ...current, error: result.error };
        if (result.models) {
          const models = new Map(current.models.map(model => [model.id, model]));
          const removed = new Set(provider.models.filter(model => !models.has(model.id)).map(model => model.id));
          next.modelsFetchedAt = result.modelsFetchedAt;
          next.models = Array.from(result.models).filter(([id]) => !removed.has(id)).map(([id, raw]) =>
            ({ ...(models.get(id) ?? { id, enabled: false }), raw }));
          for (const model of current.models) {
            if (!result.models.has(model.id) && (model.enabled || model.manual || model.overrides || model.learnedTextOnly)) {
              next.models.push(model);
            }
          }
        }
        saveProvider(next);
        await loadCatalog();
        return visible(checkProvider(id));
      } finally { if (refreshes.get(id) === refresh) refreshes.delete(id); }
    },
    async addModel(id: string, input: unknown) {
      const provider = checkProvider(id, true);
      if (!modelInput.check(input)) throw new ModelPoolError(400, "需要模型 ID");
      const model = { id: idForModel(input.id), enabled: true, manual: true as const };
      if (containsKey(model.id, key(id))) throw new ModelPoolError(400, "模型 ID 不能包含密钥");
      if (provider.models.some(item => item.id === model.id)) throw new ModelPoolError(409, "模型已存在");
      saveProvider({ ...provider, models: [...provider.models, model] });
      await loadCatalog();
      return visible(checkProvider(id));
    },
    patchModel(id: string, model: string, input: unknown) {
      const provider = checkProvider(id, true), previous = checkModel(provider, model);
      if (!modelPatch.check(input)) throw new ModelPoolError(400, "无效的模型设置");
      return setModel(provider, { ...previous, ...input });
    },
    removeModel(id: string, model: string) {
      const provider = checkProvider(id, true);
      checkModel(provider, model);
      const next = { ...state };
      if (next.chains) next.chains = withChains(next.chains, ref => ref.provider !== id || ref.model !== model);
      saveProvider({ ...provider, models: provider.models.filter(item => item.id !== model) }, next);
      return visible(checkProvider(id));
    },
    setChains(input: unknown) {
      syncEnvironment();
      if (!chainInput.check(input)) throw new ModelPoolError(400, "无效的回退链或思考深度");
      if ([...input.main, ...input.task].some(ref => !resolveModel(ref))) {
        throw new ModelPoolError(400, "回退链只能引用已启用的模型");
      }
      if (environment.aliases) {
        for (const refs of [input.main, input.task]) {
          const ids = refs.filter(ref => ref.provider === "env").map(ref => ref.model);
          if (new Set(ids).size !== ids.length) throw new ModelPoolError(400, "服务端模型不能重复添加");
        }
      }
      const chains = structuredClone(input);
      clearAliasThinking(environment, chains);
      save({ ...state, chains });
      return effectiveChains();
    },
    async test(id: string, input: unknown) {
      syncEnvironment();
      const provider = checkProvider(id);
      if (!testInput.check(input)) throw new ModelPoolError(400, "无效的模型 ID");
      const model = input.model ?? provider.models.find(model => model.enabled)?.id ?? provider.models[0]?.id;
      if (!provider.baseUrl || !model) throw new ModelPoolError(400, noModel);
      checkModel(provider, model);
      const response = await requestModelJson(id === "env" ? fetchModel : send, connected(provider), "/chat/completions",
        { model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1, stream: false });
      if (!Array.isArray(response?.choices) || !response.choices.length) throw new ModelPoolError(400, "模型供应商未返回有效的对话响应");
      return { ok: true as const };
    },
  };
}

export type ModelPool = ReturnType<typeof openModelPool>;
