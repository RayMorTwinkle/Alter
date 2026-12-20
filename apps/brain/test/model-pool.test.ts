import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { context, type ModelPoolProvider, type ModelPoolView } from "@alter/core";
import { httpError } from "../../../packages/core/test/fixtures/gateway.ts";
import { modelProviderFetch } from "../src/model-pool.ts";
import { cleanup, setup } from "./web-fixture.ts";

it("authenticates and validates model pool writes, refreshes and tests a local provider", async () => {
  const web = await setup();
  const key = "fixture-secret-1357"; // gitleaks:allow
  let nextContext = 64_000;
  const calls: { url?: string; key?: string; body?: unknown }[] = [];
  const upstream = createServer(async (req, res) => {
    const call: typeof calls[number] = { url: req.url, key: req.headers.authorization };
    calls.push(call);
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "fixture/a:b", context_length: nextContext }] }));
    if (req.url === "/v1/chat/completions") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      call.body = JSON.parse(Buffer.concat(chunks).toString());
      return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
    }
    res.writeHead(404).end();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  cleanup.push(async () => { upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const root = "/api/model-pool";
  const write = (method: string, path: string, data?: unknown) => fetch(web.base + root + path, { method,
    headers: { cookie: web.sessionCookie(), ...(data === undefined ? {} : { "content-type": "application/json" }) }, body: JSON.stringify(data) });
  const get = async (): Promise<ModelPoolView> => (await web.read(root)).json();
  expect((await web.read(root)).status).toBe(401);
  expect((await write("POST", "/providers", { name: "fixture", baseUrl, apiKey: key })).status).toBe(401);
  await web.login();
  const initial = await get();
  expect(initial.providers[0]).toMatchObject({ id: "env", readonly: true, key: { set: true, last4: "-key" } });
  expect(initial.chains).toEqual({ main: [{ provider: "env", model: "offline/main" }], task: [{ provider: "env", model: "offline/task" }] });
  expect((await write("PATCH", "/providers/env", { name: "other" })).status).toBe(403);
  expect((await write("DELETE", "/providers/env")).status).toBe(403);
  expect((await write("POST", "/providers", { name: "bad", baseUrl: "file:///tmp/fixture", apiKey: key })).status).toBe(400);
  expect((await write("POST", "/providers", { name: "bad", baseUrl: "http://user:password@example.test", apiKey: key })).status).toBe(400);

  const created = await write("POST", "/providers", { name: "fixture", baseUrl, apiKey: key });
  expect(created.status).toBe(201);
  const provider: ModelPoolProvider = await created.json();
  expect(provider).toMatchObject({ name: "fixture", baseUrl, readonly: false, key: { set: true, last4: "1357" }, fetchedAt: expect.any(Number),
    models: [{ id: "fixture/a:b", enabled: false, capabilities: { contextWindow: 64_000, sources: { contextWindow: "provider" } } }] });
  expect(JSON.stringify(provider)).not.toContain(key);
  const path = "/providers/" + provider.id;
  const ref = { provider: provider.id, model: "fixture/a:b" };
  const modelPath = path + "/models/" + encodeURIComponent(ref.model);
  expect((await write("PUT", "/chains", { main: [ref], task: [] })).status).toBe(400);
  expect((await write("PATCH", modelPath, { overrides: { maxTokens: 0 } })).status).toBe(400);
  expect(await (await write("PATCH", modelPath, { enabled: true, overrides: { maxTokens: 120 } })).json())
    .toMatchObject({ models: [{ id: ref.model, enabled: true, capabilities: { maxTokens: 120, sources: { maxTokens: "manual" } } }] });
  const chains = { main: [{ ...ref, thinking: "off" }], task: [{ ...ref, thinking: "xhigh" }, ref] };
  expect(await (await write("PUT", "/chains", chains)).json()).toEqual(chains);
  for (const invalid of [null, 1, "extreme"]) {
    expect((await write("PUT", "/chains", { main: [{ ...ref, thinking: invalid }], task: [] })).status).toBe(400);
  }
  expect((await get()).chains).toEqual(chains);
  const manual = await write("POST", path + "/models", { id: "fixture/manual" });
  expect(manual.status).toBe(201);
  expect((await write("POST", path + "/models", { id: "fixture/manual" })).status).toBe(409);
  nextContext = 96_000;
  const refreshed = await write("POST", path + "/refresh");
  expect(refreshed.status).toBe(200);
  expect(await refreshed.json()).toMatchObject({ models: [{ enabled: true, capabilities: { contextWindow: 96_000, maxTokens: 120 } }, { id: "fixture/manual" }] });
  expect(await (await write("POST", path + "/test", { model: ref.model })).json()).toEqual({ ok: true });
  expect(calls).toMatchObject([{ url: "/v1/models", key: "Bearer " + key }, { url: "/v1/models" },
    { url: "/v1/chat/completions", body: { model: ref.model, max_tokens: 1, stream: false } }]);
  expect(await (await web.read("/api/models")).json()).toMatchObject([{ id: ref.model, sources: { contextWindow: "catalog" } }]);
  expect(await (await write("PATCH", path, { name: "changed", apiKey: "1234" })).json())
    .toMatchObject({ name: "changed", key: { set: true } });
  expect((await get()).providers.find(p => p.id === provider.id)?.key).toEqual({ set: true });
  expect((await write("DELETE", modelPath)).status).toBe(200);
  expect((await get()).chains).toEqual({ main: [], task: [] });
  expect((await write("DELETE", path)).status).toBe(204);
  expect((await get()).providers.map(p => p.id)).toEqual(["env"]);

  const failed = await write("POST", "/providers", { name: "failed import", baseUrl: baseUrl + "/missing", apiKey: key });
  expect(failed.status).toBe(201);
  expect(await failed.json()).toMatchObject({ error: expect.stringContaining("404"), models: [] });
});

it("blocks private addresses in public-only mode before connecting", async () => {
  const send = modelProviderFetch(false)!;
  for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
    await expect(send(new URL(`http://${host}:1/v1/models`), {})).rejects.toThrow("模型供应商地址必须指向公网");
  }
});

it("reports an active model cooldown and accounts for skipped requests on the web API", async () => {
  let requests = 0;
  const web = await setup((_, res) => { requests++; httpError(res, 402, "Insufficient balance"); });
  await web.login();
  for (const text of ["first", "second"]) {
    expect((await web.post("/api/messages", { text })).status).toBe(202);
    await web.app.main.waitForIdle(context);
  }
  expect(requests).toBe(1);
  const cooldown = { until: expect.any(Number), durationMs: 10 * 60_000, reason: "quota" };
  expect(await (await web.read("/api/model-pool")).json()).toMatchObject({ providers: [{ models: [
    { id: "offline/main", cooldown }, { id: "offline/task" },
  ] }] });
  expect(await (await web.read("/api/models")).json()).toMatchObject([{ id: "offline/main", cooldown }, { id: "offline/task" }]);
  expect(await (await web.read("/api/usage")).json()).toMatchObject([{ model: "offline/main", calls: 1, skipped: 1, failureRate: "100.0%" }]);
  expect(await (await web.read("/api/debug/traces")).json()).toMatchObject({ items: [
    { model: "offline/main", outcome: "skipped", skipped: "cooldown", isError: false },
    { model: "offline/main", outcome: "error", isError: true },
  ] });
});
