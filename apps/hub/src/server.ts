import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { nodeStreamRoute, nodePluginUpload, nodeToolRoute, attachmentUploadPath, brainCloseReason, brainOfflineCloseCode, brainOfflinePayload, connectPath, isNodeModelPath, nodeBearer,
  protocolMismatch, protocolMismatchStatus, protocolVersion, protocolVersionHeader, type BrainConnection } from "@alter/node-protocol";
import { WebSocketServer } from "ws";
import serverPackage from "../package.json" with { type: "json" };
import { body, json, readCookie, requestOrigin } from "@alter/core/http";
import { gatewayDirectory, repoRoot, trustedGateway } from "@alter/core/gateway-trust";
import { HttpError, requestPath, serveStatic } from "@alter/core/static";
import { identity, loginLimiter, sessionLifetime, setupRequired, type Accounts, type User } from "./accounts.ts";
import { serveDesktop } from "./desktop.ts";
import { BrainUnavailable, type Instances } from "./instances.ts";
import { brainConnectPath, brainRoutes } from "./brain.ts";
import { modelProxyPath } from "./model-credentials.ts";
import { modelProxy, type ModelOptions } from "./model-proxy.ts";
import { iceProvider } from "./ice.ts";
import { verifyNode, createNodePairing, failUpgrade, nodeUser, proxyHttp, proxyUpgrade } from "./proxy.ts";

