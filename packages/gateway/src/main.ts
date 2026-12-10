import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadRepoEnv } from "../../core/src/config.ts";
import { gatewayDirectory, readGatewaySecret, repoRoot } from "../../server/src/gateway-trust.ts";
import { openAccounts } from "./accounts.ts";
import { manageInstances } from "./instances.ts";
import { defaultTokenQuota } from "./plans.ts";
import { gatewayServer } from "./server.ts";

function port(value: string) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("Invalid port: " + value);
  return n;
}

export function defaultQuota(raw: string | undefined) {
  if (raw === undefined) return defaultTokenQuota;
  const value = raw.trim();
  if (!value || value.toLowerCase() === "unlimited") return null;
  const quota = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(quota)) {
    throw new Error("ALTER_DEFAULT_TOKEN_QUOTA must be a nonnegative integer or unlimited");
  }
  return quota;
}

function sharedSecret(env: NodeJS.ProcessEnv, dir: string) {
  const existing = readGatewaySecret(env);
  if (existing) return existing;
  const temp = join(dir, "secret." + randomBytes(8).toString("hex"));
  writeFileSync(temp, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  try { linkSync(temp, join(dir, "secret")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  finally { unlinkSync(temp); }
  const secret = readGatewaySecret(env);
  if (!secret) throw new Error("Empty gateway secret file");
  return secret;
}

export async function openGateway(env: NodeJS.ProcessEnv) {
  const listenPort = port(env.ALTER_GATEWAY_PORT || "4300");
  const basePort = port(env.ALTER_INSTANCE_BASE_PORT || "4400");
  const tokenQuota = defaultQuota(env.ALTER_DEFAULT_TOKEN_QUOTA);
  const admin = new URL(env.ALTER_ADMIN_INSTANCE || "http://127.0.0.1:4317");
  if (admin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(admin.hostname) ||
      admin.pathname !== "/" || admin.username || admin.password || admin.search || admin.hash) throw new Error("Expected local HTTP ALTER_ADMIN_INSTANCE");
  const adminPort = port(admin.port || "80");
  if (listenPort === adminPort) throw new Error("Gateway and administrator instance must have different ports");
  const dir = gatewayDirectory(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secret = sharedSecret(env, dir);
  const accounts = await openAccounts(join(dir, "accounts.sqlite"), basePort, env.ALTER_ADMIN_USERNAME || "admin",
    env.ALTER_WEB_PASSWORD, [adminPort, listenPort], tokenQuota, env.ALTER_OFFICIAL_HUB === "1" && env.ALTER_OFFICIAL_TRIAL === "1");
  const instances = manageInstances({ env, usersDir: join(dirname(dir), "users"), secret, adminPort, gatewayPort: listenPort });
  const desktopReleases = resolve(repoRoot, env.ALTER_DESKTOP_RELEASES || join(dir, "desktop"));
  const pages = resolve(repoRoot, env.ALTER_GATEWAY_PAGES || join(dir, "pages"));
  let web: ReturnType<typeof gatewayServer> | undefined;
  try {
    web = gatewayServer(accounts, instances, { env, secret, desktopReleases, pages });
    web.server.listen(listenPort, env.ALTER_GATEWAY_HOST || "127.0.0.1");
    await once(web.server, "listening");
  } catch (error) { await web?.close(); accounts.close(); throw error; }
  const opened = web;
  return { server: opened.server, async close() { await opened.close(); accounts.close(); } };
}

if (import.meta.main) {
  if (process.env.ALTER_RUNTIME !== "container" && process.env.ALTER_RUNTIME !== "development") loadRepoEnv();
  const web = await openGateway(process.env);
  console.log("Alter gateway listening on", web.server.address());
  await Promise.race([once(process, "SIGINT"), once(process, "SIGTERM")]);
  await web.close();
}
