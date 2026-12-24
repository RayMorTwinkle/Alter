import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { brainNameHeader, brainPlatformHeader, protocolVersion, protocolVersionHeader } from "@alter/node-protocol";
import { archiveBrainData, restoreWindowsBrainLinks, unpackBrainArchive } from "@alter/node-protocol/brain-archive";
import { relayClient, relayMaxPayload } from "@alter/node-protocol/relay";
import WebSocket from "ws";
import { atomicWrite, loadConfig, lock, pair, serverOrigin, unpair, Unpaired } from "./config.ts";
import { networkErrorCode, upgradeProtocolError } from "./protocol.ts";
import { brainPythonPath } from "./python.ts";

type Claim = { userId: string; token: string; trustSecret: string; env: Record<string, string> };
type Brain = Claim & { server: string; port: number; runtimeVersion: string };
type Runtime = { version: string; size: number; sha256: string; entry: string };
export type BrainStatus = { enabled: boolean; running: boolean; relay: "connected" | "connecting" | "offline"; version?: string; port?: number; error?: string };
const offline: BrainStatus = { enabled: false, running: false, relay: "offline" };
const brainFile = (dir: string) => path.join(dir, "brain.json");
const pendingFile = (dir: string) => path.join(dir, "brain-claim.json");
const rootDir = (dir: string) => path.join(dir, "brain");
const dataDir = (dir: string) => path.join(rootDir(dir), "data");
const runtimeDir = (dir: string, version: string) => path.join(rootDir(dir), "runtime", version);
const statusFile = (dir: string) => path.join(rootDir(dir), "status.json");
const stopFile = (dir: string) => path.join(rootDir(dir), "stop");
const component = /^[\w.-]+$/;
const validVersion = (value: unknown): value is string =>
  typeof value === "string" && value !== "." && value !== ".." && component.test(value);

function readJson(file: string) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Brain 配置文件格式无效"); }
}

export function loadBrain(dir: string): Brain | undefined {
  const config = readJson(brainFile(dir));
  if (config === undefined) return;
  if (!validClaim(config) || !validVersion(config.runtimeVersion) || !Number.isInteger(config.port) ||
      config.port < 1 || config.port > 65535 || typeof config.server !== "string") throw new Error("brain.json 格式无效");
  serverOrigin(config.server);
  return { ...config, server: config.server, port: config.port, runtimeVersion: config.runtimeVersion };
}

function validClaim(input: any): input is Claim & Record<string, any> {
  return typeof input?.userId === "string" && /^[\w-]+$/.test(input.userId) && typeof input.token === "string" &&
    input.token.startsWith(`brain.${input.userId}.`) && /^[\w-]{43}$/.test(input.token.slice(input.userId.length + 7)) &&
    typeof input.trustSecret === "string" && /^[\w-]{32,}$/.test(input.trustSecret) &&
    validEnv(input.env);
}

function validEnv(env: any): env is Claim["env"] {
  return env && typeof env === "object" && !Array.isArray(env) &&
    Object.entries(env).every(([key, value]) => /^ALTER_[A-Z0-9_]+$/.test(key) && typeof value === "string");
}

function manifest(input: any): Runtime {
  if (!validVersion(input?.version) || !Number.isSafeInteger(input.size) || input.size < 1 ||
      typeof input.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.sha256) || typeof input.entry !== "string" ||
      !input.entry.split("/").every((part: string) => validVersion(part)) || /^[A-Za-z]:/.test(input.entry)) {
    throw new Error("Brain 运行包清单无效");
  }
  return input;
}

