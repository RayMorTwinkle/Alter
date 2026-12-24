import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { createGatewayModels, gatewayConfig, openAlter, openNodeSqliteStorage,
  type HeartbeatEvent, type MemoryEntry, type PluginWebExtensions, type SurfaceEvent } from "@alter/core";
import { calendarWeb, createCalendarPlugin } from "@alter/plugin-calendar/test";
import { oauth, type createFeishuConnector, type FeishuPairing } from "@alter/plugin-feishu/test/fixture";

import { fakeGateway, say } from "../../../packages/core/test/fixtures/gateway.ts";
import { externalPlugins } from "../src/ext-plugins.ts";
import { openSecrets } from "../src/secrets.ts";
import { builtinCatalogEntries, nodeProvider, type WebPluginManager } from "../src/plugins.ts";
import { createPluginRegistry } from "../src/plugin-registry.ts";
import type { PluginManager } from "../src/plugin-manager.ts";
import type { ServiceOptions } from "../src/service.ts";
import type { WebSnapshot } from "../src/history.ts";
import { createWebServer } from "../src/server.ts";

export const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

export async function setup(route: Parameters<typeof fakeGateway>[0] = (_, res) => say(res, "ok"), withCalendar = false, feishu?: { pairing(): FeishuPairing; connector?: ReturnType<typeof createFeishuConnector> }, now = Date.now,
  makePlugins?: (app: Awaited<ReturnType<typeof openAlter>>, dir: string) => PluginManager | WebPluginManager, service?: ServiceOptions,
  alterOptions: { deferStart?: boolean; leasing?: boolean; approvalDefaultMs?: number; approvalTimeoutMs?: number } = {}) {
  const gateway = await fakeGateway(route);
  cleanup.push(gateway.close);
  const dir = await mkdtemp(join(tmpdir(), "alter-web-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  // Keep generated workspaces with the rest of the instance fixture.
  await mkdir(join(dir, "config"));
  await writeFile(join(dir, "config", "user.yaml"), `workspaceRoot: ${JSON.stringify(join(dir, "workspace"))}\n`);
  const dist = join(dir, "dist");
  const config = gatewayConfig({ ALTER_LLM_BASE_URL: gateway.baseUrl, ALTER_LLM_API_KEY: "offline-key",
    ALTER_MAIN_MODEL: "offline/main", ALTER_TASK_MODEL: "offline/task", ALTER_DATA_DIR: dir });
  const { models, mainModel, taskModel } = await createGatewayModels(config, { fetch: async () => new Response(null, { status: 503 }) });
  async function open() {
    const calendar = withCalendar ? createCalendarPlugin({ dataDir: dir, timeZone: "Asia/Shanghai" }) : undefined;
    const plugins = calendar ? [calendar] : [];
    const connector = feishu?.connector;
    const app = await openAlter(await openNodeSqliteStorage(join(dir, "main.sqlite")), models, mainModel, taskModel, {},
      { demos: !makePlugins, deferredLeases: makePlugins ? ["calendar"] : [], plugins: connector ? [...plugins, connector.plugin] : plugins, now, ...alterOptions });
    const closeOnce = (close: () => Promise<void> | void) => {
      let done: Promise<void> | undefined;
      const stop = () => done ??= Promise.resolve().then(close);
      cleanup.push(stop);
      return stop;
    };
    const closeApp = closeOnce(app.close);
    const builtins = makePlugins?.(app, dir);
    const manager = builtins && ("registry" in builtins ? builtins : { ...builtins, registry: createPluginRegistry([
      { id: "fixture", catalog: (app, nodes) => builtinCatalogEntries(app, builtins, nodes, []) }, nodeProvider,
    ]) });
    const contracts = manager ?? externalPlugins(app, dir, openSecrets(dir));
    const closeManager = closeOnce(contracts.close);
    if (!alterOptions.deferStart) await contracts.start();
    const webExtensions: PluginWebExtensions[] = [];
    if (calendar) webExtensions.push(calendarWeb(calendar));
    if (feishu) webExtensions.push({externalDelivery:true});
    if (connector) webExtensions.push(oauthRoutes(app,connector.account));
    const web = await createWebServer(app, { password: "offline secret", dist, dataDir: dir, ...(manager ? { plugins: manager } : { registry: createPluginRegistry([nodeProvider]) }), webExtensions, service });
    const closeWeb = closeOnce(web.close);
    web.server.listen(0, "127.0.0.1");
    await once(web.server, "listening");
    app.harness.resume();
    const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
    let cookie = "";
    function post(path: string, value?: unknown, type = "application/json") {
      return fetch(base + path, { method: "POST", headers: { "Content-Type": type, cookie }, body: JSON.stringify(value) });
    }
    async function login() {
      const response = await post("/api/login", { password: "offline secret" });
      expect(response.status).toBe(204);
      const header = response.headers.get("set-cookie")!;
      expect(header).toContain("HttpOnly");
      expect(header).toContain("SameSite=Strict");
      cookie = header.split(";")[0]!;
    }
    const read = (path: string) => fetch(base + path, { headers: { cookie } });
    return {
      app, post, read, login, base, dist, dir, server: web.server, sessionCookie: () => cookie,
      async close() { await closeWeb(); await closeManager?.(); await closeApp(); },
      async state(): Promise<WebSnapshot> { return (await read("/api/state")).json(); },
    };
  }
  return { ...await open(), reopen: open };
}

type Event<T> = SurfaceEvent | import("../../web/src/types.ts").ExtPluginsEvent
  | { event: "sources"; data: import("@alter/plugin-sources").SourceView[] } | { event: "plugins"; data: import("@alter/core").PluginView[] }
  | { event: "heartbeat"; data: HeartbeatEvent } | { event: "snapshot"; data: WebSnapshot }
  | { event: "calendar"; data: unknown } | { event: "memory"; data: T };

export async function stream<T = MemoryEntry[], Extra extends { event: string; data: unknown } = never>(read: (path: string) => Promise<Response>) {
  const response = await read("/api/events");
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const events: (Event<T> | Extra)[] = [];
  const ended = (async () => {
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let index: number;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (frame.startsWith(":")) continue;
        const [event, data] = frame.split("\n");
        events.push({ event: event!.slice(7) as Event<T>["event"], data: JSON.parse(data!.slice(6)) });
      }
    }
  })();
  cleanup.push(async () => { await reader.cancel(); await ended; });
  const seen = async (match: (e: Event<T> | Extra) => boolean) => { await expect.poll(() => events.some(match)).toBe(true); };
  await seen(e => e.event === "snapshot");
  expect(events[0]?.event).toBe("snapshot");
  return { events, seen, ended };
}

import { mountContract } from "../src/contract-routes.ts";
import { repository } from "../src/ext-plugins.ts";
export function oauthRoutes(app:Parameters<typeof mountContract>[0],account:ReturnType<typeof createFeishuConnector>["account"]) {
  const handlers = oauth(account,origin => origin + "/api/feishu/oauth/callback");
  const {manifest} = repository.plugins.find(p => p.manifest.id === "feishu")!;
  return mountContract(app,"feishu",manifest,call => handlers[call.name]!(call.args as never,undefined as never),()=>{});
}
