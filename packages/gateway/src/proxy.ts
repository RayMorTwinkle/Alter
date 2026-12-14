import { request, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Accounts, User } from "./accounts.ts";
import type { Target } from "./instances.ts";
import { json, requestOrigin } from "@alter/server/http";
import { HttpError } from "@alter/server/static";
import { nodeAuthenticatedHeader, parseNodeToken } from "@alter/node-protocol";

export function gatewayHeaders(user: User, target: Target) {
  return { "x-alter-gateway-secret": target.secret, "x-alter-user": user.id, "x-alter-username": user.username };
}

export function nodeUser(token: string, accounts: Accounts) {
  const node = parseNodeToken(token);
  if (!node) return;
  // The external Brain defaults to "admin" without ALTER_USER_ID.
  const user = accounts.find(node.userId) ?? (node.userId === "admin" ? accounts.primaryAdmin() : undefined);
  return user && !user.disabled ? user : undefined;
}

export async function verifyNode(owner: User, target: Target, token: string) {
  const reply = await targetRequest(target, { path: "/api/internal/node-token",
    method: "POST", headers: { ...gatewayHeaders(owner, target), authorization: "Bearer " + token },
    signal: AbortSignal.timeout(5000),
  });
  reply.resume();
  if (reply.statusCode === 401) return false;
  if (reply.statusCode !== 204) throw new Error("Node token validation unavailable");
  return true;
}

export async function createNodePairing(user: User, target: Target, name: string, origin: string, cloud = false) {
  const signal = AbortSignal.timeout(15_000);
  for (let i = 1; i <= 100; i++) {
    const suffix = i === 1 ? "" : ` (${i})`;
    const candidate = name.slice(0, 128 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + suffix;
    try {
      const path = cloud ? "/api/internal/cloud-node" : "/api/nodes";
      const reply = await targetRequest(target, { path, method: "POST", signal,
        headers: { ...gatewayHeaders(user, target), "Content-Type": "application/json", Origin: origin },
      }, JSON.stringify({ name: candidate }));
      if (reply.statusCode !== 201) {
        reply.resume();
        if (reply.statusCode === 409) continue;
        break;
      }
      const chunks = await reply.toArray();
      const created = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (typeof created?.token === "string" && parseNodeToken(created.token) &&
          (created.id === undefined || typeof created.id === "string")) {
        return { nodeToken: created.token, nodeId: created.id as string | undefined };
      }
      break;
    } catch {
      throw new HttpError(502, "Instance unavailable");
    }
  }
  throw new HttpError(502, "Could not create node pairing");
}

function endToEnd(input: IncomingHttpHeaders) {
  const headers = { ...input };
  const connection = input.connection?.split(",").map(s => s.trim().toLowerCase()) ?? [];
  for (const key of [...connection, "connection", "upgrade", "proxy-connection", "keep-alive", "transfer-encoding",
    "te", "trailer", "proxy-authorization", "proxy-authenticate", "x-alter-gateway-secret", "x-alter-user", "x-alter-username",
    nodeAuthenticatedHeader]) delete headers[key];
  return headers;
}

function targetOptions(target: Target): RequestOptions {
  return { hostname: "127.0.0.1", port: target.port,
    ...(target.connect ? { createConnection: target.connect } : { agent: false }) };
}

export function targetRequest(target: Target, options: RequestOptions, body?: string) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = request({ ...targetOptions(target), ...options }, resolve);
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

function upstream(req: IncomingMessage, user: User, target: Target, upgrade = false) {
  const headers = endToEnd(req.headers);
  // Connection must not be able to strip a verified node caller's identity.
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  headers["x-forwarded-proto"] = new URL(requestOrigin(req)).protocol.slice(0, -1);
  if (headers.cookie) {
    headers.cookie = headers.cookie.split(";").map(s => s.trim()).filter(s => !/^(?:alter_gw_\d+|alter_session(?:_\d+)?)=/.test(s)).join("; ");
    if (!headers.cookie) delete headers.cookie;
  }
  Object.assign(headers, gatewayHeaders(user, target));
  if (upgrade) { headers.connection = "Upgrade"; headers.upgrade = "websocket"; }
  return request({ ...targetOptions(target), method: req.method, path: req.url, headers });
}

export function proxyHttp(req: IncomingMessage, res: ServerResponse, user: User, target: Target,
  unavailable: () => void, reached: () => void) {
  if (res.destroyed) return;
  const outgoing = upstream(req, user, target);
  res.once("close", () => outgoing.destroy());
  outgoing.on("error", () => {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) unavailable();
  });
  outgoing.on("response", reply => {
    reached();
    res.writeHead(reply.statusCode!, endToEnd(reply.headers));
    res.flushHeaders();
    reply.on("error", () => res.destroy());
    reply.pipe(res);
  });
  req.on("error", () => outgoing.destroy());
  req.pipe(outgoing);
}

export function failUpgrade(socket: Duplex, status: number, message: string | object = "") {
  const type = typeof message === "string" ? "text/plain" : "application/json";
  const body = typeof message === "string" ? message : JSON.stringify(message);
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, () => socket.destroy());
}

export function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, user: User, target: Target,
  unavailable: () => void, reached: (status: number, authenticated?: boolean) => void) {
  if (socket.destroyed) return;
  const outgoing = upstream(req, user, target, true);
  socket.once("close", () => outgoing.destroy());
  outgoing.on("error", () => { if (!socket.destroyed) unavailable(); });
  outgoing.on("response", reply => {
    reached(reply.statusCode!);
    reply.resume();
    failUpgrade(socket, reply.statusCode!);
  });
  outgoing.on("upgrade", (reply, remote, remainder) => {
    if (socket.destroyed) { remote.destroy(); return; }
    const authenticated = reply.headers[nodeAuthenticatedHeader];
    reached(101, authenticated === "1" ? true : authenticated === "0" ? false : undefined);
    remote.on("error", () => socket.destroy());
    remote.once("close", () => socket.destroy());
    socket.once("close", () => remote.destroy());
    const headers = endToEnd(reply.headers);
    const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
    for (const [key, value] of Object.entries(headers)) {
      for (const item of Array.isArray(value) ? value : [value]) lines.push(key + ": " + item);
    }
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (remainder.length) socket.write(remainder);
    if (head.length) remote.write(head);
    socket.pipe(remote).pipe(socket);
  });
  outgoing.end();
}
