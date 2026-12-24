import type { IncomingMessage } from "node:http";
import { ModelPoolError, type ModelFetch, type ModelPool } from "@alter/core";
import { createPublicHttpFetch } from "@alter/core/net";
import { body } from "@alter/core/http";
import { HttpError } from "@alter/core/static";

export function modelProviderFetch(allowPrivate = true): ModelFetch | undefined {
  if (allowPrivate) return;
  return createPublicHttpFetch({
    privateError: () => new ModelPoolError(400, "模型供应商地址必须指向公网"),
  });
}

export async function modelPoolRoute(pool: ModelPool | undefined, path: string, req: IncomingMessage): Promise<{ status: number; data?: unknown }> {
  const method = req.method;
  if (path === "/api/model-pool" && method === "GET") {
    pool?.syncEnvironment();
    await Promise.all([pool?.loadCatalog(), pool?.refreshAliases()]);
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
