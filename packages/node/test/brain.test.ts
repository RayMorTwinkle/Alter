import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { packBrainDirectory, restoreWindowsBrainLinks, unpackBrainArchive } from "@alter/node-protocol/brain-archive";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { brainStatus, disableBrain, enableBrain } from "../src/brain.ts";
import { loadConfig, pair, unpair } from "../src/config.ts";

const token = "brain.user." + "x".repeat(43), trust = "t".repeat(64);
const env = { ALTER_ROLE: "user", ALTER_AUTH: "gateway", ALTER_USER_ID: "user" };

it.skipIf(process.platform !== "win32")("restores a runtime dependency as a junction in the final directory", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "alter-brain-link-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "packages", "server");
  await mkdir(target, { recursive: true });
  await mkdir(join(dir, "node_modules", "@alter"), { recursive: true });
  await writeFile(join(target, "hello.txt"), "working");
  const manifest = join(dir, ".brain-links.json");
  await writeFile(manifest, JSON.stringify({ "node_modules/@alter/server": "packages/server" }));
  await restoreWindowsBrainLinks(dir);
  expect(await readFile(join(dir, "node_modules", "@alter", "server", "hello.txt"), "utf8")).toBe("working");
  await writeFile(manifest, JSON.stringify({ "node_modules/@alter/outside": "../escape" }));
  await expect(restoreWindowsBrainLinks(dir)).rejects.toThrow("Invalid Brain dependency path");
});

