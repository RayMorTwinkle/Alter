import { validIceServers, type IceServer } from "@alter/node-protocol";
import { HttpError } from "@alter/server/static";

export function iceProvider(env: NodeJS.ProcessEnv, request = fetch, now = Date.now) {
  const key = env.ALTER_TURN_KEY_ID, token = env.ALTER_TURN_API_TOKEN;
  let cache: { expires: number; servers: Promise<IceServer[]> } | undefined;

  async function generate(): Promise<IceServer[]> {
    const response = await request(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(key!)}/credentials/generate-ice-servers`,
      { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 86400 }), signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) throw new Error();
    const { iceServers } = await response.json();
    if (!validIceServers(iceServers)) throw new Error();
    const servers = iceServers.flatMap(server => {
      const { urls } = server;
      const usable = (url: string) => !/:53(?:\?|$)/.test(url);
      if (typeof urls === "string") return usable(urls) ? [server] : [];
      const filtered = urls.filter(usable);
      return filtered.length ? [{ ...server, urls: filtered }] : [];
    });
    if (!servers.length) throw new Error();
    return servers;
  }

  return async (): Promise<IceServer[]> => {
    if (!key || !token) return [{ urls: "stun:stun.cloudflare.com:3478" }];
    if (!cache || cache.expires <= now()) {
      const servers = generate().catch(() => {
        if (cache?.servers === servers) cache = undefined;
        throw new HttpError(502, "TURN credentials unavailable");
      });
      cache = { expires: now() + 12 * 3600_000, servers };
    }
    return cache.servers;
  };
}