type Credentials = { server: string; token: string };
class BrainRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function gateway(server: string, route: string, init: RequestInit = {}) {
  const response = await fetch(server + "/gateway/brain/" + route, { ...init, redirect: "error" }).catch(error => {
    throw new Error(init.signal?.aborted ? "连接网关超时" : "无法连接网关，请检查网络", { cause: error });
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new BrainRequestError(response.status, typeof data?.error === "string" ? data.error : `Brain 请求失败（HTTP ${response.status}）`);
  }
  return response;
}

function authorized({ server, token }: Credentials, route: string, { headers, ...init }: RequestInit = {}) {
  return gateway(server, route, { ...init, headers: { ...headers, Authorization: "Bearer " + token } });
}

export function hasPendingBrain(dir: string, server: string, userId: string) {
  const pending = readJson(pendingFile(dir)) as Credentials | undefined;
  return pending?.server === server && typeof pending.token === "string" && pending.token.startsWith(`brain.${userId}.`);
}

export function pendingBrainServer(dir: string): string | undefined {
  const pending = readJson(pendingFile(dir));
  if (pending === undefined) return;
  if (typeof pending?.server !== "string") throw new Error("Brain 设置记录格式无效");
  return serverOrigin(pending.server);
}

async function cancelSetup(claim: Credentials) {
  const request = { method: "POST", signal: AbortSignal.timeout(15_000) };
  try { await authorized(claim, "cancel-setup", request).then(reply => reply.body?.cancel()); }
  catch (error) {
    if (error instanceof BrainRequestError && error.status === 401) return;
    throw error;
  }
}

async function download(brain: Credentials, route: string, file: string, signal: AbortSignal) {
  const reply = await authorized(brain, route, { signal });
  if (!reply.body) throw new Error("Brain 下载为空");
  await pipeline(Readable.from(reply.body as unknown as AsyncIterable<Uint8Array>), createWriteStream(file, { mode: 0o600 }), { signal });
}

async function installRuntime(dir: string, brain: Credentials, info: Runtime, signal: AbortSignal, localRuntime?: string) {
  const target = runtimeDir(dir, info.version);
  const installed = readJson(path.join(target, ".brain-runtime.json"));
  if (installed?.sha256 === info.sha256 && existsSync(path.join(target, info.entry))) return;
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(path.join(path.dirname(target), ".install-"));
  try {
    const file = path.join(stage, "bundle.tgz"), unpacked = path.join(stage, "runtime");
    if (localRuntime) {
      await pipeline(createReadStream(path.join(localRuntime, "runtime.tgz")), createWriteStream(file, { mode: 0o600 }), { signal });
    } else await download(brain, runtimeResource("runtime.tgz"), file, signal);
    if ((await stat(file)).size !== info.size) throw new Error("Brain 运行包大小校验失败");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== info.sha256) throw new Error("Brain 运行包 SHA-256 校验失败");
    await mkdir(unpacked, { mode: 0o700 });
    await unpackBrainArchive(file, unpacked, true);
    if (!(await stat(path.join(unpacked, info.entry))).isFile()) throw new Error("Brain 运行包入口无效");
    signal.throwIfAborted();
    const previous = path.join(stage, "previous");
    const replaced = existsSync(target);
    if (replaced) await rename(target, previous);
    let moved = false;
    try {
      await rename(unpacked, target);
      moved = true;
      if (process.platform === "win32") await restoreWindowsBrainLinks(target);
      atomicWrite(path.join(target, ".brain-runtime.json"), JSON.stringify(info));
    }
    catch (error) {
      if (moved) await rm(target, { recursive: true, force: true });
      if (replaced) await rename(previous, target);
      throw error;
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
}

const runtimeResource = (name: string) => process.platform === "win32" ? `${name}?target=win32-${process.arch}` : name;
const devRuntime = (env: NodeJS.ProcessEnv) => env.ALTER_RUNTIME === "development" ? env.ALTER_DEV_BRAIN_RUNTIME : undefined;

async function runtimeInfo(brain: Credentials, signal: AbortSignal, localRuntime?: string) {
  if (localRuntime) return manifest(JSON.parse(await readFile(path.join(localRuntime, "runtime.json"), { encoding: "utf8", signal })));
  return manifest(await (await authorized(brain, runtimeResource("runtime.json"), { signal })).json());
}

async function latestEnv(brain: Credentials, signal: AbortSignal) {
  const { env } = await (await authorized(brain, "settings", { signal })).json();
  if (!validEnv(env)) throw new Error("Brain 设置响应无效");
  return env;
}

async function freePort() {
  const server = createServer();
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(error => error ? reject(error) : resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function localOrigin(brain: Pick<Brain, "port">) { return `http://127.0.0.1:${brain.port}`; }

function startBrain(dir: string, brain: Brain, runAsElectron = false) {
  const cwd = runtimeDir(dir, brain.runtimeVersion);
  const { entry } = manifest(readJson(path.join(cwd, ".brain-runtime.json")));
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "SystemRoot", "ComSpec", "APPDATA", "LOCALAPPDATA", "ELECTRON_RUN_AS_NODE"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (runAsElectron) env.ELECTRON_RUN_AS_NODE = "1";
  Object.assign(env, brain.env, { ALTER_DATA_DIR: dataDir(dir), ALTER_WEB_HOST: "127.0.0.1",
    ALTER_WEB_PORT: String(brain.port), ALTER_GATEWAY_SECRET: brain.trustSecret, ALTER_LLM_API_KEY: brain.token });
  // Executable paths belong to the local installation, never to remote Brain settings.
  env.ALTER_BASH_PATH = process.env.ALTER_BASH_PATH;
  env.ALTER_PYTHON_PATH = brainPythonPath(dir, env);
  const child = spawn(process.execPath, [entry], { cwd, env, stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true });
  const ended = new AbortController();
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const closed = new Promise<void>(resolve => {
    const finish = (error: Error) => {
      ready.reject(error);
      ended.abort(error);
      resolve();
    };
    child.once("error", finish);
    // stdio is inherited. Wait for the process itself, including when we closed IPC to stop it.
    child.once("exit", () => finish(new Error("本地 Brain 进程已退出")));
  });
  child.on("message", message => { if (message === "ready") ready.resolve(); });
  let stopping: Promise<void> | undefined;
  function stop() {
    if (ended.signal.aborted) return closed;
    stopping ??= (async () => {
      if (process.platform === "win32" && child.connected) child.disconnect();
      else child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 6000).unref();
      try { await closed; } finally { clearTimeout(force); }
    })();
    return stopping;
  }
  async function healthy(signal: AbortSignal) {
    const health = AbortSignal.any([signal, AbortSignal.timeout(45_000), ended.signal]);
    try {
      health.throwIfAborted();
      const aborted = Promise.withResolvers<never>();
      const abort = () => aborted.reject(health.reason);
      health.addEventListener("abort", abort, { once: true });
      try { await Promise.race([ready.promise, aborted.promise]); }
      finally { health.removeEventListener("abort", abort); }
      const reply = await fetch(localOrigin(brain) + "/healthz", { signal: health, redirect: "error" });
      await reply.body?.cancel();
      if (!reply.ok) throw new Error("本地 Brain 健康检查失败");
    } catch (error) {
      await stop();
      throw error;
    }
  }
  return { healthy, stop, closed, signal: ended.signal };
}

async function provision(brain: Brain, name: string, signal: AbortSignal) {
  const origin = localOrigin(brain);
  for (let i = 1; i <= 100; i++) {
    const suffix = i === 1 ? "" : ` (${i})`;
    const candidate = name.slice(0, 128 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + suffix;
    const reply = await fetch(origin + "/api/nodes", { method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", Origin: origin, "X-Alter-Gateway-Secret": brain.trustSecret },
      body: JSON.stringify({ name: candidate }),
    });
    if (reply.status === 201) return (await reply.json()).token as string;
    await reply.body?.cancel();
    if (reply.status !== 409) break;
  }
  throw new Error("无法在本地 Brain 上配对节点");
}

export async function enableBrain(dir: string, options: {
  server: string; code: string; name?: string; roots?: string[]; electron?: boolean; userId?: string; runtimeEnv?: NodeJS.ProcessEnv;
}) {
  const release = lock(dir, "brain-change");
  let claim: Credentials | undefined, child: ReturnType<typeof startBrain> | undefined;
  try {
    const old = existsSync(path.join(dir, "config.json")) ? loadConfig(dir) : undefined;
    if (old?.token) throw new Error("这台电脑已绑定 Brain，请先 alter-node unpair");
    const server = serverOrigin(options.server);
    const pending = readJson(pendingFile(dir)) as Credentials | undefined;
    if (pending?.server === server && (!options.userId || hasPendingBrain(dir, server, options.userId))) {
      await cancelSetup(pending);
      rmSync(brainFile(dir), { force: true });
      rmSync(pendingFile(dir), { force: true });
    }
    if (loadBrain(dir) || existsSync(pendingFile(dir))) throw new Error("这台电脑仍绑定本地 Brain");
    const name = options.name?.trim() || hostname().replace(/\.local$/i, "");
    if (options.userId) {
      // Keep the token before sending the claim so we can cancel even if the response is lost.
      const token = `brain.${options.userId}.${randomBytes(32).toString("base64url")}`;
      claim = { server, token };
      atomicWrite(pendingFile(dir), JSON.stringify(claim), true);
    }
    const response = await gateway(server, "claim", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: options.code, name, setupToken: claim?.token }), signal: AbortSignal.timeout(35_000) });
    const result = await response.json();
    if (!validClaim(result)) throw new Error("Brain 配对响应无效");
    if (options.userId && result.userId !== options.userId) throw new Error("Brain 设置账号已变化");
    const previousToken = claim?.token;
    claim = { server, token: result.token };
    if (claim.token !== previousToken) atomicWrite(pendingFile(dir), JSON.stringify(claim), true);
    const signal = AbortSignal.timeout(30 * 60_000);
    const localRuntime = devRuntime(options.runtimeEnv ?? process.env);
    const info = await runtimeInfo(claim, signal, localRuntime);
    await installRuntime(dir, claim, info, signal, localRuntime);
    const stage = await mkdtemp(path.join(rootDir(dir), ".data-"));
    try {
      const file = path.join(stage, "export.tar.gz"), unpacked = path.join(stage, "data");
      await download(claim, "export", file, signal);
      await mkdir(unpacked, { mode: 0o700 });
      await unpackBrainArchive(file, unpacked);
      if (existsSync(dataDir(dir))) await rename(dataDir(dir), path.join(rootDir(dir), "data.archive-" + randomUUID()));
      await rename(unpacked, dataDir(dir));
    } finally { await rm(stage, { recursive: true, force: true }); }
    const { userId, token: brainToken, trustSecret, env } = result;
    const brain: Brain = { userId, token: brainToken, trustSecret, env, server, port: await freePort(), runtimeVersion: info.version };
    atomicWrite(brainFile(dir), JSON.stringify(brain), true);
    child = startBrain(dir, brain, options.electron);
    await child.healthy(signal);
    const token = await provision(brain, name, AbortSignal.timeout(15_000));
    await child.stop();
    pair(dir, localOrigin(brain), token, name, options.roots);
    rmSync(pendingFile(dir), { force: true });
  } catch (error) {
    await child?.stop();
    if (claim) {
      rmSync(brainFile(dir), { force: true });
      try {
        await cancelSetup(claim);
        rmSync(pendingFile(dir), { force: true });
      } catch {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message + "。未能撤销本次 Brain 设置，请联网后重试");
      }
    }
    throw error;
  } finally { release(); }
}

