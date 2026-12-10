import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { attachmentUploadPath, connectPath, isNodeModelPath, nodeBearer, protocolMismatch, protocolMismatchStatus, protocolVersion, protocolVersionHeader } from "@alter/node-protocol";
import serverPackage from "../../server/package.json" with { type: "json" };
import { body, json, readCookie, requestOrigin } from "../../server/src/http.ts";
import { gatewayDirectory, repoRoot, trustedGateway } from "../../server/src/gateway-trust.ts";
import { HttpError, requestPath, serveStatic } from "../../server/src/static.ts";
import { identity, loginLimiter, sessionLifetime, setupRequired, type Accounts, type User } from "./accounts.ts";
import { serveDesktop } from "./desktop.ts";
import { brainOffline, type Instances } from "./instances.ts";
import { brainConnectPath, brainRoutes } from "./brain.ts";
import { modelProxyPath } from "./model-credentials.ts";
import { modelProxy, type ModelOptions } from "./model-proxy.ts";
import { createNodePairing, failUpgrade, nodeUser, proxyHttp, proxyUpgrade } from "./proxy.ts";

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
  const { dist = join(repoRoot, "packages/web/dist"), desktopReleases = join(gatewayDirectory({}), "desktop"),
    pages = join(gatewayDirectory({}), "pages") } = options;
  const official = options.env.ALTER_OFFICIAL_HUB === "1";
  const models = modelProxy(accounts, instances, options);
  const limit = loginLimiter();
  const limitPairing = loginLimiter();
  const limitSetup = loginLimiter();
  const limitRegistration = loginLimiter();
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
  const userView = (user: User) => ({ ...identity(user), brain: { location: user.brain, online: instances.online(user) } });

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
      const pairing = await createNodePairing(user, target, name, server);
      if (!current(token)) throw new HttpError(401, "Login required");
      res.setHeader("Set-Cookie", cookie(req, token));
      return json(res, 200, { user: identity(user), ...pairing, sessionToken: token, server });
    } catch (error) {
      accounts.logout(token);
      throw error;
    }
  }

  function route(req: IncomingMessage, path: string) {
    if (path === "/api/internal" || path.startsWith("/api/internal/")) throw new HttpError(404, "Unknown endpoint");
    if (path !== connectPath && path !== attachmentUploadPath && !isNodeModelPath(path)) {
      const token = session(req);
      return { user: current(token), token };
    }
    const bearer = nodeBearer(req.headers.authorization);
    const user = bearer && nodeUser(bearer, accounts);
    if (!user) throw new HttpError(401, "Unauthorized node");
    return { user, token: "" };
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
      return json(res, 201, await createNodePairing(user, instance, "云端节点", requestOrigin(req), true));
    }
    if (path === "/gateway/desktop/app" && pageRequest) {
      res.setHeader("Cache-Control", "no-store");
      return serveStatic(dist, "/index.html", res, false);
    }
    if (path !== "/gateway" && !path.startsWith("/gateway/")) {
      const api = path === "/api" || path.startsWith("/api/");
      const { user, token } = route(req, path);
      if (user) {
        track(user.id, token, res);
        let instance;
        try { instance = await instances.ready(user); }
        catch (error) {
          if (!(error instanceof HttpError) || error.message !== brainOffline || api || !pageRequest) throw error;
          if (!req.headers.accept?.includes("text/html")) {
            if (path.startsWith("/assets/") || path === "/favicon.svg") return serveStatic(dist, path, res, false);
            throw error;
          }
          const page = await readFile(join(dist, "site/brain-offline.html"), "utf8").catch(() => undefined);
          if (!page) throw error;
          const unset = user.brain === "none";
          const html = page
            .replaceAll("{{brain-title}}", unset ? "还没有 Brain" : "你的 Mac 不在线")
            .replace("{{brain-hint}}", unset ? "下载 Mac App 并登录，这台 Mac 就是你的 Brain。" : "打开那台 Mac 上的 Alter，连上网后刷新这页。");
          return res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(html);
        }
        return proxyHttp(req, res, user, instance);
      }
      if (api) throw new HttpError(401, "Login required");
      if (!pageRequest) throw new HttpError(405, "Method not allowed");
      // Logged out, the root is the public site; invite links shared before it existed (/?invite=) still open the app.
      const site = path === "/" && !new URLSearchParams(target.split("?")[1] ?? "").has("invite");
      if (path === "/") res.setHeader("Cache-Control", "no-store");
      return serveStatic(dist, site ? "/site/index.html" : path === "/app" ? "/index.html" : path, res);
    }
    res.setHeader("Cache-Control", "no-store");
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
      nodeName(input.name);
      const origin = externalOrigin(req);
      const success = limitPairing(undefined, clientIp(req));
      const { user } = accounts.redeemPairingCode(input.code, "brain");
      success();
      return brain.claim(user, origin, res, input.setupToken);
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
      return json(res, 200, userView(user));
    }
    if (path === "/gateway/admin/users" && method === "GET") {
      return json(res, 200, await Promise.all(accounts.users().map(async u => ({ ...u, instance: await instances.info(u) }))));
    }
    const match = /^\/gateway\/admin\/users\/([^/]+)(\/restart)?$/.exec(path);
    if (match && !match[2] && method === "PATCH") {
      const input = await body(req);
      const user = await accounts.patch(token, match[1]!, input);
      if ("role" in input || "disabled" in input || "password" in input) disconnect(user.id);
      if (user.disabled) { instances.disconnectRelay(user.id); await instances.stop(user.id); }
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
        if (res.hasHeader("X-Robots-Tag")) res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(message);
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
    const { user, token } = route(req, path);
    if (!user) throw new HttpError(401, "Login required");
    track(user.id, token, socket);
    proxyUpgrade(req, socket, head, user, await instances.ready(user));
  }
  const sockets = new Set<Duplex>();
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    watch(upgrade(req, socket, head).catch(error => {
      const { status, message } = errorStatus(error);
      failUpgrade(socket, status, message === brainOffline ? "本地 Brain 不在线：请打开那台电脑上的 Alter" : "");
    }));
  });
  return { server, async close() {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await Promise.all([closed, instances.close()]);
    await Promise.allSettled(pending);
  } };
}