const cookieName = (req: IncomingMessage) => "alter_gw_" + req.socket.localPort;
function cookie(req: IncomingMessage, token: string) {
  return `${cookieName(req)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? sessionLifetime / 1000 : 0}` +
    (req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "");
}
function clientIp(req: IncomingMessage) {
  const peer = req.socket.remoteAddress ?? "";
  const forwarded = req.headers["x-real-ip"];
  if (["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(peer) && typeof forwarded === "string" && isIP(forwarded)) return forwarded;
  return peer;
}

function externalOrigin(req: IncomingMessage) {
  const url = URL.parse(requestOrigin(req));
  if (!url) throw new HttpError(400, "Invalid server origin");
  return url.origin;
}
function nodeName(name: unknown) {
  if (typeof name !== "string" || !name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new HttpError(400, "Invalid node name");
  }
  return name.trim();
}
const nodeRoute = (path: string) => nodePluginUpload.test(path) || path === connectPath || path === attachmentUploadPath || isNodeModelPath(path);

async function servePage(dir: string, path: string, res: ServerResponse) {
  const match = /^\/p\/([a-z0-9-]{6,64})(\/.*)?$/.exec(path);
  const notFound = new HttpError(404, "Not found");
  if (!match) throw notFound;
  try {
    const root = join(await realpath(dir), match[1]!);
    if (await realpath(root) !== root) throw notFound;
    await serveStatic(root, match[2] ?? "/", res, false);
  } catch (error) {
    if ((error instanceof HttpError && [403, 404].includes(error.status)) ||
        ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw notFound;
    throw error;
  }
}

export function gatewayServer(accounts: Accounts, instances: Instances, options: ModelOptions & {
  dist?: string; desktopReleases?: string; pages?: string;
}) {
  const { dist = join(repoRoot, "apps/web/dist"), desktopReleases = join(gatewayDirectory({}), "desktop"),
    pages = join(gatewayDirectory({}), "pages") } = options;
  const official = options.env.ALTER_OFFICIAL_HUB === "1";
  const models = modelProxy(accounts, instances, options);
  const iceServers = iceProvider(options.env);
  const limitIce = loginLimiter();
  const limitNode = loginLimiter();
  const limit = loginLimiter();
  const limitPairing = loginLimiter();
  const limitSetup = loginLimiter();
  const limitRegistration = loginLimiter();
  const offlineSockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  // A node token's prefix routes to an account but doesn't prove ownership. Only a
  // prior authenticated Brain response permits sharing that account's host details.
  const confirmedNodes = new Set<string>();
  function nodeKey(token: string) { return createHash("sha256").update(token).digest("hex"); }
  function confirmNode(key: string) {
    confirmedNodes.delete(key);
    confirmedNodes.add(key);
    if (confirmedNodes.size > 10_000) confirmedNodes.delete(confirmedNodes.values().next().value!);
  }
  function nodeBrain(req: IncomingMessage, status: BrainConnection) {
    const bearer = nodeBearer(req.headers.authorization);
    return bearer && confirmedNodes.has(nodeKey(bearer)) ? status : undefined;
  }
  const streams = new Set<{ id: string; token: string; stream: ServerResponse | Duplex }>();
  function track(id: string, token: string, stream: ServerResponse | Duplex) {
    const entry = { id, token, stream };
    streams.add(entry);
    stream.once("close", () => streams.delete(entry));
  }
  function disconnect(id?: string, token?: string) {
    for (const entry of streams) {
      if ((!id || entry.id === id) && (!token || entry.token === token)) entry.stream.destroy();
    }
  }
  const brain = brainRoutes(accounts, instances, options.env, options.secret, id => {
    models.disconnectBrain(id);
    disconnect(id);
  });
  function errorStatus(error: unknown) {
    if (error instanceof HttpError) return error;
    console.error("Gateway request failed", error);
    return new HttpError(500, "Internal server error");
  }
  const session = (req: IncomingMessage) => readCookie(req, cookieName(req)) ?? "";
  const current = (token: string) => token ? accounts.sessionUser(token) : undefined;
  const userView = (user: User) => ({ ...identity(user), brain: instances.brainStatus(user) });

  async function login(req: IncomingMessage, { username, password }: Record<string, unknown>) {
    if (typeof username !== "string" || typeof password !== "string") throw new HttpError(400, "Expected username and password");
    const success = limit(username, clientIp(req));
    const result = await accounts.login(username, password);
    success();
    return result;
  }
  async function provision(req: IncomingMessage, res: ServerResponse, { user, token }: { user: User; token: string }, name: string, server: string) {
    try {
      if (user.brain === "none") {
        res.setHeader("Set-Cookie", cookie(req, token));
        return json(res, 200, { user: identity(user), sessionToken: token, server });
      }
      const target = await instances.ready(user);
      if (!current(token)) throw new HttpError(401, "Login required");
      const pairing = await createNodePairing(target, name, server);
      if (!current(token)) throw new HttpError(401, "Login required");
      confirmNode(nodeKey(pairing.nodeToken));
      res.setHeader("Set-Cookie", cookie(req, token));
      return json(res, 200, { user: identity(user), ...pairing, sessionToken: token, server });
    } catch (error) {
      accounts.logout(token);
      throw error;
    }
  }

  // Only these owner-client operations accept a node in place of a browser session.
  // A token prefix selects a Brain. Verify the full pairing before issuing trusted headers.
  async function ownerClient(req: IncomingMessage) {
    const bearer = nodeBearer(req.headers.authorization);
    if (!bearer) {
      const token = session(req);
      return { user: current(token), token };
    }
    const user = nodeUser(bearer, accounts);
    if (!user) throw new HttpError(401, "Unauthorized node");
    const release = limitNode(undefined, clientIp(req), "Too many node token attempts");
    let valid;
    try { valid = await verifyNode(await instances.ready(user), bearer); }
    catch {
      release();
      throw new HttpError(503, "Node token validation unavailable");
    }
    if (!valid) throw new HttpError(401, "Unauthorized node");
    release();
    const fresh = accounts.find(user.id);
    if (!fresh || fresh.disabled || fresh.brain !== user.brain) throw new HttpError(401, "Unauthorized node");
    return { user: fresh, token: "" };
  }

  async function route(req: IncomingMessage, path: string) {
    if (path === "/api/internal" || path.startsWith("/api/internal/")) throw new HttpError(404, "Unknown endpoint");
    if (req.method === "POST" && nodeToolRoute.test(path) ||
        req.method === "GET" && req.headers.upgrade?.toLowerCase() === "websocket" && nodeStreamRoute.test(path))
      return ownerClient(req);
    if (!nodeRoute(path)) {
      const token = session(req);
      return { user: current(token), token };
    }
    const bearer = nodeBearer(req.headers.authorization);
    const user = bearer && nodeUser(bearer, accounts);
    if (!user) throw new HttpError(401, "Unauthorized node");
    return { user, token: "" };
  }

  function sendBrainOffline(req: IncomingMessage, res: ServerResponse, status: BrainConnection, nodeRequest: boolean) {
    res.setHeader("Cache-Control", "no-store");
    return json(res, 503, brainOfflinePayload(nodeRequest ? nodeBrain(req, status) : status));
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const target = req.url ?? "/", method = req.method;
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Set private-page headers even if path validation rejects the request.
    if (/^(?:\/|%2[fF])(?:p|%70)(?:\/|%2[fF]|\?|$)/.test(target)) {
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.setHeader("Cache-Control", "no-store");
      const path = requestPath(target);
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed");
      return servePage(pages, path, res);
    }
    const path = requestPath(target), token = session(req);
    if (method === "GET" && path === "/healthz") return res.writeHead(200).end();
    const needsAdmin = accounts.needsAdmin();
    const pageRequest = method === "GET" || method === "HEAD";
    if (method === "GET" && (path === "/gateway/setup" || path === "/gateway/info")) {
      res.setHeader("Cache-Control", "no-store");
      const mode = accounts.getMode();
      return json(res, 200, path === "/gateway/setup" ? { needsAdmin } : {
        mode, needsAdmin, protocolVersion, version: serverPackage.version, official,
        openRegistration: !needsAdmin && mode === "multi" && accounts.settings().registration === "open",
      });
    }
    if (needsAdmin) {
      const gatewayPath = path === "/gateway" || path.startsWith("/gateway/");
      const appPage = (!gatewayPath && path !== "/api" && !path.startsWith("/api/")) ||
        path === "/gateway/desktop/app" || path === "/gateway/login";
      if (pageRequest && appPage) {
        if (path.startsWith("/assets/") || path.startsWith("/site/") || path === "/favicon.svg") {
          return serveStatic(dist, path, res, false);
        }
        res.setHeader("Cache-Control", "no-store");
        if (path === "/setup") return serveStatic(dist, "/index.html", res, false);
        return res.writeHead(302, { Location: "/setup" }).end();
      }
      if (path !== "/gateway/setup" && path !== "/gateway/internal/cloud-node" &&
          !path.startsWith("/gateway/desktop/")) {
        res.setHeader("Cache-Control", "no-store");
        return json(res, 401, { setup: true, error: setupRequired });
      }
    }
    if (path === "/gateway/internal/cloud-node") {
      if (method !== "POST" || options.env.ALTER_RUNTIME !== "container" ||
          !trustedGateway(req, { ALTER_GATEWAY_SECRET: options.secret })) throw new HttpError(404, "Unknown endpoint");
      const { userId } = await body(req);
      if (userId !== undefined && (typeof userId !== "string" || !userId)) throw new HttpError(400, "Invalid user ID");
      const user = userId === undefined ? accounts.primaryAdmin() : accounts.find(userId);
      if (!user || user.disabled) throw new HttpError(404, "User unavailable");
      const instance = await instances.ready(user);
      res.setHeader("Cache-Control", "no-store");
      return json(res, 201, await createNodePairing(instance, "云端节点", requestOrigin(req), true));
    }
    if (path === "/gateway/desktop/app" && pageRequest) {
      res.setHeader("Cache-Control", "no-store");
      return serveStatic(dist, "/index.html", res, false);
    }
    if (path !== "/gateway" && !path.startsWith("/gateway/")) {
      const api = path === "/api" || path.startsWith("/api/");
      const { user, token } = await route(req, path);
      if (user) {
        track(user.id, token, res);
        const nodeRequest = nodeRoute(path);
        let instance;
        try { instance = await instances.ready(user); }
        catch (error) {
          if (!(error instanceof BrainUnavailable)) throw error;
          if (nodeRequest || api || !pageRequest) return sendBrainOffline(req, res, error.brain, nodeRequest);
          if (!req.headers.accept?.includes("text/html")) {
            if (path.startsWith("/assets/") || path === "/favicon.svg") return serveStatic(dist, path, res, false);
            return sendBrainOffline(req, res, error.brain, false);
          }
          const page = await readFile(join(dist, "site/brain-offline.html"), "utf8").catch(() => undefined);
          if (!page) return sendBrainOffline(req, res, error.brain, false);
          const unset = user.brain === "none";
          const html = page
            .replaceAll("{{brain-title}}", unset ? "还没有 Brain" : user.brain === "cloud" ? "云端 Brain 不在线" : "你的电脑不在线")
            .replace("{{brain-hint}}", unset ? "下载 Mac App 并登录，这台 Mac 就是你的 Brain。" : user.brain === "cloud"
              ? "请稍后刷新这页。" : "打开运行 Brain 的电脑上的 Alter，连上网后刷新这页。");
          return res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(html);
        }
        return proxyHttp(req, res, instance, () => {
          instances.cloudReachable(user, false);
          sendBrainOffline(req, res, instances.brainStatus(user), nodeRequest);
        }, () => instances.cloudReachable(user, true));
      }
      if (api) throw new HttpError(401, "Login required");
      if (!pageRequest) throw new HttpError(405, "Method not allowed");
      // Logged out, the root is the public site; invite links shared before it existed (/?invite=) still open the app.
      const site = path === "/" && !new URLSearchParams(target.split("?")[1] ?? "").has("invite");
      if (path === "/") res.setHeader("Cache-Control", "no-store");
      return serveStatic(dist, site ? "/site/index.html" : path === "/app" ? "/index.html" : path, res);
    }
    res.setHeader("Cache-Control", "no-store");
    if (path === "/gateway/rtc/ice-servers") {
      if (method !== "GET") throw new HttpError(405, "Method not allowed");
      const { user } = await ownerClient(req);
      if (!user) throw new HttpError(401, "Login required");
      limitIce(undefined, user.id, "Too many ICE requests");
      return json(res, 200, { iceServers: await iceServers() });
    }
    if (path.startsWith("/gateway/desktop/")) return serveDesktop(req, res, path.slice("/gateway/desktop".length), desktopReleases);
    if (path === modelProxyPath || path.startsWith(modelProxyPath + "/")) return models.proxy(req, res, path, clientIp(req), user => track(user.id, "", res));
    if (path === "/gateway/me/model") return models.account(req, res, () => current(token));
    if (path === "/gateway/quota" && method === "GET") {
      const user = current(token);
      if (!user) throw new HttpError(401, "Login required");
      return json(res, 200, models.quota(user));
    }
    if (path === "/gateway/brain/cloud" && method === "POST") return brain.cloud(req, () => current(token));
    if (path === "/gateway/brain/cancel-setup" && method === "POST") return brain.cancelSetup(req, res);
    if (path === "/gateway/brain/settings" && method === "GET") return brain.settings(req, externalOrigin(req), res);
    if (path === "/gateway/brain/export" && method === "GET") return brain.exportData(req, res);
    if (method === "GET" && ["/gateway/brain/runtime.json", "/gateway/brain/runtime.tgz"].includes(path)) {
      return brain.download(req, res, path.endsWith(".tgz"));
    }
    if (path.startsWith("/gateway/admin/")) accounts.checkAdmin(token);
    const planMatch = /^\/gateway\/admin\/plans\/([^/]+)$/.exec(path);
    if (planMatch && method === "DELETE") {
      accounts.deletePlan(planMatch[1]!);
      return res.writeHead(204).end();
    }
    if (path === "/gateway/register" && method === "POST") accounts.checkRegistration();
    if (path === "/gateway/admin/invites" && method === "POST") accounts.checkInviteCreation();
    if (path === "/gateway/pairing-codes" && method === "POST" && !current(token)) throw new HttpError(401, "Login required");
    if (method !== "GET" && !(path === "/gateway/pairing-codes" && method === "POST" &&
        !req.headers["content-type"] && !req.headers["transfer-encoding"] && !Number(req.headers["content-length"])) &&
        req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new HttpError(415, "Content-Type must be application/json");
    }
    if (path === "/gateway/setup" && method === "POST") {
      const success = limitSetup(undefined, clientIp(req), "首次设置尝试过多，请一分钟后重试");
      const { user, token } = await accounts.setup(await body(req));
      success();
      instances.start(user);
      res.setHeader("Set-Cookie", cookie(req, token));
      return json(res, 201, userView(user));
    }
    if (path === "/gateway/admin/mode") {
      if (method === "GET") return json(res, 200, { mode: accounts.getMode() });
      if (method === "PUT") return json(res, 200, { mode: accounts.setMode(token, await body(req)) });
    }
    if (path === "/gateway/admin/settings") {
      if (method === "GET") return json(res, 200, accounts.settings());
      if (method === "PATCH") {
        const input = await body(req);
        accounts.checkAdmin(token);
        return json(res, 200, accounts.patchSettings(input));
      }
    }
    if (path === "/gateway/admin/plans") {
      if (method === "GET") return json(res, 200, accounts.plans());
      if (method === "POST") {
        const input = await body(req);
        accounts.checkAdmin(token);
        return json(res, 201, accounts.createPlan(input));
      }
    }
    if (planMatch && method === "PATCH") {
      const input = await body(req);
      accounts.checkAdmin(token);
      return json(res, 200, accounts.patchPlan(planMatch[1]!, input));
    }
    if (path === "/gateway/admin/usage" && method === "GET") return json(res, 200, models.adminUsage());
    if (path === "/gateway/register" && method === "POST") {
      limitRegistration(undefined, clientIp(req), "注册尝试过多，请一分钟后重试");
      return json(res, 201, identity(await accounts.register(await body(req))));
    }
    if (path === "/gateway/login" && method === "POST") {
      const result = await login(req, await body(req));
      instances.start(result.user);
      res.setHeader("Set-Cookie", cookie(req, result.token));
      return json(res, 200, userView(result.user));
    }
    if (path === "/gateway/device/login" && method === "POST") {
      const input = await body(req);
      const name = nodeName(input.name), origin = externalOrigin(req);
      return provision(req, res, await login(req, input), name, origin);
    }
    if (path === "/gateway/pairing-codes" && method === "POST") {
      const { purpose } = await body(req, true);
      if (purpose !== undefined && purpose !== "brain") throw new HttpError(400, "Invalid pairing purpose");
      return json(res, 201, accounts.issuePairingCode(token, purpose));
    }
    if (path === "/gateway/brain/claim" && method === "POST") {
      const input = await body(req);
      const name = nodeName(input.name);
      const origin = externalOrigin(req);
      const success = limitPairing(undefined, clientIp(req));
      const { user } = accounts.redeemPairingCode(input.code, "brain");
      success();
      return brain.claim(user, origin, res, input.setupToken, name);
    }
    if (path === "/gateway/device/pair" && method === "POST") {
      const input = await body(req);
      const name = nodeName(input.name), origin = externalOrigin(req);
      const success = limitPairing(undefined, clientIp(req));
      const result = accounts.redeemPairingCode(input.code);
      success();
      return provision(req, res, result, name, origin);
    }
    if (path === "/gateway/logout" && method === "POST") {
      if (token) { accounts.logout(token); disconnect(undefined, token); }
      res.setHeader("Set-Cookie", cookie(req, ""));
      return res.writeHead(204).end();
    }
    if (path === "/gateway/me" && method === "GET") {
      const user = current(token);
      if (!user) throw new HttpError(401, "Login required");
      const status = await instances.checkBrain(user);
      if (!current(token)) throw new HttpError(401, "Login required");
      return json(res, 200, { ...identity(user), brain: status });
    }
    if (path === "/gateway/admin/users" && method === "GET") {
      return json(res, 200, await Promise.all(accounts.users().map(async u => ({ ...u, instance: await instances.info(u) }))));
    }
    const match = /^\/gateway\/admin\/users\/([^/]+)(\/restart)?$/.exec(path);
    if (match && !match[2] && method === "PATCH") {
      const input = await body(req);
      const user = await accounts.patch(token, match[1]!, input);
      if ("role" in input || "disabled" in input || "password" in input) disconnect(user.id);
      if (user.disabled || "role" in input) { instances.disconnectRelay(user.id); await instances.stop(user.id); }
      return json(res, 200, { ...user, instance: await instances.info(user) });
    }
    if (match?.[2] && method === "POST") {
      const user = accounts.find(match[1]!);
      if (!user) throw new HttpError(404, "Unknown user");
      if ((user.port === null && options.env.ALTER_RUNTIME !== "development") || user.disabled || user.brain !== "cloud") {
        throw new HttpError(409, "Instance cannot be restarted");
      }
      await instances.stop(user.id);
      accounts.checkAdmin(token);
      await instances.ready(accounts.find(user.id)!);
      return res.writeHead(204).end();
    }
    if (path === "/gateway/admin/invites") {
      if (method === "GET") return json(res, 200, accounts.invites());
      if (method === "POST") {
        const { days, code, maxUses } = await body(req, true);
        return json(res, 201, accounts.invite(accounts.checkAdmin(token).id, days, code || undefined, maxUses));
      }
    }
    if (/^\/gateway\/admin\/invites\/[^/]+$/.test(path) && method === "DELETE") {
      accounts.revoke(path.split("/").at(-1)!);
      return res.writeHead(204).end();
    }
    throw new HttpError(404, "Unknown endpoint");
  }
  const pending = new Set<Promise<void>>();
  function watch(work: Promise<void>) {
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }
  const server = createServer((req, res) => {
    watch(handle(req, res).then(() => {}, error => {
      const { status, message } = errorStatus(error);
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) {
        if (error instanceof BrainUnavailable) sendBrainOffline(req, res, error.brain, false);
        else if (res.hasHeader("X-Robots-Tag")) res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(message);
        else json(res, status, { error: message });
      }
    }));
  });
  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket") throw new HttpError(400, "Expected WebSocket upgrade");
    const path = requestPath(req.url ?? "/");
    if (accounts.needsAdmin()) throw new HttpError(401, setupRequired);
    if (path === brainConnectPath || path === connectPath) {
      // Relays without a header use v1. Older nodes declare their version in hello.
      const header = req.headers[protocolVersionHeader] ?? (path === brainConnectPath ? "1" : undefined);
      if (header !== undefined && header !== String(protocolVersion)) {
        const version = typeof header === "string" && /^\d+$/.test(header) ? Number(header) : null;
        return failUpgrade(socket, protocolMismatchStatus, protocolMismatch(protocolVersion, version));
      }
    }
    if (path === brainConnectPath) return brain.upgrade(req, socket, head);
    if (path === attachmentUploadPath || isNodeModelPath(path)) throw new HttpError(405, "Method not allowed");
    if (path === "/gateway" || path.startsWith("/gateway/")) throw new HttpError(404, "Unknown endpoint");
    if (path !== connectPath && req.headers.origin && (!URL.canParse(req.headers.origin) ||
        new URL(req.headers.origin).host !== req.headers.host)) throw new HttpError(403, "Cross-origin upgrade");
    const { user, token } = await route(req, path);
    if (!user) throw new HttpError(401, "Login required");
    track(user.id, token, socket);
    const isNode = path === connectPath;
    const key = isNode ? nodeKey(nodeBearer(req.headers.authorization)!) : undefined;
    function unavailable(status: BrainConnection) {
      if (!isNode) return failUpgrade(socket, 503, brainOfflinePayload(status));
      if (!socket.destroyed) offlineSockets.handleUpgrade(req, socket, head, ws => {
        ws.on("error", () => ws.terminate());
        ws.close(brainOfflineCloseCode, brainCloseReason(nodeBrain(req, status)));
      });
    }
    let instance;
    // Report a slow Brain startup before the node's 15-second upgrade timeout.
    try { instance = await instances.ready(user, isNode ? 5000 : undefined); }
    catch (error) {
      if (error instanceof BrainUnavailable) return unavailable(error.brain);
      throw error;
    }
    proxyUpgrade(req, socket, head, instance, () => {
      instances.cloudReachable(user, false);
      unavailable(instances.brainStatus(user));
    }, (status, authenticated) => {
      instances.cloudReachable(user, true);
      if (key && authenticated) confirmNode(key);
      else if (key && (authenticated === false || status === 401 || status === 403)) confirmedNodes.delete(key);
    });
  }
  const sockets = new Set<Duplex>();
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    watch(upgrade(req, socket, head).catch(error => {
      const { status, message } = errorStatus(error);
      failUpgrade(socket, status, { error: message });
    }));
  });
  return { server, async close() {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    offlineSockets.close();
    await Promise.all([closed, instances.close()]);
    await Promise.allSettled(pending);
  } };
}
