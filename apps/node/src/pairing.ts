import { hostname } from "node:os";
import { configDir, directory, pair, serverOrigin } from "./config.ts";

type PairingOptions = { server: string; name?: string; roots?: string[]; dir?: string };
type DeviceCredentials = {
  user: { id: string; username: string; role: "admin" | "user" };
  nodeToken: string;
  nodeId?: string;
  sessionToken: string;
  server: string;
};

async function exchange(path: string, options: PairingOptions, credentials: Record<string, string>) {
  const server = serverOrigin(options.server);
  const dir = options.dir ?? configDir();
  const name = options.name?.trim() || hostname().replace(/\.local$/i, "");
  const roots = options.roots?.map(directory);
  const reply = await fetch(server + path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...credentials, name }), redirect: "error", signal: AbortSignal.timeout(35_000),
  });
  if (!reply.ok) {
    await reply.body?.cancel();
    const detail = reply.status === 429 ? "，尝试次数过多" : reply.status === 401 ? "，登录凭证无效" :
      reply.status === 400 && "code" in credentials ? "，请检查配对码和设备名称" : "";
    throw new Error(`网关配对失败（HTTP ${reply.status}${detail}）`);
  }
  const result: DeviceCredentials = await reply.json().catch(() => null);
  if (!result || typeof result.user?.id !== "string" || typeof result.user.username !== "string" ||
      !["admin", "user"].includes(result.user.role) || typeof result.nodeToken !== "string" ||
      (result.nodeId !== undefined && typeof result.nodeId !== "string") ||
      typeof result.sessionToken !== "string" || !/^[\w-]+$/.test(result.sessionToken) || typeof result.server !== "string") {
    throw new Error("网关配对响应无效");
  }
  const config = pair(dir, result.server, result.nodeToken, name, roots, result.sessionToken);
  return { ...result, config, setCookie: reply.headers.get("set-cookie") };
}

export function loginDevice({ username, password, ...options }: PairingOptions & { username: string; password: string }) {
  return exchange("/gateway/device/login", options, { username, password });
}

export function pairDevice({ code, ...options }: PairingOptions & { code: string }) {
  return exchange("/gateway/device/pair", options, { code });
}