async function fixture(cleanup: (fn: () => void | Promise<void>) => void) {
  const home = await mkdtemp(join(tmpdir(), "alter-node-brain-"));
  cleanup(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "node");
  const runtime = join(home, "package"), data = join(home, "data"), returned = join(home, "returned");
  await Promise.all([runtime, data, returned].map(folder => mkdir(folder)));
  {
    using db = new DatabaseSync(join(data, "main.sqlite"));
    db.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('cloud')");
  }
  await writeFile(join(runtime, "main.mjs"), `
    import { createServer } from "node:http";
    import { createHash } from "node:crypto";
    import { DatabaseSync } from "node:sqlite";
    import { join } from "node:path";
    const db = new DatabaseSync(join(process.env.ALTER_DATA_DIR, "main.sqlite"));
    const web = createServer((req, res) => {
      if (req.url === "/healthz") return res.writeHead(200).end();
      if (req.url === "/api/nodes" && req.headers["x-alter-gateway-secret"] === "${trust}" &&
          req.headers["x-alter-user"] === "user" && process.env.ALTER_LLM_API_KEY?.startsWith("brain.user.")) {
        db.exec("INSERT INTO sample VALUES ('provisioned')");
        return res.writeHead(201).end(JSON.stringify({token: "user.local-node"}));
      }
      res.writeHead(401).end();
    });
    const sockets = new Set();
    web.on("upgrade", (req, socket) => {
      if (req.headers["x-alter-gateway-secret"] !== "${trust}" || req.headers.authorization !== "Bearer user.local-node") {
        socket.end("HTTP/1.1 401 Unauthorized\\r\\nContent-Length: 0\\r\\n\\r\\n");
        return;
      }
      const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      socket.write("HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
      socket.resume();
    });
    web.listen(Number(process.env.ALTER_WEB_PORT), "127.0.0.1", () => process.send("ready"));
    const close = () => {
      for (const socket of sockets) socket.destroy();
      web.close(() => { db.close(); process.exit(0); });
    };
    process.on("SIGTERM", close);
    process.on("disconnect", close);
  `);
  await writeFile(join(runtime, ".brain-links.json"), "{}");
  const bundle = join(home, "runtime.tgz"), exported = join(home, "export.tgz");
  await packBrainDirectory(runtime, bundle);
  await packBrainDirectory(data, exported);
  const hash = createHash("sha256").update(await readFile(bundle)).digest("hex");
  let current = "cloud", corrupt = false, uploaded = 0, relayConnections = 0, version = "test-v1";
  let activeToken = token, dropClaim = false;
  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/gateway/brain/claim") {
        expect(req.headers.authorization).toBeUndefined();
        const input = JSON.parse(Buffer.concat(await req.toArray()).toString());
        expect(input).toMatchObject({ code: "ABC", name: "test" });
        activeToken = input.setupToken ?? token;
        current = "local";
        if (dropClaim) { dropClaim = false; req.socket.destroy(); return; }
        return res.writeHead(201).end(JSON.stringify({ userId: "user", token: activeToken, trustSecret: trust, env }));
      }
      if (req.headers.authorization !== "Bearer " + activeToken || current !== "local") return res.writeHead(401).end();
      const url = new URL(req.url ?? "/", "http://localhost");
      const runtimeTarget = process.platform === "win32" ? "win32-" + process.arch : null;
      if (url.pathname === "/gateway/brain/runtime.json") {
        expect(url.searchParams.get("target")).toBe(runtimeTarget);
        return res.end(JSON.stringify({ version, sha256: corrupt ? "0".repeat(64) : hash, size: (await stat(bundle)).size, entry: "main.mjs" }));
      }
      if (url.pathname === "/gateway/brain/runtime.tgz" || req.url === "/gateway/brain/export") {
        if (url.pathname.endsWith("runtime.tgz")) expect(url.searchParams.get("target")).toBe(runtimeTarget);
        return await pipeline(createReadStream(url.pathname.endsWith("export") ? exported : bundle), res);
      }
      if (req.url === "/gateway/brain/cancel-setup" && req.method === "POST") {
        current = "cloud";
        return res.writeHead(204).end();
      }
      if (req.url === "/gateway/brain/cloud" && req.method === "POST") {
        if (req.headers["content-type"] === "application/gzip") {
          uploaded++;
          const upload = join(home, "upload.tgz");
          await writeFile(upload, Buffer.concat(await req.toArray()));
          await unpackBrainArchive(upload, returned);
        }
        current = "cloud";
        return res.end('{"brain":"cloud"}');
      }
      res.writeHead(404).end();
    } catch (error) { res.writeHead(500).end(JSON.stringify({ error: String(error) })); }
  });
  const relay = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/gateway/brain/connect" || req.headers.authorization !== "Bearer " + activeToken) return socket.destroy();
    relay.handleUpgrade(req, socket, head, () => { relayConnections++; });
  });
  cleanup(() => {
    for (const ws of relay.clients) ws.terminate();
    relay.close();
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return { home, dir, returned, base, state: () => current, uploads: () => uploaded, relays: () => relayConnections,
    corrupt: () => { corrupt = true; }, dropClaim: () => { dropClaim = true; }, upgrade: () => { version = "test-v2"; } };
}

it("enables, updates and supervises a local Brain, then uploads a snapshot before clearing pairing", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  pair(f.dir, f.base, "user.previously-paired", "test", [f.home]);
  await expect(enableBrain(f.dir, { server: f.base, code: "ABC", name: "test" })).rejects.toThrow("请先 alter-node unpair");
  unpair(f.dir);
  await enableBrain(f.dir, { server: f.base, code: "ABC", name: "test" });
  expect(f.state()).toBe("local");
  const saved = JSON.parse(await readFile(join(f.dir, "brain.json"), "utf8"));
  expect(saved).toMatchObject({ server: f.base, userId: "user", token, trustSecret: trust, env, runtimeVersion: "test-v1" });
  if (process.platform !== "win32") expect((await stat(join(f.dir, "brain.json"))).mode & 0o777).toBe(0o600);
  expect(loadConfig(f.dir)).toMatchObject({ roots: [await realpath(f.home)],
    server: `http://127.0.0.1:${saved.port}`, token: "user.local-node" });
  expect(brainStatus(f.dir)).toMatchObject({ enabled: true, running: false, relay: "offline" });

  f.upgrade();
  const child = spawn(process.execPath, [resolve(import.meta.dirname, "../src/cli.ts"), "run"], {
    env: { ...process.env, ALTER_NODE_HOME: f.dir }, stdio: "ignore",
  });
  const closed = once(child, "close");
  onTestFinished(async () => { child.kill("SIGTERM"); await closed; });
  await expect.poll(() => brainStatus(f.dir), { timeout: 12_000 }).toMatchObject({
    enabled: true, running: true, relay: "connected", version: "test-v2", port: saved.port,
  });
  expect(f.relays()).toBe(1);
  await expect(stat(join(f.dir, "brain/runtime/test-v1"))).rejects.toMatchObject({ code: "ENOENT" });
  await disableBrain(f.dir);
  expect((await closed)[0]).toBe(0);
  expect(brainStatus(f.dir)).toEqual({ enabled: false, running: false, relay: "offline" });
  expect(f.state()).toBe("cloud");
  expect(f.uploads()).toBe(1);
  expect(loadConfig(f.dir)).toMatchObject({ token: "", server: "", name: "test" });
  await expect(stat(join(f.dir, "brain/data"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(f.dir, "brain/runtime"))).rejects.toMatchObject({ code: "ENOENT" });
  using migrated = new DatabaseSync(join(f.returned, "main.sqlite"));
  expect(migrated.prepare("SELECT value FROM sample ORDER BY rowid").all()).toEqual([{ value: "cloud" }, { value: "provisioned" }]);
}, 20_000);

it("rolls back a corrupted download and supports returning to cloud without uploading data", async ({ onTestFinished }) => {
  const bad = await fixture(onTestFinished);
  bad.corrupt();
  await expect(enableBrain(bad.dir, { server: bad.base, code: "ABC", name: "test" })).rejects.toThrow("SHA-256");
  expect(bad.state()).toBe("cloud");
  expect(brainStatus(bad.dir).enabled).toBe(false);
  await expect(stat(join(bad.dir, "brain-claim.json"))).rejects.toMatchObject({ code: "ENOENT" });
  const f = await fixture(onTestFinished);
  await enableBrain(f.dir, { server: f.base, code: "ABC", name: "test" });
  await disableBrain(f.dir, true);
  expect(f.state()).toBe("cloud");
  expect(f.uploads()).toBe(0);
  expect(brainStatus(f.dir).enabled).toBe(false);
}, 15_000);

it("cancels the setup and can retry when the claim response is lost", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  const options = { server: f.base, code: "ABC", name: "test", userId: "user" };
  f.dropClaim();
  await expect(enableBrain(f.dir, options)).rejects.toThrow();
  expect(f.state()).toBe("cloud");
  await expect(stat(join(f.dir, "brain-claim.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await enableBrain(f.dir, options);
  expect(brainStatus(f.dir).enabled).toBe(true);
}, 15_000);
