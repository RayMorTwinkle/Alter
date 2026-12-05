import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { archiveBrainData, unpackBrainArchive } from "@alter/node-protocol/brain-archive";
import { relayMaxPayload, relayServer } from "@alter/node-protocol/relay";
import { WebSocketServer } from "ws";
import { body, json } from "../../server/src/http.ts";
import { gatewayDirectory, repoRoot } from "../../server/src/gateway-trust.ts";
import { HttpError } from "../../server/src/static.ts";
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
    async claim(user: User, origin: string, res: ServerResponse) {
      requireBrainUser(user);
      if (user.brain === "local") throw new HttpError(409, localBrainConflict);
      return instances.transition(user.id, async () => {
        disconnect(user.id);
        await instances.stop(user.id);
        if (res.destroyed) return;
        const token = `brain.${user.id}.${randomBytes(32).toString("base64url")}`;
        const trustSecret = randomBytes(32).toString("hex");
        accounts.setLocalBrain(user.id, token, keys.encrypt(user.id, trustSecret));
        return json(res, 201, { userId: user.id, token, trustSecret, env: brainEnv(env, user, origin) });
      });
    },

    async exportData(req: IncomingMessage, res: ServerResponse) {
      const { user } = authenticate(req);
      return instances.transition(user.id, async () => {
        if (!instances.stopped(user.id)) throw new HttpError(409, "云端 Brain 必须先停止");
        const temp = await mkdtemp(join(tmpdir(), "alter-brain-export-"));
        try {
          const file = join(temp, "data.tar.gz");
          await archiveBrainData(join(users, user.id), file);
          if (res.destroyed) return;
          res.writeHead(200, { "Content-Type": "application/gzip" });
          await pipeline(createReadStream(file), res);
        } finally { await rm(temp, { recursive: true, force: true }); }
      });
    },

    async cloud(req: IncomingMessage, res: ServerResponse, current: () => User | undefined) {
      const bearer = req.headers.authorization !== undefined;
      const user = bearer ? authenticate(req).user : current();
      if (!user) throw new HttpError(401, "Login required");
      requireBrainUser(user);
      const upload = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/gzip";
      if (upload && !bearer) throw new HttpError(403, "上传 Brain 数据需要 Brain 令牌");
      if (!upload) {
        if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0) > 0) await body(req, true);
      }
      return instances.transition(user.id, async () => {
        let stage: string | undefined;
        try {
          let data: string | undefined;
          if (upload) {
            await mkdir(users, { recursive: true, mode: 0o700 });
            stage = await mkdtemp(join(users, ".brain-import-"));
            data = join(stage, "data");
            await mkdir(data, { mode: 0o700 });
            const file = join(stage, "upload.tar.gz");
            await pipeline(req, createWriteStream(file, { mode: 0o600 }));
            try { await unpackBrainArchive(file, data); }
            catch { throw new HttpError(400, "无效的 Brain 数据包，需要有效的 main.sqlite"); }
          }
          if (res.destroyed) return;
          const owner = bearer ? authenticate(req).user : current();
          if (!owner || owner.id !== user.id) throw new HttpError(401, "Login required");
          requireBrainUser(owner);
          if (owner.brain === "cloud") return json(res, 200, { brain: "cloud" });
          if (data) {
            const active = join(users, user.id);
            let timestamp = Date.now();
            while (existsSync(`${active}.archive-${timestamp}`)) timestamp++;
            const archive = `${active}.archive-${timestamp}`;
            let archived = false, installed = false;
            try {
              try { renameSync(active, archive); archived = true; }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
              renameSync(data, active);
              installed = true;
              accounts.setCloudBrain(user.id);
            } catch (error) {
              if (installed) renameSync(active, data);
              if (archived) renameSync(archive, active);
              throw error;
            }
          } else accounts.setCloudBrain(user.id);
          instances.disconnectRelay(user.id);
          disconnect(user.id);
          return json(res, 200, { brain: "cloud" });
        } finally { if (stage) await rm(stage, { recursive: true, force: true }); }
      });
    },

    async download(req: IncomingMessage, res: ServerResponse, archive: boolean) {
      authenticate(req);
      const file = await open(join(runtime, archive ? "runtime.tgz" : "runtime.json"), "r").catch((error: NodeJS.ErrnoException) => {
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
      wss.handleUpgrade(req, socket, head, ws => {
        const relay = relayServer(ws);
        let alive = true;
        ws.on("pong", () => { alive = true; });
        const ping = setInterval(() => {
          if (!alive) return relay.close();
          alive = false;
          ws.ping();
        }, 20_000).unref();
        relay.onClose(() => clearInterval(ping));
        instances.attachRelay(user.id, relay, trust);
      });
    },
  };
}
