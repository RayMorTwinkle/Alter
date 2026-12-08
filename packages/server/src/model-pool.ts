import { lookup } from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { ModelPoolError, type ModelFetch, type ModelPool } from "@alter/core";
import { publicAddress } from "../../plugin-runtime/src/http.ts";
import { body } from "./http.ts";
import { HttpError } from "./static.ts";

export function modelProviderFetch(allowPrivate = true): ModelFetch | undefined {
  if (allowPrivate) return;
  return async (url, init) => {
    const blocked = () => new ModelPoolError(400, "模型供应商地址必须指向公网");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && !publicAddress(host)) throw blocked();
    const transport = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const req = transport.request(url, { method: init.method, headers: Object.fromEntries(new Headers(init.headers)),
        signal: init.signal ?? undefined, agent: false,
        lookup(hostname, options, cb) {
          void lookup(hostname, { all: true }).then(addresses => {
            const first = addresses[0];
            if (!first || !addresses.every(({ address }) => publicAddress(address))) cb(blocked(), "", 0);
            else if (options.all) cb(null, addresses);
            else cb(null, first.address, first.family);
          }, error => cb(error, "", 0));
        },
      }, res => {
        const status = res.statusCode!;
        if (status < 200 || status > 599) { res.destroy(); reject(new Error("Invalid upstream status")); return; }
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) if (typeof value === "string") headers.set(key, value);
        if ([204, 205, 304].includes(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
        } else resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
      });
      req.on("error", reject);
      req.on("upgrade", (_, socket) => { socket.destroy(); reject(new Error("Unexpected upstream upgrade")); });
      req.end(typeof init.body === "string" ? init.body : undefined);
    });
  };
}

export async function modelPoolRoute(pool: ModelPool | undefined, path: string, req: IncomingMessage): Promise<{ status: number; data?: unknown }> {
  const method = req.method;
  if (path === "/api/model-pool" && method === "GET") {
    pool?.syncEnvironment();
    await pool?.loadCatalog();
    return { status: 200, data: pool?.view() ?? { providers: [], chains: { main: [], task: [] } } };
  }
  if (!pool) throw new HttpError(404, "Model pool unavailable");
  if (path === "/api/model-pool/providers" && method === "POST") return { status: 201, data: await pool.create(await body(req)) };
  if (path === "/api/model-pool/chains" && method === "PUT") return { status: 200, data: pool.setChains(await body(req)) };
  const match = /^\/api\/model-pool\/providers\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (!match) throw new HttpError(404, "Unknown endpoint");
  const id = match[1]!, action = match[2];
  if (!action && method === "PATCH") return { status: 200, data: pool.patch(id, await body(req)) };
  if (!action && method === "DELETE") { pool.remove(id); return { status: 204 }; }
  if (action === "refresh" && method === "POST") return { status: 200, data: await pool.refresh(id) };
  if (action === "test" && method === "POST") return { status: 200, data: await pool.test(id, await body(req, true)) };
  if (action === "models" && method === "POST") return { status: 201, data: await pool.addModel(id, await body(req)) };
  if (action?.startsWith("models/") && method === "PATCH") return { status: 200, data: pool.patchModel(id, action.slice(7), await body(req)) };
  if (action?.startsWith("models/") && method === "DELETE") return { status: 200, data: pool.removeModel(id, action.slice(7)) };
  throw new HttpError(404, "Unknown endpoint");
}