async function acquireStopped(dir: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { return lock(dir, "brain-run"); }
    catch (error) {
      if ((error as Error).message !== "database is locked" || Date.now() >= deadline) throw error;
      await delay(200);
    }
  }
}

export async function disableBrain(dir: string, discardLocal = false) {
  const release = lock(dir, "brain-change");
  let releaseRun: (() => void) | undefined, stage: string | undefined;
  try {
    const brain = loadBrain(dir);
    const credentials = brain ?? readJson(pendingFile(dir)) as Credentials | undefined;
    if (!credentials) throw new Error("这台电脑没有本地 Brain");
    await mkdir(rootDir(dir), { recursive: true, mode: 0o700 });
    atomicWrite(stopFile(dir), "");
    releaseRun = await acquireStopped(dir);
    const signal = AbortSignal.timeout(30 * 60_000);
    if (brain && !discardLocal) {
      stage = await mkdtemp(path.join(rootDir(dir), ".upload-"));
      const file = path.join(stage, "data.tar.gz");
      await archiveBrainData(dataDir(dir), file);
      const upload = { method: "POST", headers: { "Content-Type": "application/gzip", "Content-Length": String((await stat(file)).size) },
        body: Readable.toWeb(createReadStream(file)), duplex: "half", signal } as RequestInit;
      await authorized(credentials, "cloud", upload).then(reply => reply.body?.cancel());
    } else {
      try { await authorized(credentials, "cloud", { method: "POST", signal }).then(reply => reply.body?.cancel()); }
      catch (error) {
        // A browser session may already have revoked this credential while this computer was offline.
        if (!(error instanceof BrainRequestError && error.status === 401)) throw error;
      }
    }
    if (brain) unpair(dir);
    rmSync(brainFile(dir), { force: true });
    rmSync(pendingFile(dir), { force: true });
    // The Brain lives in the cloud again. A later enable imports a fresh export, so a local copy would only go stale.
    await rm(dataDir(dir), { recursive: true, force: true });
    await rm(path.join(rootDir(dir), "runtime"), { recursive: true, force: true });
  } finally {
    rmSync(stopFile(dir), { force: true });
    releaseRun?.();
    release();
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

export function brainStatus(dir: string): BrainStatus {
  const brain = loadBrain(dir);
  if (!brain) return { ...offline };
  let state: Pick<BrainStatus, "running" | "relay" | "error"> = { running: false, relay: "offline" };
  try { lock(dir, "brain-run")(); }
  catch {
    try {
      const current = readJson(statusFile(dir));
      if (current?.port === brain.port && typeof current.pid === "number") {
        process.kill(current.pid, 0);
        state = { running: current.running === true, relay: current.relay, error: current.error };
      }
    } catch { /* The supervisor may have exited between reading the status and checking the PID. */ }
  }
  return { enabled: true, ...state, version: brain.runtimeVersion, port: brain.port };
}

async function relayLoop(brain: Brain, name: string, signal: AbortSignal, status: (relay: BrainStatus["relay"], error?: string) => void) {
  const endpoint = new URL("/gateway/brain/connect", brain.server);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  let retry = 1000;
  let error: string | undefined;
  while (!signal.aborted) {
    if (!error) status("connecting");
    const ws = new WebSocket(endpoint, { headers: { Authorization: "Bearer " + brain.token, [protocolVersionHeader]: String(protocolVersion),
      [brainNameHeader]: encodeURIComponent(Buffer.from(name.slice(0, 128)).toString("utf8")), [brainPlatformHeader]: process.platform }, handshakeTimeout: 15_000,
      maxPayload: relayMaxPayload, perMessageDeflate: false });
    let idle: NodeJS.Timeout | undefined;
    const terminate = () => ws.terminate();
    const alive = () => { clearTimeout(idle); idle = setTimeout(terminate, 60_000); };
    const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    ws.on("open", () => { retry = 1000; error = undefined; alive(); status("connected"); });
    ws.on("ping", alive);
    ws.on("error", failure => {
      const code = networkErrorCode(failure);
      if (code) error = `无法连接 Hub（${code}）`;
    });
    ws.on("unexpected-response", (_request, response) => {
      void upgradeProtocolError(response).then(incompatible => {
        if (incompatible && !signal.aborted) {
          if (error !== incompatible.message) console.warn(incompatible.message);
          error = incompatible.message;
        } else if (response.statusCode === 401 || response.statusCode === 403) error = `Brain 凭证被拒绝（HTTP ${response.statusCode}）`;
        else error = `Brain 中转连接失败（HTTP ${response.statusCode ?? "?"}）`;
        terminate();
      });
    });
    relayClient(ws, () => connect({ port: brain.port, host: "127.0.0.1", allowHalfOpen: true }));
    signal.addEventListener("abort", terminate, { once: true });
    try { await closed; }
    finally { signal.removeEventListener("abort", terminate); clearTimeout(idle); }
    status("offline", error);
    if (!signal.aborted) await delay(retry, undefined, { signal }).catch(() => {});
    retry = Math.min(60_000, retry * 2);
  }
}

export async function superviseBrain(dir: string, initial: Brain, controller: AbortController, onReady: () => void) {
  const release = lock(dir, "brain-run");
  const { signal } = controller;
  let brain = initial;
  const status = (running: boolean, relay: BrainStatus["relay"], error?: string) =>
    atomicWrite(statusFile(dir), JSON.stringify({ pid: process.pid, port: brain.port, running, relay, error }));
  const check = () => {
    try {
      if (existsSync(stopFile(dir))) {
        let clear: (() => void) | undefined;
        try { clear = lock(dir, "brain-change"); }
        catch { controller.abort(); return; }
        try { rmSync(stopFile(dir), { force: true }); } finally { clear(); }
      }
      const config = loadConfig(dir);
      if (!config.token || config.server !== localOrigin(brain) || !existsSync(brainFile(dir))) controller.abort();
    } catch (error) { if (error instanceof Unpaired) controller.abort(); else throw error; }
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    check();
    if (signal.aborted) return;
    timer = setInterval(() => { try { check(); } catch { controller.abort(); } }, 500).unref();
    status(false, "offline");
    let previous: string | undefined;
    try {
      const env = await latestEnv(brain, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      if (!isDeepStrictEqual(env, brain.env)) {
        brain = { ...brain, env };
        atomicWrite(brainFile(dir), JSON.stringify(brain), true);
      }
    } catch (error) {
      if (!signal.aborted) console.warn("Brain 设置更新失败，继续使用上次的设置", (error as Error).message);
    }
    try {
      const update = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      const localRuntime = devRuntime(process.env);
      const info = await runtimeInfo(brain, update, localRuntime);
      await installRuntime(dir, brain, info, update, localRuntime);
      if (info.version !== brain.runtimeVersion) {
        const next = { ...brain, runtimeVersion: info.version };
        atomicWrite(brainFile(dir), JSON.stringify(next), true);
        previous = brain.runtimeVersion;
        brain = next;
      }
    } catch (error) {
      if (!signal.aborted) console.warn("Brain 运行包更新失败，继续使用当前版本", (error as Error).message);
    }
    let retry = 1000;
    while (!signal.aborted) {
      const started = Date.now();
      try {
        const child = startBrain(dir, brain);
        const abort = () => { void child.stop(); };
        signal.addEventListener("abort", abort, { once: true });
        try {
          await child.healthy(signal);
          onReady();
          if (previous) {
            await rm(runtimeDir(dir, previous), { recursive: true, force: true }).catch(() => {});
            previous = undefined;
          }
          await relayLoop(brain, loadConfig(dir).name, AbortSignal.any([signal, child.signal]), (relay, error) => status(true, relay, error));
        } finally { signal.removeEventListener("abort", abort); await child.stop(); }
      } catch (error) { if (!signal.aborted) console.warn("本地 Brain 进程异常", (error as Error).message); }
      status(false, "offline");
      if (signal.aborted) break;
      if (Date.now() - started > 60_000) retry = 1000;
      await delay(retry, undefined, { signal }).catch(() => {});
      retry = Math.min(60_000, retry * 2);
    }
  } finally { clearInterval(timer); release(); }
}
