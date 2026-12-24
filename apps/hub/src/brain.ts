import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gatewayConfig, prepareModelPool } from "@alter/core";
import { archiveBrainData } from "@alter/node-protocol/brain-archive";
import { brainNameHeader, brainPlatform, brainPlatformHeader } from "@alter/node-protocol";
import { relayMaxPayload, relayServer } from "@alter/node-protocol/relay";
import { WebSocketServer } from "ws";
import { json } from "@alter/core/http";
import { gatewayDirectory, repoRoot } from "@alter/core/gateway-trust";
import { HttpError } from "@alter/core/static";
import { localBrainConflict, requireBrainUser, type Accounts, type User } from "./accounts.ts";
import { brainEnv, type Instances } from "./instances.ts";
import { ownModelKeys } from "./model-credentials.ts";

export const brainConnectPath = "/gateway/brain/connect";

export function brainRoutes(accounts: Accounts, instances: Instances, env: NodeJS.ProcessEnv, secret: string,
  disconnect: (id: string) => void) {
  const keys = ownModelKeys(secret, "brain:trust");
  const gatewayDir = gatewayDirectory(env);
  const users = instances.usersDir;
  const runtime = resolve(repoRoot, env.ALTER_BRAIN_RUNTIME || join(gatewayDir, "brain-runtime"));
  const wss = new WebSocketServer({ noServer: true, maxPayload: relayMaxPayload });

  function authenticate(req: IncomingMessage) {
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const brain = token && accounts.brainUser(token);
    if (!brain) throw new HttpError(401, "Invalid Brain token");
    return brain;
  }

  return {
    async claim(user: User, origin: string, res: ServerResponse, setupToken: unknown, name: string) {
      requireBrainUser(user);
      if (user.brain === "local") throw new HttpError(409, localBrainConflict);
      const prefix = `brain.${user.id}.`;
      if (setupToken !== undefined && (typeof setupToken !== "string" ||
          !setupToken.startsWith(prefix) || !/^[\w-]{43}$/.test(setupToken.slice(prefix.length)))) {
        throw new HttpError(400, "Brain 设置令牌无效");
      }
      return instances.transition(user.id, async () => {
        disconnect(user.id);
        await instances.stop(user.id);
        if (res.destroyed) return;
        const token = setupToken ?? prefix + randomBytes(32).toString("base64url");
        const trustSecret = randomBytes(32).toString("hex");
        accounts.setLocalBrain(user.id, token, keys.encrypt(user.id, trustSecret));
        instances.setBrainHost(user.id, { name });
        return json(res, 201, { userId: user.id, token, trustSecret, env: brainEnv(env, user, origin) });
      });
    },

    // A local Brain reads this on every start, so changes to the server's model settings reach it.
    settings(req: IncomingMessage, origin: string, res: ServerResponse) {
      return json(res, 200, { env: brainEnv(env, authenticate(req).user, origin) });
    },

    async exportData(req: IncomingMessage, res: ServerResponse) {
      const { user } = authenticate(req);
      return instances.transition(user.id, async () => {
        if (!instances.stopped(user.id)) throw new HttpError(409, "云端 Brain 必须先停止");
        const temp = await mkdtemp(join(tmpdir(), "alter-brain-export-"));
        try {
          const file = join(temp, "data.tar.gz");
          const models = gatewayConfig(brainEnv(env, user, "http://localhost"));
          await archiveBrainData(join(users, user.id), file, stage => prepareModelPool(stage, models));
          if (res.destroyed) return;
          res.writeHead(200, { "Content-Type": "application/gzip" });
          await pipeline(createReadStream(file), res);
        } finally { await rm(temp, { recursive: true, force: true }); }
      });
    },

    cloud(req: IncomingMessage, current: () => User | undefined) {
      const user = req.headers.authorization !== undefined ? authenticate(req).user : current();
      if (!user) throw new HttpError(401, "Login required");
      requireBrainUser(user);
      throw new HttpError(403, "云端 Brain 暂未开放");
    },

    async cancelSetup(req: IncomingMessage, res: ServerResponse) {
      const { user } = authenticate(req);
      return instances.transition(user.id, async () => {
        accounts.cancelBrainSetup(user.id);
        disconnect(user.id);
        return res.writeHead(204).end();
      });
    },

    async download(req: IncomingMessage, res: ServerResponse, archive: boolean) {
      authenticate(req);
      const target = new URL(req.url ?? "/", "http://localhost").searchParams.get("target");
      if (target !== null && target !== "win32-x64") throw new HttpError(404, "该系统没有可用的 Brain 运行包");
      const file = await open(join(runtime, target ?? "", archive ? "runtime.tgz" : "runtime.json"), "r").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new HttpError(404, "服务器还没有准备 Brain 运行包");
        throw error;
      });
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new HttpError(404, "服务器还没有准备 Brain 运行包");
        res.writeHead(200, { "Content-Type": archive ? "application/gzip" : "application/json; charset=utf-8", "Content-Length": stat.size });
        await pipeline(file.createReadStream({ autoClose: false }), res);
      } finally { await file.close(); }
    },

    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const { user, encryptedTrust } = authenticate(req);
      const trust = keys.decrypt(user.id, encryptedTrust);
      let name: string | undefined;
      const header = req.headers[brainNameHeader];
      if (typeof header === "string" && header.length <= 1536) {
        try {
          const decoded = decodeURIComponent(header).trim();
          if (decoded && decoded.length <= 128 && !/[\x00-\x1f\x7f]/.test(decoded)) name = decoded;
        } catch { /* Older or malformed clients can omit the display name. */ }
      }
      wss.handleUpgrade(req, socket, head, ws => {
        const relay = relayServer(ws);
        let alive = true;
        ws.on("pong", () => { alive = true; instances.relaySeen(user.id); });
        const ping = setInterval(() => {
          if (!alive) return relay.close();
          alive = false;
          ws.ping();
        }, 20_000).unref();
        relay.onClose(() => clearInterval(ping));
        if (instances.attachRelay(user.id, relay, trust, { ...(name && { name }), platform: brainPlatform(req.headers[brainPlatformHeader]) })) {
          accounts.finishBrainSetup(user.id);
        }
      });
    },
  };
}
