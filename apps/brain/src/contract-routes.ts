import { once } from "node:events";
import { type AlterApp, type PluginRoute, PluginHttpError } from "@alter/core";
import { jsonObject, readBody } from "@alter/core/http";
import { check, record, type Caller, type Invoke, type Manifest } from "@alter/plugin-runtime";

type Run = (call: Invoke, caller?: Caller) => Promise<unknown>;

export function mountContract(app: AlterApp, id: string, manifest: Manifest, run: Run, failure: (id: string, method: string, error: unknown) => void) {
  const routes: PluginRoute[] = [];
  for (const node of [true, false]) {
    for (const spec of (node ? manifest.node?.routes : manifest.web) ?? []) {
      const prefix = (node ? "/api/node/plugins/" : "/api/plugins/") + id;
      const pattern = new RegExp("^" + prefix + spec.path.replace(/:([a-z][a-z0-9_]*)/g, "(?<$1>[A-Za-z0-9_-]+)") + "$");
      routes.push({ method: spec.method, path: pattern, async handle(ctx) {
        if (node !== !!ctx.nodeId) throw new PluginHttpError(403, "Invalid route scope");
        const { req, res } = ctx;
        if (spec.method === "POST" && req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
          throw new PluginHttpError(415, "Expected JSON");
        const stop = new AbortController();
        res.once("close", () => stop.abort());
        const body = spec.method === "POST" ? jsonObject(await readBody(req, spec.maxBodyBytes)) : {};
        const params = pattern.exec(ctx.path)?.groups ?? {};
        const query = Object.fromEntries(new URL(req.url!, "http://localhost").searchParams);
        try {
          const reply = await run({ kind: node ? "nodeRoutes" : "web", name: spec.name, nodeId: ctx.nodeId, args: { body, query, params } }, {
            signal: stop.signal,
            async write(chunk) {
              check(record(chunk) && typeof chunk.data === "string" && chunk.data.length <= 87384 && chunk.status === 200 &&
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
          if (reply.status === 204) res.writeHead(204).end();
          else ctx.json(reply.status, reply.body);
        } catch (error) {
          if (res.headersSent) { res.destroy(); return; }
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
  let busy = false;
  async function tick() {
    if (busy || stop.signal.aborted) return;
    const job = app.records.due(id);
    if (!job) return;
    busy = true;
    try {
      if (manifest.tasks?.some(t => t.name === job.name)) {
        if (await app.nodes.authorizeStorage(id, null, "schedule")) return;
        await run({ kind: "tasks", name: job.name, args: { key: job.key } }, { signal: stop.signal });
      }
      if (!stop.signal.aborted) app.records.settle(job, true);
    } catch (error) {
      if (!stop.signal.aborted) { app.records.settle(job, false); failure(id, job.name, error); }
    } finally { busy = false; }
  }
  for (const task of manifest.tasks ?? []) if (task.everyMs)
    app.records.schedule(id, task.name, "", app.now() + task.everyMs, task.everyMs);
  const timer = manifest.tasks?.length ? setInterval(() => void tick().catch(error => failure(id, "schedule", error)), 500).unref() : undefined;
  return { routes, close() { clearInterval(timer); stop.abort(); unbind?.(); } };
}
