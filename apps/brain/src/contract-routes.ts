import { once } from "node:events";
import { HostError, type AlterApp, type PluginRoute, PluginHttpError } from "@alter/core";
import { jsonObject, readBody } from "@alter/core/http";
import { check, record, type Caller, type Invoke, type Manifest } from "@alter/plugin-runtime";

type Run = (call: Invoke, caller?: Caller) => Promise<unknown>;

export function mountContract(app: AlterApp, id: string, manifest: Manifest, run: Run, failure: (id: string, method: string, error: unknown) => void) {
  const routes: PluginRoute[] = [];
  for (const node of [true, false]) {
    for (const spec of (node ? manifest.node?.routes : manifest.web) ?? []) {
      const prefix = (node ? "/api/node/plugins/" : "/api/plugins/") + id;
      const pattern = new RegExp("^" + prefix + spec.path.replace(/:([a-z][a-z0-9_]*)/g, "(?<$1>[A-Za-z0-9_-]+)") + "$");
      routes.push({ method: spec.method, publicCallback:spec.publicCallback,
        path: spec.publicCallback ? "/api/" + id + spec.path : pattern, async handle(ctx) {
        if (node !== !!ctx.nodeId) throw new PluginHttpError(403, "Invalid route scope");
        const { req, res } = ctx;
        res.setHeader("Cache-Control", "no-store");
        if ((spec.method === "POST" || spec.method === "PATCH") && req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
          throw new PluginHttpError(415, "Expected JSON");
        const stop = new AbortController();
        res.once("close", () => stop.abort());
        const body = (spec.method === "POST" || spec.method === "PATCH") ? jsonObject(await readBody(req, spec.maxBodyBytes)) : {};
        const params = pattern.exec(ctx.path)?.groups ?? {};
        const search = new URL(req.url!, "http://localhost").searchParams;
        if (spec.publicCallback) {
          res.setHeader("Referrer-Policy","no-referrer");
          if ([...search.keys()].some(key => search.getAll(key).length !== 1)) return ctx.json(400,{error:"Duplicate parameter"});
        }
        const query = Object.fromEntries(search);
        try {
          const reply = await run({ kind: node ? "nodeRoutes" : "web", name: spec.name, nodeId: ctx.nodeId, args: { body, query, params, ...(!node && !spec.publicCallback && {origin:ctx.origin()}) } }, {
            signal: stop.signal,
            async write(chunk) {
              check(!spec.publicCallback && record(chunk) && typeof chunk.data === "string" && chunk.data.length <= 87384 && chunk.status === 200 &&
                (chunk.contentType === "application/x-ndjson" || chunk.contentType === "application/octet-stream" ||
                chunk.contentType === "audio/wav"), "Invalid plugin stream");
              const bytes = Buffer.from(chunk.data, "base64");
              check(bytes.toString("base64") === chunk.data, "Invalid stream chunk");
              if (!res.headersSent) res.writeHead(200, { "Content-Type": chunk.contentType, "X-Accel-Buffering": "no",
                "Cache-Control": "no-store, no-transform", "X-Content-Type-Options": "nosniff" });
              if (!res.write(bytes)) await once(res, "drain", { signal: stop.signal });
            },
          });
          if (res.headersSent) { res.end(); return; }
          check(record(reply) && typeof reply.status === "number" && Number.isInteger(reply.status) &&
            reply.status >= 200 && reply.status <= 599 && Object.hasOwn(reply, "body"), "Invalid plugin response");
          if (reply.status === 302) {
            const url = reply.body;
            check(!node && typeof url === "string" && (url === "/app" || !spec.publicCallback && URL.parse(url)?.protocol === "https:"),"Unsafe redirect");
            res.writeHead(302,{ Location:url }).end();
          } else if (reply.status === 204) res.writeHead(204).end();
          else ctx.json(reply.status, reply.body);
        } catch (error) {
          if (res.headersSent) { res.destroy(); return; }
          if (error instanceof HostError) {
            const status = { revoked: 403, invalid: 400, quota: 429, unavailable: 503, upstream: 502, timeout: 504 };
            return ctx.json(status[error.code], { ok: false, error: { code: error.code, retryable: error.retryable, message: error.message } });
          }
          throw error;
        }
      } });
    }
  }
  const unbind = manifest.node && app.nodes.bindPlugin(id, {
    hostCapabilities: manifest.hostCapabilities ?? [], defaultGrants: manifest.defaultGrants,
    sources: (manifest.node.sources ?? []).map(s => ({ ...s, async handle(nodeId, event, receivedAt, signal) {
      const result = await run({ kind: "nodeSources", name: s.name, nodeId, args: { event, receivedAt } }, { signal });
      check(result === "consume" || result === "triage", "Invalid source decision");
      return result;
    } })),
    tools: (manifest.node.tools ?? []).map(t => ({ ...t, async validOutput(output) {
      return !t.validator || await run({ kind: "validators", name: t.validator, args: output }) === true;
    } })),
  });
  const stop = new AbortController();
  const busy = new Set<string>();
  async function tick(name: string) {
    if (busy.has(name) || stop.signal.aborted) return;
    const job = app.records.due(id, name);
    if (!job) return;
    busy.add(name);
    try {
      const denied = await app.nodes.authorizeStorage(id, null, "schedule");
      if (stop.signal.aborted) return;
      if (denied) { app.records.settle(job, false); return; }
      await run({ kind: "tasks", name: job.name, args: { key: job.key } }, { signal: stop.signal });
      if (!stop.signal.aborted) app.records.settle(job, true);
    } catch (error) {
      if (!stop.signal.aborted) { app.records.settle(job, false); failure(id, job.name, error); }
    } finally { busy.delete(name); }
  }
  for (const task of manifest.tasks ?? []) if (task.everyMs)
    app.records.schedule(id, task.name, "", app.now() + task.everyMs, task.everyMs);
  const timer = manifest.tasks?.length ? setInterval(() => {
    for (const task of manifest.tasks!) void tick(task.name).catch(error => failure(id, "schedule", error));
  }, 500).unref() : undefined;
  return { routes, close() { clearInterval(timer); stop.abort(); unbind?.(); } };
}
