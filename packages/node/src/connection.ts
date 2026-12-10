import { NodeBrowserRuntime, type BrowserRuntime } from "./browser.ts";
import { nodeAdapters } from "./node-adapters.ts";
import { piGatewayModelIds } from "./adapters/pi.ts";
import { runEgo, screenshotView, type EgoRunner } from "@alter/plugin-browser/ego";
import { serveAdapterCli } from "./adapter-cli.ts";
import path from "node:path";
import WebSocket from "ws";
import { browserFileOutputLimit, browserFilesCapability, browserOutputLimit, browserTimeoutMs, connectPath, parseNodeToken, protocolVersion, protocolVersionHeader, rootsAddCapability, sessionsReadCapability, sessionTranscriptMaxBytes, validNodeId, validSettingsApply, type BrowserCall, type BrowserState, type HubMessage, type NodeMessage, type ProtocolUpgrade } from "@alter/node-protocol";
import { detectBrowsers } from "./browser-detect.ts";
import { readBrowserOutput } from "./browser-files.ts";
import { loadBrain } from "./brain.ts";
import { addRoot, atomicWrite, loadRunConfig, lock, Unpaired, type Config, type Platform } from "./config.ts";
import { applySetting, describeSettings, sameSettingsPeer, settingsKey } from "./settings.ts";
import { detectHarnesses, type Detected } from "./spawn.ts";
import { readSession } from "./session-read.ts";
import { listSessions } from "./sessions.ts";
import { Tasks } from "./tasks.ts";
import { closedProtocol, incompatibleProtocol, ProtocolVersionError, rejectedProtocol, upgradeProtocolError } from "./protocol.ts";

// A revoked or unknown token never recovers by retrying, so callers treat it as a final state.
export class PairingRejected extends Error {}

async function executeBrowser({ operation, timeoutMs }: BrowserCall, runner: EgoRunner, signal: AbortSignal) {
  if (operation.command === "screenshot") {
    const { name, id, label, limit } = operation;
    return JSON.stringify(await screenshotView(runner, name, id, label, limit, { timeoutMs, signal }, 6 * 1024 * 1024));
  }
  if ((operation.command !== "nodejs" && operation.command !== "skill") || typeof operation.script !== "string")
    throw new Error("无效的浏览器操作");
  return runner(operation.script, { command: operation.command, timeoutMs, signal });
}

