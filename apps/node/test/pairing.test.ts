import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { directory, loadConfig, pair } from "../src/config.ts";
import { loginDevice, pairDevice } from "../src/pairing.ts";
import { workspace } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function fixture() {
  const f = workspace();
  cleanup.push(() => rmSync(f.base, { recursive: true, force: true }));
  const requests: [string | undefined, string | undefined, unknown][] = [];
  const user = { id: "user", username: "owner", role: "user" };
  const nodeToken = "user.test-node-token", sessionToken = "test-session-token", nodeId = "brain-node-id";
  const setCookie = "alter_gw_4300=" + sessionToken + "; Path=/; HttpOnly; SameSite=Lax";
  const web = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push([req.method, req.url, body]);
    if (body.password === "wrong") return res.writeHead(401).end();
    if (body.code === "invalid-result") return res.writeHead(200).end("{}");
    res.setHeader("Set-Cookie", setCookie);
    res.end(JSON.stringify({ user, nodeToken, sessionToken, nodeId, server }));
  });
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  cleanup.push(() => new Promise<void>(resolve => { web.close(() => resolve()); web.closeAllConnections(); }));
  const server = "http://127.0.0.1:" + (web.address() as AddressInfo).port;
  return { ...f, requests, server, user, nodeToken, sessionToken, nodeId, setCookie };
}

test("imported device login and code pairing persist a private session and reuse local config", async () => {
  const f = await fixture();
  const login = await loginDevice({ dir: f.dir, server: f.server.replace("http:", "ws:"), username: "owner",
    password: "password", roots: [f.root] });
  const name = hostname().replace(/\.local$/i, "");
  expect(f.requests).toEqual([["POST", "/gateway/device/login", { username: "owner", password: "password", name }]]);
  expect(login).toMatchObject({ user: f.user, server: f.server, nodeToken: f.nodeToken, sessionToken: f.sessionToken,
    nodeId: f.nodeId, setCookie: f.setCookie });
  expect(login.config.nodeId).not.toBe(login.nodeId);
  const session = join(f.dir, "session");
  expect(readFileSync(session, "utf8")).toBe(f.sessionToken);
  if (process.platform !== "win32") chmodSync(session, 0o644);
  const paired = await pairDevice({ dir: f.dir, server: f.server, code: "ABCD-EFGH", name: " 新电脑 " });
  expect(f.requests[1]).toEqual(["POST", "/gateway/device/pair", { code: "ABCD-EFGH", name: "新电脑" }]);
  expect(loadConfig(f.dir)).toMatchObject({ nodeId: login.config.nodeId, name: "新电脑", server: f.server,
    token: f.nodeToken, roots: [directory(f.root)] });
  expect(paired.config.nodeId).toBe(login.config.nodeId);
  expect(readFileSync(session, "utf8")).toBe(f.sessionToken);
  expect(readFileSync(join(f.dir, "config.json"), "utf8")).not.toContain(f.sessionToken);
  if (process.platform !== "win32") expect(statSync(session).mode & 0o777).toBe(0o600);
});

test("failed exchanges leave the config alone and a failed session write rolls back local pairing", async () => {
  const f = await fixture();
  const options = { dir: f.dir, server: f.server };
  await expect(loginDevice({ ...options, username: "owner", password: "wrong" })).rejects.toThrow("HTTP 401");
  await expect(pairDevice({ ...options, code: "invalid-result" })).rejects.toThrow("配对响应无效");
  expect(existsSync(f.dir)).toBe(false);
  pair(f.dir, f.server, "user.old-token", "Previous");
  const previous = loadConfig(f.dir);
  mkdirSync(join(f.dir, "session"));
  await expect(pairDevice({ ...options, code: "ABCD-EFGH", name: "New" })).rejects.toThrow();
  expect(loadConfig(f.dir)).toEqual(previous);
});

test("CLI reads the password from stdin and pairs by code with mutually exclusive flags", async () => {
  const f = await fixture();
  async function cli(args: string[], input = "") {
    const child = spawn(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), ...args],
      { env: { ...process.env, ALTER_NODE_HOME: f.dir } });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stdin.end(input);
    const [status] = await once(child, "close");
    return { status, output };
  }
  const target = ["--server", f.server];
  const loggedIn = await cli(["login", ...target, "--username", "owner", "--root", f.root, f.bin], " password \r\n");
  expect(loggedIn.status).toBe(0);
  expect(f.requests[0]?.[2]).toMatchObject({ username: "owner", password: " password " });
  expect(loadConfig(f.dir).roots).toEqual([directory(f.root), directory(f.bin)]);
  const paired = await cli(["pair", ...target, "--code", "ABCD-EFGH", "--name", "Laptop"]);
  expect(paired.status).toBe(0);
  expect(loadConfig(f.dir).name).toBe("Laptop");
  expect(loggedIn.output + paired.output).not.toMatch(/password|ABCD-EFGH|test-(node|session)-token/);
  expect((await cli(["pair", ...target, "--code", "ABCD-EFGH", "--token", f.nodeToken])).status).toBe(1);
  expect((await cli(["login", ...target, "--username", "owner", "--password", "password"])).status).toBe(1);
  expect(f.requests).toHaveLength(2);
});
