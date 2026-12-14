import type { Duplex } from "node:stream";
import { brainOfflinePayload, type BrainConnection } from "@alter/node-protocol";
import type { relayServer } from "@alter/node-protocol/relay";
import { fork, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { repoRoot } from "@alter/server/gateway-trust";
import { HttpError } from "@alter/server/static";
import type { User } from "./accounts.ts";
import { publicCapabilities, modelChains } from "./model-chains.ts";
import { instanceModelToken, modelProxyPath } from "./model-credentials.ts";

export type Target = { port?: number; secret: string; connect?: () => Duplex };
export class BrainUnavailable extends HttpError {
  readonly brain: BrainConnection;
  constructor(brain: BrainConnection) { super(503, brainOfflinePayload().error); this.brain = brain; }
}
type BrainHost = Pick<BrainConnection, "name" | "platform" | "lastSeenAt">;

function instanceSettings(env: NodeJS.ProcessEnv, user: User, browser: string, modelUrl: string) {
  const { ALTER_TURN_KEY_ID, ALTER_TURN_API_TOKEN, ...settings } = env;
  for (const key of Object.keys(settings)) if (/^ALTER_(ASR|TTS)_/.test(key)) delete settings[key];
  if (user.role !== "admin") {
    const chains = modelChains(env);
    settings.ALTER_MAIN_MODEL = chains.has("hub/main") ? "hub/main" : "";
    settings.ALTER_TASK_MODEL = chains.has("hub/task") ? "hub/task" : "";
    settings.ALTER_LLM_ALIASES = JSON.stringify(Object.fromEntries(
      Array.from(chains, ([alias, ids]) => [alias, publicCapabilities(ids[0]!)])));
  }
  return { ...settings, ALTER_USER_ID: user.id, ALTER_AUTH: "gateway", ALTER_BROWSER: browser, ALTER_LLM_BASE_URL: modelUrl };
}

export function brainEnv(env: NodeJS.ProcessEnv, user: User, origin: string) {
  const settings = instanceSettings(env, user, "node", origin + modelProxyPath);
  return Object.fromEntries(Object.entries(settings).filter(([key, value]) =>
    value !== undefined && /^ALTER_/.test(key) && !/KEY|SECRET|PASSWORD|TOKEN|FEISHU|MAIL|ADMIN/.test(key) &&
    !/^ALTER_(?:DATA_DIR|GATEWAY_|INSTANCE_|WEB_|DESKTOP_|DEPLOY_|BRAIN_RUNTIME|RUNTIME)/.test(key)));
}
export type InstanceOptions = {
  adminPort: number; gatewayPort: number; secret: string; usersDir: string; env: NodeJS.ProcessEnv;
  entry?: string; backoffMs?: number;
};
type Slot = {
  status: "starting" | "running" | "backoff" | "stopping"; failures: number;
  child?: ChildProcess; ended?: Promise<void>; timer?: NodeJS.Timeout;
};

export function manageInstances(options: InstanceOptions) {
  const slots = new Map<string, Slot>();
  const relays = new Map<string, { relay: ReturnType<typeof relayServer>; secret: string }>();
  const hosts = new Map<string, BrainHost>();
  const cloudSeen = new Map<string, { online: boolean; lastSeenAt?: number }>();
  const transitions = new Set<string>();
  let closing = false;
  const managed = (user: User) => user.port !== null || options.env.ALTER_RUNTIME === "development";
  function brainStatus(user: User): BrainConnection {
    const location = user.brain;
    const cloud = cloudSeen.get(user.id);
    const online = !closing && !user.disabled && !transitions.has(user.id) && (location === "local"
      ? relays.has(user.id) : location === "cloud" && cloud?.online !== false);
    const host = location === "local" ? hosts.get(user.id) : location === "cloud" ? { lastSeenAt: cloud?.lastSeenAt } : undefined;
    return { location, online, name: host?.name, platform: host?.platform, lastSeenAt: online ? undefined : host?.lastSeenAt };
  }
  function cloudReachable(user: User, online: boolean) {
    if (user.brain === "cloud") cloudSeen.set(user.id, { online, lastSeenAt: online ? Date.now() : cloudSeen.get(user.id)?.lastSeenAt });
  }
  async function cloudRss({ port, secret }: Target & { port: number }) {
    const res = await fetch(`http://127.0.0.1:${port}/api/gateway/instance`, {
      headers: { "X-Alter-Gateway-Secret": secret }, signal: AbortSignal.timeout(1000), redirect: "error",
    });
    if (!res.ok) throw new Error("Instance unavailable");
    const data = await res.json();
    if (!Number.isSafeInteger(data.rss)) throw new Error("Missing RSS");
    return data.rss as number;
  }
  function target(user: User): Target & { port: number } {
    if (user.port === null) return { port: options.adminPort, secret: options.secret };
    return { port: user.port, secret: createHmac("sha256", options.secret).update(user.id).digest("hex") };
  }
  function launch(user: User, slot: Slot) {
    const started = Date.now();
    slot.status = "starting";
    cloudReachable(user, false);
    const browser = options.env.ALTER_BROWSER === "off" || options.env.ALTER_BROWSER === "local" ? "off" : "node";
    const instance = target(user);
    const env: NodeJS.ProcessEnv = instanceSettings(options.env, user, browser, `http://127.0.0.1:${options.gatewayPort}${modelProxyPath}`);
    for (const key of Object.keys(env)) {
      if (/^ALTER_(FEISHU_|MAIL_|ADMIN_|WEB_PASSWORD$)/.test(key)) env[key] = "";
    }
    Object.assign(env, { ALTER_DATA_DIR: join(options.usersDir, user.id),
      ALTER_WEB_HOST: "127.0.0.1", ALTER_WEB_PORT: String(instance.port), ALTER_GATEWAY_SECRET: instance.secret,
      ALTER_LLM_API_KEY: instanceModelToken(options.secret, user.id) });
    if (user.port === null) Object.assign(env, { ALTER_LLM_BASE_URL: options.env.ALTER_LLM_BASE_URL,
      ALTER_LLM_API_KEY: options.env.ALTER_LLM_API_KEY });
    const child = fork(options.entry ?? join(repoRoot, "packages/server/src/main.ts"), [], {
      execArgv: [], cwd: repoRoot, env, stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    slot.child = child;
    // Only the process we launched may declare its port ready (it might already be occupied).
    const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000).unref();
    child.on("message", msg => {
      if (msg === "ready" && slot.status === "starting") { slot.status = "running"; cloudReachable(user, true); clearTimeout(timeout); }
    });
    child.on("error", error => console.error("Instance process error", user.id, error.message));
    slot.ended = new Promise(resolve => child.once("close", (code, signal) => {
      clearTimeout(timeout);
      slot.child = undefined;
      cloudReachable(user, false);
      if (!closing && slot.status !== "stopping") {
        if (Date.now() - started > 60_000) slot.failures = 0;
        const wait = Math.min(60_000, (options.backoffMs ?? 500) * 2 ** Math.min(10, slot.failures++));
        slot.status = "backoff";
        console.warn("Instance exited, retrying", user.id, code ?? signal, wait);
        slot.timer = setTimeout(() => launch(user, slot), wait).unref();
      }
      resolve();
    }));
  }
  function start(user: User) {
    if (closing || user.disabled) throw new HttpError(503, "Instance unavailable");
    if (!managed(user) || user.brain !== "cloud" || transitions.has(user.id)) return;
    let slot = slots.get(user.id);
    if (!slot) {
      slot = { status: "starting", failures: 0 };
      slots.set(user.id, slot);
      launch(user, slot);
    }
    return slot;
  }
  async function stop(id: string) {
    const slot = slots.get(id);
    if (!slot) return;
    slot.status = "stopping";
    clearTimeout(slot.timer);
    if (slot.child) {
      const child = slot.child;
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      try { await slot.ended; } finally { clearTimeout(force); }
    }
    if (slots.get(id) === slot) slots.delete(id);
  }
  function disconnectRelay(id: string) { relays.get(id)?.relay.close(); }
  return {
    start, stop, disconnectRelay, usersDir: options.usersDir,
    stopped: (id: string) => !slots.has(id),
    brainStatus, cloudReachable,
    async checkBrain(user: User) {
      if (user.brain === "cloud" && !managed(user) && !transitions.has(user.id)) {
        const online = await cloudRss(target(user)).then(() => true, () => false);
        cloudReachable(user, online);
      }
      return brainStatus(user);
    },
    setBrainHost(id: string, host: BrainHost) { hosts.set(id, host); },
    relaySeen(id: string) {
      const host = hosts.get(id);
      if (host) host.lastSeenAt = Date.now();
    },
    async transition<T>(id: string, work: () => Promise<T>) {
      if (closing || transitions.has(id)) throw new HttpError(409, "Brain 正在迁移，请稍后重试");
      transitions.add(id);
      try { return await work(); } finally { transitions.delete(id); }
    },
    attachRelay(id: string, relay: ReturnType<typeof relayServer>, secret: string, host: BrainHost) {
      if (closing || transitions.has(id)) { relay.close(); return; }
      disconnectRelay(id);
      relays.set(id, { relay, secret });
      hosts.set(id, { ...hosts.get(id), ...host, lastSeenAt: Date.now() });
      relay.onClose(() => { if (relays.get(id)?.relay === relay) relays.delete(id); });
      return true;
    },
    async ready(user: User, waitMs = 15_000) {
      if (closing || user.disabled) throw new HttpError(503, "Instance unavailable");
      if (user.brain === "none") throw new BrainUnavailable(brainStatus(user));
      if (user.brain === "local") {
        const online = relays.get(user.id);
        if (!online || transitions.has(user.id)) throw new BrainUnavailable(brainStatus(user));
        return { secret: online.secret, connect: online.relay.open };
      }
      if (transitions.has(user.id)) throw new BrainUnavailable(brainStatus(user));
      const slot = start(user);
      if (slot) {
        const deadline = Date.now() + waitMs;
        while (slot.status === "starting" && Date.now() < deadline) await delay(50);
        if (slot.status !== "running") throw new BrainUnavailable(brainStatus(user));
      }
      return target(user);
    },
    async info(user: User) {
      if (user.brain === "none") return { port: null, status: "unavailable", rss: null, managed: false };
      if (user.brain === "local") return { port: user.port, status: relays.has(user.id) ? "running" : "unavailable", rss: null, managed: false };
      const instance = target(user);
      let status = managed(user) ? slots.get(user.id)?.status ?? "stopped" : "external";
      let rss: number | null = null;
      if (status === "running" || status === "external") {
        try {
          rss = await cloudRss(instance);
          status = "running";
        } catch { status = "unavailable"; }
      }
      return { port: instance.port, status, rss, managed: managed(user) };
    },
    async close() { closing = true; for (const id of relays.keys()) disconnectRelay(id); await Promise.all([...slots.keys()].map(stop)); },
  };
}
export type Instances = ReturnType<typeof manageInstances>;