export function runNode(dir: string, detected: Detected[] | undefined, options: { retryMs?: number; idleMs?: number; timeoutMs?: number; listTimeoutMs?: number; egoRunner?: EgoRunner; browserRuntime?: Partial<BrowserRuntime>; ghVersion?: string } = {}) {
  const release = lock(dir, "run");
  const harnesses = detected ?? [];
  let socket: WebSocket | undefined, online = false, closing = false, retry: NodeJS.Timeout | undefined, idle: NodeJS.Timeout | undefined;
  const initial = options.retryMs ?? 1000;
  let delay = initial;
  const done = Promise.withResolvers<void>();
  const status = (state: string, upgrade?: ProtocolUpgrade) =>
    atomicWrite(path.join(dir, "status.json"), JSON.stringify({ state, upgrade, pid: process.pid, at: Date.now() }));
  const send = (m: NodeMessage) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m)); };
  const requests = new Set<Promise<void>>();
  const shutdown = new AbortController();
  const egoRunner = options.egoRunner ?? runEgo;
  const cloud = process.env.ALTER_NODE_CLOUD === "1";
  let tasks: Tasks;
  let adapters: ReturnType<typeof nodeAdapters>;
  let localCli: Promise<() => void>;
  let reportAdapters = false;
  const report = () => { if (online && reportAdapters) send({ type: "adapters.state", ...adapters.inventory() }); };
  let checkPairing: NodeJS.Timeout | undefined;
  let observeSettings: ((config: Config) => void) | undefined;
  async function stop(error?: Error, unpaired = false) {
    if (closing) return done.promise;
    closing = true;
    clearTimeout(retry); clearTimeout(idle); clearInterval(checkPairing);
    try {
      shutdown.abort();
      await localCli?.then(close => close(), () => {});
      await Promise.all([tasks.shutdown(), adapters.close(), ...requests]);
      if (error instanceof ProtocolVersionError) status(error.message, error.upgrade);
      else status(unpaired ? "未配对" : error ? "配对被拒绝" : "已停止");
    } catch (err) {
      done.reject(err);
    } finally {
      socket?.terminate(); online = false; release();
    }
    if (error) done.reject(error); else done.resolve();
    return done.promise;
  }
  function connect() {
    const config = loadRunConfig(dir);
    const url = new URL(connectPath, config.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    status("正在连接");
    const brain = loadBrain(dir);
    const headers: Record<string, string> = { Authorization: "Bearer " + config.token, [protocolVersionHeader]: String(protocolVersion) };
    if (brain && config.server === `http://127.0.0.1:${brain.port}`) {
      headers["X-Alter-Gateway-Secret"] = brain.trustSecret;
      headers["X-Alter-User"] = brain.userId;
    }
    const ws = new WebSocket(url, { headers, handshakeTimeout: 15000 });
    socket = ws;
    const disconnected = new AbortController();
    const calls = new Map<string, AbortController>();
    const browserCalls = new Map<string, AbortController>();
    const socketSignal = AbortSignal.any([shutdown.signal, disconnected.signal]);
    let browserState: BrowserState | undefined, browserRpc = false, browserProfile = false;
    let browserPoll: NodeJS.Timeout | undefined;
    let refreshing = false;
    // Only publish a profile backend after the hub has opted in to its wire format.
    const reportableBrowserState = () => browserState?.backend === "profile" && !browserProfile
      ? { backend: "off" as const, revision: browserState.revision, override: browserState.override, available: false, checks: [], tools: [] }
      : browserState;
    const reportBrowser = () => {
      const state = reportableBrowserState();
      if (!closing && socket === ws && online && browserRpc && state) send({ type: "browser.state", browser: state });
    };
    const browser = cloud ? undefined : new NodeBrowserRuntime(dir, egoRunner, socketSignal, state => {
      browserState = state;
      reportBrowser();
    }, options.browserRuntime);
    const refreshBrowser = async () => {
      if (!browser || refreshing) return;
      refreshing = true;
      try { await browser.refresh(); }
      finally { refreshing = false; }
    };
    // Remote management carries credentials. Advertise it only over TLS or local loopback.
    const secureManagement = url.protocol === "wss:" || ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    const browserIds = () => (options.browserRuntime?.detect ?? detectBrowsers)().filter(browser => browser.supported).map(browser => browser.id);
    let settingsTimer: NodeJS.Timeout | undefined;
    let reportedSettings: string | undefined, pendingSettings: string | undefined;
    let knownRoots = JSON.stringify(config.roots);
    const harnessInventory = (current: Config) => JSON.stringify([current.paths ?? {}, current.models?.pi]);
    function reportSettings(current: Config) {
      clearTimeout(settingsTimer);
      pendingSettings = undefined;
      if (closing || ws.readyState !== WebSocket.OPEN) return;
      if (!sameSettingsPeer(current, config)) { ws.close(1000); return; }
      reportedSettings = settingsKey(current);
      send({ type: "settings.state", settings: describeSettings(current, harnesses.filter(h => h.available).map(h => h.id), secureManagement) });
    }
    const reportCurrentSettings = () => {
      try { reportSettings(loadRunConfig(dir)); } catch (error) { connectionError(error); }
    };
    function queueSettings(current: Config) {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!sameSettingsPeer(current, config)) { ws.close(1000); return; }
      const key = settingsKey(current);
      if (pendingSettings === key) return;
      clearTimeout(settingsTimer);
      pendingSettings = key;
      if (key !== reportedSettings) settingsTimer = setTimeout(reportCurrentSettings, 1000).unref();
    }
    function heartbeat() {
      clearTimeout(idle);
      idle = setTimeout(() => ws.terminate(), options.idleMs ?? 60000);
    }
    ws.on("open", () => {
      heartbeat();
      const signal = socketSignal;
      const inventory = detected ?? detectHarnesses(process.env, signal, config.paths, {
        piModels: signal => piGatewayModelIds(config, brain, signal), piModel: config.models?.pi,
      });
      void Promise.all([refreshBrowser(), inventory]).then(([, agents]) => {
        if (signal.aborted) return;
        if (agents !== harnesses) harnesses.splice(0, harnesses.length, ...agents);
        send({ type: "hello", protocol: protocolVersion, nodeId: config.nodeId, name: config.name, platform: process.platform as Platform,
          ...(cloud && { cloud: true }), ...(secureManagement && adapters.inventory()), capabilities: [sessionsReadCapability,
            ...(!cloud ? [rootsAddCapability, browserFilesCapability] : []), ...(browser?.egoAvailable ? ["browser"] : [])],
          ...(browserState && { browser: reportableBrowserState(), browserProfile: true, ...(secureManagement && { browserTokenWrite: true }) }),
          ...(options.ghVersion && { ghVersion: options.ghVersion }),
          nodeVersion: process.version, roots: config.roots, tasks: tasks.box.tasks(),
          harnesses: harnesses.map(({ executable: _, ...h }) => ({ ...h, model: config.models?.[h.id] })) });
      }).catch(() => ws.terminate());
    });
    ws.on("message", raw => {
      if (closing || ws.readyState !== WebSocket.OPEN) return;
      let m: HubMessage;
      try { m = JSON.parse(raw.toString()); } catch { ws.close(1002); return; }
      if (!m || typeof m !== "object") { ws.close(1002); return; }
      heartbeat();
      if (m.type === "rejected") {
        void stop(rejectedProtocol(m) ?? new PairingRejected("网关拒绝了节点配对")).catch(() => {});
        return;
      }
      if (m.type === "ping") { send({ type: "pong", at: m.at }); return; }
      if (m.type === "welcome" && !online) {
        const mismatch = incompatibleProtocol(m.protocol);
        if (mismatch) { void stop(mismatch).catch(() => {}); return; }
        if (m.protocol !== protocolVersion || m.userId !== parseNodeToken(config.token)?.userId ||
          (m.nodeId !== undefined && !validNodeId(m.nodeId)) ||
          !m.ackSeq || typeof m.ackSeq !== "object" || Array.isArray(m.ackSeq)) {
          void stop(new Error("welcome 的协议、用户、节点 ID 或确认序号无效")).catch(() => {}); return;
        }
        online = true; delay = initial; status("在线"); tasks.replay(m.ackSeq);
        reportAdapters = secureManagement && m.adapterRpc === true; report();
        browserRpc = m.browserRpc === true;
        browserProfile = browserRpc && m.browserProfile === true;
        if (browserProfile && browserState?.backend === "profile") reportBrowser();
        if (browserRpc && browser) browserPoll = setInterval(() => void refreshBrowser().catch(() => {}), 10_000).unref();
        if (browser) {
          observeSettings = queueSettings;
          reportCurrentSettings();
        }
        return;
      }
      if (!online) { ws.close(1002); return; }
      switch (m.type) {
        case "settings.apply": {
          if (!validSettingsApply(m)) { ws.close(1002); return; }
          const reply = { type: "settings.result", seq: m.seq } as const;
          let current: Config;
          try {
            if (!browser) throw new Error("此节点不提供桌面设置");
            current = applySetting(dir, config, m, browserIds, secureManagement, browserProfile);
          } catch (error) {
            send({ ...reply, ok: false, error: error instanceof Error ? error.message.slice(0, 500) : "无法应用设置" });
            if (browser) reportCurrentSettings();
            break;
          }
          send({ ...reply, ok: true });
          reportSettings(current);
          if (m.item === "browser.selection") void browser.refresh().catch(() => {});
          // Reannounce inventory for settings writes. Local config edits keep their existing restart semantics.
          if (m.item.startsWith("workspace.") && knownRoots !== JSON.stringify(current.roots) ||
              (m.item.endsWith(".path") || m.item === "harness.pi.model") && harnessInventory(config) !== harnessInventory(current)) ws.close(1000);
          break;
        }
        case "browser.cancel": browserCalls.get(m.callId)?.abort(); break;
        case "browser.call": {
          if (!browser || typeof m.callId !== "string" || !m.callId || browserCalls.has(m.callId) ||
              !Number.isSafeInteger(m.timeoutMs) || m.timeoutMs < 1 || m.timeoutMs > browserTimeoutMs || !m.operation) {
            ws.close(1002); return;
          }
          const controller = new AbortController();
          browserCalls.set(m.callId, controller);
          const deadline = AbortSignal.timeout(m.timeoutMs);
          const signal = AbortSignal.any([shutdown.signal, disconnected.signal, controller.signal, deadline]);
          const sendResult = (result: NodeMessage) => {
            if (!closing && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result));
          };
          async function invoke() {
            if (m.type !== "browser.call" || !browser) throw new Error("无效的浏览器调用");
            const { operation } = m;
            if (operation.command === "manage" && browserRpc) {
              const request = operation.request;
              if (!secureManagement && (request?.action === "configure" ||
                  request?.action === "set_override" && Object.hasOwn(request, "extensionToken")))
                throw new Error("扩展令牌只能通过 HTTPS 或本机回环连接写入。");
              const detection = await browser.manage(operation.request, signal);
              if (!browserProfile && detection.backend === "profile") {
                const { browser: _, ...rest } = detection;
                return JSON.stringify({ ...rest, backend: "off", checks: [], nextSteps: [] });
              }
              return JSON.stringify(detection);
            }
            if (operation.command === "mcp" && browserRpc) return browser.call(operation, signal);
            if (operation.command === "read_output" && browserRpc) return readBrowserOutput(dir, operation.path, signal);
            if (!browser.egoAvailable) throw new Error("电脑上的浏览器后端已变更或不可用");
            return executeBrowser(m, egoRunner, signal);
          }
          const work = invoke().then(output => {
            const limit = m.operation.command === "read_output" ? browserFileOutputLimit : browserOutputLimit;
            if (output.length > limit) throw new Error("浏览器响应过大");
            // Keep each JSON frame below the socket payload limit even after escaping.
            const size = 80_000;
            for (let i = 0; ; i += size) {
              const more = i + size < output.length;
              sendResult({ type: "browser.result", callId: m.callId, output: output.slice(i, i + size), ...(more && { more: true }) });
              if (!more) break;
            }
          }).catch((error: unknown) => {
            const message = deadline.aborted ? "电脑上的浏览器执行超时" : controller.signal.aborted ? "浏览器调用已取消" :
              error instanceof Error ? error.message : String(error);
            sendResult({ type: "browser.result", callId: m.callId, error: message.slice(0, 2048) });
          });
          requests.add(work);
          void work.finally(() => { requests.delete(work); browserCalls.delete(m.callId); }).catch(() => {});
          break;
        }
        case "tool.cancel": calls.get(m.callId)?.abort(); break;
        case "tool.call":
        case "adapters.manage": {
          if (!secureManagement) { ws.close(1008); return; }
          reportAdapters = true;
          const controller = new AbortController();
          if (m.type === "tool.call") {
            if (calls.has(m.callId)) { ws.close(1002); return; }
            calls.set(m.callId, controller);
          }
          const signal = AbortSignal.any([shutdown.signal, disconnected.signal, controller.signal, AbortSignal.timeout(120_000)]);
          const work = (m.type === "tool.call" ? adapters.call(m, signal) : adapters.managementResult(m, signal)).then(result => {
            if (!closing && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result));
          });
          requests.add(work);
          void work.finally(() => { requests.delete(work); if (m.type === "tool.call") calls.delete(m.callId); }).catch(() => {});
          break;
        }
        case "sessions.list":
        case "sessions.read": {
          const signal = AbortSignal.any([shutdown.signal, disconnected.signal, AbortSignal.timeout(options.listTimeoutMs ?? 20000)]);
          const query = m.type === "sessions.list" ? listSessions(dir, harnesses, m, signal) : readSession(dir, harnesses, m, signal);
          const work = query.then(result => {
            if (closing || ws.readyState !== WebSocket.OPEN) return;
            const frame = JSON.stringify(result);
            if (result.type !== "sessions.read.result" || Buffer.byteLength(frame) < 1024 * 1024) {
              ws.send(frame);
              return;
            }
            const data = JSON.stringify(result.items);
            if (Buffer.byteLength(data) > sessionTranscriptMaxBytes) {
              ws.send(JSON.stringify({ ...result, items: [], error: "会话记录超过 64 MiB，请缩小查询范围" }));
              return;
            }
            for (let i = 0; i < data.length; i += 128 * 1024) {
              ws.send(JSON.stringify({ type: "sessions.read.chunk", requestId: result.requestId, harness: result.harness, data: data.slice(i, i + 128 * 1024) }));
            }
            ws.send(JSON.stringify({ ...result, items: [] }));
          });
          requests.add(work);
          void work.finally(() => requests.delete(work)).catch(() => {});
          break;
        }
        case "roots.add": {
          const { requestId, cwd } = m;
          if (typeof requestId !== "string" || !requestId || requestId.length > 256) { ws.close(1002); return; }
          const reply = { type: "roots.add.result", requestId } as const;
          let result: NodeMessage;
          try {
            const roots = addRoot(dir, cwd, config.token);
            knownRoots = JSON.stringify(roots);
            result = { ...reply, roots };
          }
          catch (error) { result = { ...reply, error: error instanceof Error ? error.message : String(error) }; }
          send(result);
          break;
        }
        case "task.start": tasks.start(m); break;
        case "task.stop": void tasks.active.get(m.taskId)?.stop({ status: "interrupted", reason: m.reason || "用户停止任务" }); break;
        case "task.message": if (typeof m.text === "string") tasks.active.get(m.taskId)?.queue.push(m.text); break;
        case "approval.answer": tasks.answer(m); break;
        case "ack": tasks.box.ack(m.taskId, m.seq); break;
      }
    });
    ws.on("error", () => {}); // close drives reconnect; never log request headers.
    ws.on("unexpected-response", (_req, res) => {
      void upgradeProtocolError(res).then(error => {
        if (error) return stop(error);
        if (res.statusCode === 401 || res.statusCode === 403) return stop(new Error("节点身份验证失败"));
        ws.terminate();
      }).catch(() => {});
    });
    ws.on("close", (code, reason) => {
      disconnected.abort(); online = false; clearTimeout(idle); clearInterval(browserPoll);
      clearTimeout(settingsTimer); observeSettings = undefined;
      const closingBrowser = browser?.close();
      if (closingBrowser) {
        requests.add(closingBrowser);
        void closingBrowser.finally(() => requests.delete(closingBrowser)).catch(() => {});
      }
      if (closing) return;
      const mismatch = closedProtocol(code, reason.toString());
      if (mismatch) { void stop(mismatch).catch(() => {}); return; }
      status("等待重连");
      retry = setTimeout(() => {
        try { connect(); } catch (error) { connectionError(error); }
      }, delay);
      delay = Math.min(delay * 2, 60000);
    });
  }
  function connectionError(error: unknown) {
    const unpaired = error instanceof Unpaired;
    void stop(unpaired ? undefined : new Error("无法根据本地配置重连"), unpaired).catch(() => {});
  }
  try {
    tasks = new Tasks(dir, harnesses, entry => { if (online) send(entry); }, options.timeoutMs, options.ghVersion);
    adapters = nodeAdapters(dir);
    adapters.subscribe(report);
    void tasks.ready.then(() => { if (!closing) connect(); }).catch(connectionError);
    checkPairing = setInterval(() => {
      try {
        const config = loadRunConfig(dir);
        observeSettings?.(config);
      } catch (error) { connectionError(error); }
    }, 1000).unref();
    void adapters.start().catch(() => {});
    localCli = serveAdapterCli(dir, adapters);
    void localCli.catch(() => console.warn("Local adapter CLI socket unavailable. Use the web API or stop the daemon before editing."));
  } catch (err) { clearInterval(checkPairing); release(); throw err; }
  return { stop: () => stop(), done: done.promise };
}
