/// <reference lib="es2024.promise" />
import "../../task-workspace/test/fixtures/mock-home.ts";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverMcp } from "@alter/adapters";
import { AllowedCapabilities, context, type CapabilityTools, type CatalogItem, type PluginView } from "@alter/core";
import { protocolVersion, rootsAddCapability, sessionsReadCapability, validNodeSettings, type HubMessage, type SettingsChange } from "@alter/node-protocol";
import { expect, it, vi } from "vitest";
import { say, toolCall } from "../../core/test/fixtures/gateway.ts";
import type { BrowserRuntime } from "../../node/src/browser.ts";
import { loadConfig, pair, saveConfig } from "../../node/src/config.ts";
import { runNode } from "../../node/src/connection.ts";
import type { EgoRunner } from "../../plugin-browser/src/ego.ts";
import { fakeEgo, png } from "../../plugin-browser/test/fake.ts";
import { installedPlugins } from "../src/plugins.ts";
import { cleanup, setup } from "./web-fixture.ts";

function macBrowser(id: string, name: string) {
  const path = "/Applications/" + name + ".app";
  return { id, name, path, supported: true as const, executable: path + "/Contents/MacOS/" + name };
}

const brainEgo = vi.hoisted(() => ({ run: vi.fn<EgoRunner>() }));
vi.mock("@alter/plugin-browser", async original => {
  const browser = await original<typeof import("@alter/plugin-browser")>();
  return { ...browser, browserInstance: (_runner: EgoRunner, routing: Parameters<typeof browser.browserInstance>[1], changed: Parameters<typeof browser.browserInstance>[2]) =>
    browser.browserInstance(brainEgo.run, routing, changed) };
});

async function fixture(mode: string, localAvailable: boolean) {
  const brain = fakeEgo();
  brain.page.snapshot.mockResolvedValue("Brain viewport");
  brainEgo.run.mockReset().mockImplementation((script, options) =>
    !localAvailable && script.includes("ALTER_EGO_READY") ? Promise.reject(new Error("no ego on Brain")) : brain.runner(script, options));
  const inputs: string[] = [], offered: string[][] = [];
  const web = await setup(({ messages, tools }, res) => {
    inputs.push(JSON.stringify(messages));
    const last = messages.at(-1)!;
    if (last.role === "user") {
      const match = /\nCALL (.*)$/.exec(last.content);
      if (match) {
        offered.push(tools?.map(t => t.function.name) ?? []);
        const { tool, args } = JSON.parse(match[1]!);
        return toolCall(res, tool, args);
      }
    }
    say(res, "收到");
  }, false, undefined, Date.now, (app, dir) => installedPlugins(app, dir, { ALTER_BROWSER: mode }));
  await web.login();
  web.app.settings.set("off");
  await web.app.main.commit(async tx => { (await tx.doc(AllowedCapabilities, web.app.main.id)).capabilities.push("brain"); }, context);
  async function message(tool: string, args: object = {}, wait = true) {
    if (tool.startsWith("browser_") && tool !== "browser_setup") {
      const { node, ...input } = args as { node?: string };
      const command = "browser --receipt json " + tool.slice("browser_".length).replaceAll("_", "-") +
        (node ? " --node '" + node + "'" : "") + " --json '" + JSON.stringify(input) + "'";
      tool = "brain_bash";
      args = { command };
    }
    const response = await web.post("/api/messages", { text: "CALL " + JSON.stringify({ tool, args }) });
    expect(response.status).toBe(202);
    if (wait) await web.app.main.waitForIdle(context);
  }
  const locations = async () => {
    const capability = web.app.capabilities.manifests.find(cap => cap.id === "browser")!;
    return web.app.capabilities.locations(capability, await web.app.nodes.all());
  };
  async function connect(name: string, snapshot: string, install?: (fake: ReturnType<typeof fakeEgo>) => EgoRunner,
    browser?: (dir: string) => Promise<Partial<BrowserRuntime>>) {
    const { id, token } = (await web.app.nodes.create(name))!;
    const fake = fakeEgo();
    fake.page.snapshot.mockResolvedValue(snapshot);
    const dir = join(web.dir, "node-" + name), egoRunner = install?.(fake) ?? fake.runner;
    pair(dir, web.base, token, name, [web.dir]);
    const browserRuntime = await browser?.(dir);
    const node = runNode(dir, [{ id: "codex", executable: "codex", available: true }], { egoRunner, browserRuntime });
    cleanup.push(node.stop);
    await expect.poll(() => web.app.nodes.all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, online: true, capabilities: expect.arrayContaining([sessionsReadCapability, rootsAddCapability, "browser"]) }),
    ]));
    return { id, dir, fake, stop: node.stop };
  }
  return { ...web, brain, inputs, offered, message, connect, locations };
}

it("reads and writes desktop settings through the same API as Android", async () => {
  const web = await fixture("node", false);
  const chrome = macBrowser("chrome", "Google Chrome");
  const desktop = await web.connect("Desktop", "ego", undefined, async () => ({ detect: () => [chrome] }));
  const getNode = async () => (await (await web.read("/api/nodes")).json() as Awaited<ReturnType<typeof web.app.nodes.all>>)
    .find(node => node.id === desktop.id);
  const items = async () => (await getNode())?.settings?.groups.flatMap(group => group.items) ?? [];
  const get = async (id: string) => (await items()).find(item => item.id === id);
  const write = (change: SettingsChange) => web.post(`/api/nodes/${desktop.id}/settings`, change);
  await expect.poll(async () => validNodeSettings((await getNode())?.settings)).toBe(true);
  // The browser has its own section; agents are listed only when found on the node.
  expect(await get("browser.selection")).toBeUndefined();
  expect(await get("harness.codex.model")).toMatchObject({ control: { type: "text", value: "" } });
  expect(await get("harness.opencode.model")).toBeUndefined();
  expect(await get("harness.codex.path")).toBeUndefined();

  const config = loadConfig(desktop.dir);
  const extensionToken = "fixture-extension-token";
  saveConfig(desktop.dir, { ...config, browser: { backend: "ego", extensionToken }, models: { codex: "local-model" } });
  await expect.poll(() => get("harness.codex.model"), { timeout: 4000 }).toMatchObject({ control: { value: "local-model" } });
  expect((await write({ item: "harness.codex.model", value: "web-model" })).status).toBe(200);
  expect(loadConfig(desktop.dir).models?.codex).toBe("web-model");
  await expect.poll(() => get("harness.codex.model")).toMatchObject({ control: { value: "web-model" } });
  expect((await write({ item: "harness.codex.model", action: "clear" })).status).toBe(200);
  expect(loadConfig(desktop.dir).models?.codex).toBeUndefined();

  expect((await write({ item: "browser.selection", value: "profile:chrome" })).status).toBe(400);
  expect(JSON.stringify((await getNode())?.settings)).not.toContain(extensionToken);
  expect(JSON.stringify((await getNode())?.settings)).not.toContain(config.token);

  expect((await write({ item: "workspace.add", value: "." })).status).toBe(422);
  const newRoot = join(web.dir, "project");
  await mkdir(newRoot);
  const root = await realpath(newRoot);
  expect((await write({ item: "workspace.add", value: newRoot })).status).toBe(200);
  await expect.poll(getNode, { timeout: 4000 }).toMatchObject({ online: true, roots: [...config.roots, root] });
  const folder = (await items()).find(item => item.title === root)!;
  expect((await write({ item: folder.id, action: "remove" })).status).toBe(200);
  await expect.poll(getNode, { timeout: 4000 }).toMatchObject({ online: true, roots: config.roots });

  // A path row appears once a path is set on the node, and can then be changed or cleared from here.
  saveConfig(desktop.dir, { ...loadConfig(desktop.dir), paths: { codex: process.execPath } });
  await expect.poll(() => get("harness.codex.path"), { timeout: 4000 }).toMatchObject({ control: { value: process.execPath } });
  expect((await write({ item: "harness.codex.path", value: web.dir })).status).toBe(422);
  expect((await write({ item: "harness.codex.path", action: "clear" })).status).toBe(200);
  expect(loadConfig(desktop.dir).paths?.codex).toBeUndefined();
  await desktop.stop();
  await expect.poll(getNode).toMatchObject({ online: false, settingsAt: expect.any(Number), settings: { groups: expect.any(Array) } });
}, 20_000);

it("routes through real node sockets, updates the catalog, and keeps approval on the Brain", async () => {
  const web = await fixture("node", true);
  await web.message("enable_tool", { capability: "browser" });
  expect(web.inputs.at(-1)).toContain("Capability is not leasable");
  expect(await web.locations()).toEqual({ server: false, nodes: [] });
  await web.message("browser_snapshot");
  const emptyTools = web.offered.at(-1);
  expect(emptyTools).toContain("brain_bash");
  expect(emptyTools).not.toContain("browser_snapshot");
  expect(web.inputs.at(-1)).toContain("没有在线的电脑提供浏览器");
  const first = await web.connect("First", "First viewport");
  const second = await web.connect("Second", "Second viewport");
  expect(await web.locations()).toEqual({ server: false, nodes: [first.id, second.id] });
  await web.message("browser_open", { url: "https://example.test/", node: second.id });
  expect(second.fake.page.goto).toHaveBeenCalledWith("https://example.test/");
  expect(first.fake.page.goto).not.toHaveBeenCalled();
  await web.message("browser_snapshot");
  expect(web.offered.at(-1)).toEqual(emptyTools);
  expect(web.inputs.at(-1)).toContain("browser — 操作和读取浏览器");
  expect(web.inputs.at(-1)).toContain("First viewport");
  await web.message("browser_screenshot", { node: "First" });
  expect(first.fake.page.screenshot).toHaveBeenCalledOnce();
  expect(web.inputs.at(-1)).toContain("截图附件");
  const guide = "指南".repeat(50_000) + "完整结尾";
  first.fake.skill.mockResolvedValueOnce(guide);
  expect(await web.app.nodes.callBrowser(first.id, { command: "skill", script: "" }, 5000)).toBe(guide);
  await web.message("browser_guide", { node: "First" });
  expect(web.inputs.at(-1)).toContain("[end of guide]");

  const pending = async () => (await web.state()).pending[0];
  await web.message("browser_fill", { target: "@21", text: "测试" }, false);
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_fill", title: "browser fill", arguments: { target: "@21", text: "测试" } });
  expect(first.fake.page.fill).not.toHaveBeenCalled();
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "deny" });
  await web.app.main.waitForIdle(context);
  expect(first.fake.page.fill).not.toHaveBeenCalled();

  await web.message("browser_click", { target: "@21", node: second.id }, false);
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_click" });
  expect(second.fake.page.click).not.toHaveBeenCalled();
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(second.fake.page.click).toHaveBeenCalledWith("@21");

  await web.message("browser_press", { key: "Enter" }, false);
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_press" });
  await first.stop();
  await expect.poll(web.locations).toEqual({ server: false, nodes: [second.id] });
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(web.inputs.at(-1)).toContain("First 不在线，无法使用浏览器");
  expect(second.fake.page.keyboard.press).not.toHaveBeenCalled();
  expect(brainEgo.run).not.toHaveBeenCalled();
}, 20_000);

it.each(["auto", "local", "off"] as const)("honors ALTER_BROWSER=%s", async mode => {
  const web = await fixture(mode, true);
  if (mode === "off") {
    await web.connect("Mac", "node viewport");
    expect(web.app.capabilities.toolActions.has("browser_snapshot")).toBe(false);
    const response = await fetch(web.base + "/api/plugins/browser", { method: "PATCH",
      headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    expect(response.status).toBe(403);
    expect(brainEgo.run).not.toHaveBeenCalled();
    return;
  }
  await web.message("browser_snapshot");
  expect(web.inputs.at(-1)).toContain("Brain viewport");
  const mac = await web.connect("Mac", "node viewport");
  await web.message("browser_snapshot");
  expect(web.inputs.at(-1)).toContain(mode === "auto" ? "node viewport" : "Brain viewport");
  expect(await web.locations()).toEqual({ server: true, nodes: mode === "auto" ? [mac.id] : [] });
  if (mode === "local") expect(mac.fake.page.snapshot).not.toHaveBeenCalled();
  else {
    await mac.stop();
    await web.message("browser_snapshot");
    expect(web.inputs.at(-1)).toContain("Brain viewport");
  }
});

it("reports a disconnect during a browser operation and cancels a timed-out RPC", async () => {
  const web = await fixture("auto", false);
  await web.message("browser_snapshot");
  expect(web.inputs.at(-1)).toContain("没有在线的电脑提供浏览器");
  const cancelled = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  let holdSnapshot = false;
  const mac = await web.connect("Mac", "node viewport", fake => async (script, options) => {
    if (!script.includes("WAIT_FOR_BROWSER") && !(holdSnapshot && script.includes("await page.snapshot()"))) return fake.runner(script, options);
    if (holdSnapshot) started.resolve();
    const signal = options!.signal!;
    return new Promise<string>((_, reject) => signal.addEventListener("abort", () => {
      cancelled.resolve();
      reject(signal.reason);
    }, { once: true }));
  });
  await expect(web.app.nodes.callBrowser(mac.id, { command: "nodejs", script: "WAIT_FOR_BROWSER" }, 350))
    .rejects.toThrow("超时");
  await cancelled.promise;
  await web.message("browser_snapshot");
  holdSnapshot = true;
  await web.message("browser_snapshot", {}, false);
  await started.promise;
  await mac.stop();
  await web.app.main.waitForIdle(context);
  expect(web.inputs.at(-1)).toContain("电脑连接已断开");
  expect(await web.locations()).toEqual({ server: false, nodes: [] });
});

it("installs and switches on the node, registers MCP tools and routes collisions with the selected effect", async () => {
  const web = await fixture("node", false);
  let installed = false;
  const fakeInstall = vi.fn(async () => { installed = true; });
  const fakeToken = "fixture-extension-secret";
  const first = await web.connect("MCP", "MCP node ego viewport", undefined, async dir => {
    await mkdir(join(dir, "tools", "playwright-mcp"), { recursive: true });
    return {
      detect: () => [macBrowser("chrome", "Google Chrome")],
      entry: () => installed ? fileURLToPath(new URL("./fixtures/browser-mcp.mjs", import.meta.url)) : undefined,
      install: fakeInstall,
    };
  });
  const route = "/api/nodes/" + first.id + "/browser";
  const put = (body: object) => fetch(web.base + route, { method: "PUT",
    headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const detect = await web.read(route);
  expect(detect.status).toBe(200);
  expect(await detect.json()).toMatchObject({ backend: "ego", recommended: "existing", extensionTokenSet: false, egoAvailable: true,
    playwrightInstalled: false, browsers: [{ id: "chrome", supported: true }], extensionUrl: expect.stringContaining("chromewebstore.google.com") });
  expect((await put({ backend: "existing", browser: "/Applications/Brave Browser.app" })).status).toBe(400);
  await web.message("browser_setup", { action: "detect", node: first.id });
  expect(web.offered.at(-1)).toContain("browser_setup");
  expect(web.inputs.at(-1)).toContain("playwrightInstalled");
  await web.message("browser_setup", { action: "install", node: first.id }, false);
  const pending = async () => (await web.state()).pending[0];
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_setup" });
  expect(fakeInstall).not.toHaveBeenCalled();
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(fakeInstall).toHaveBeenCalledOnce();

  expect((await put({ backend: "existing", browser: "chrome", extensionToken: 42 })).status).toBe(400);
  const switched = await put({ backend: "existing", browser: "chrome", extensionToken: fakeToken });
  expect(switched.status).toBe(200);
  const report = await switched.text();
  expect(report).not.toContain(fakeToken);
  expect(JSON.parse(report)).toMatchObject({ backend: "existing", browser: "chrome", extensionTokenSet: true, playwrightInstalled: true,
    checks: [{ id: "playwright", ok: true }, { id: "browser", ok: true }, { id: "extension", ok: false }] });
  expect(web.app.capabilities.toolActions.has("browser_guide")).toBe(false);
  const second = await web.connect("Ego", "Ego viewport", undefined, async () => ({ detect: () => [] }));
  expect(await (await web.read("/api/nodes/" + second.id + "/browser")).json()).toMatchObject({ backend: "ego", recommended: "ego", extensionTokenSet: false });
  expect(web.app.capabilities.toolActions.has("browser_guide")).toBe(true);

  const catalog = await (await web.read("/api/catalog")).json() as CatalogItem[];
  expect(catalog.find(item => item.id === "browser-" + first.id)?.registers).toMatchObject({ mainTools: 0, taskTools: 3 });
  expect(catalog.find(item => item.id === "browser-" + second.id)?.registers).toMatchObject({ mainTools: 0, taskTools: 11 });
  expect(catalog.find(item => item.id === "browser")?.registers).toMatchObject({ mainTools: 1, taskTools: 0 });
  const list = await (await web.read("/api/capabilities/tools")).json() as CapabilityTools[];
  expect(list.find(item => item.id === "browser-" + first.id)?.tools).toMatchObject([
    { name: "browser_click", effect: "read", parameters: {
      required: ["ref"], additionalProperties: false, properties: { ref: { type: "string" }, node: { type: "string" } },
    } },
    { name: "browser_tabs", effect: "write" }, { name: "browser_snapshot", effect: "read" },
  ]);
  const setupTools = list.find(item => item.id === "browser")?.tools;
  expect(setupTools).toMatchObject([{ name: "browser_setup", usedBy: ["main"] }]);
  expect(setupTools?.[0]?.parameters.properties).not.toHaveProperty("extensionToken");

  await web.message("browser_click", { node: "MCP", ref: "mcp-ref" });
  expect(web.inputs.at(-1)).toContain("attached:mcp-ref");
  expect(web.inputs.at(-1)).not.toContain(fakeToken);
  expect(first.fake.page.click).not.toHaveBeenCalled();
  expect(second.fake.page.click).not.toHaveBeenCalled();
  const plugins = await (await web.read("/api/plugins")).json() as PluginView[];
  expect(plugins.find(plugin => plugin.id === "browser")?.status.checks).toContainEqual(
    expect.objectContaining({ id: first.id, label: "MCP · Playwright (Google Chrome)", ok: true }),
  );

  await web.message("browser_click", { node: second.id, target: "@21" }, false);
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_click" });
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(second.fake.page.click).toHaveBeenCalledWith("@21");

  web.app.settings.set("on");
  await web.message("browser_tabs", { node: second.id, action: "list" });
  expect(web.inputs.at(-1)).toContain("没有提供 browser_tabs");
  await web.message("browser_tabs", { action: "list" });
  expect(web.inputs.at(-1)).toContain("attached:tabs");
  await web.message("browser_snapshot", { node: first.id });
  expect(web.inputs.at(-1)).toContain("attached:snapshot");
  expect(await pending()).toBeUndefined();

  web.app.settings.set("off");
  await web.message("browser_tabs", { node: first.id, action: "new" }, false);
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_tabs" });
  const review = (await pending())!.id;
  const oldSnapshots = first.fake.page.snapshot.mock.calls.length;
  const ego = await put({ backend: "ego" });
  expect(ego.status).toBe(200);
  const egoResult = await ego.text();
  expect(egoResult).not.toContain(fakeToken);
  expect(JSON.parse(egoResult)).toMatchObject({ backend: "ego", extensionTokenSet: true });
  await web.post("/api/permissions/" + review, { decision: "once" });
  await web.app.main.waitForIdle(context);
  const latest = JSON.parse(web.inputs.at(-1)!).at(-1);
  expect(latest).toMatchObject({ role: "tool", content: expect.stringMatching(/Tool browser_tabs is not available|浏览器后端已变更/) });
  expect(first.fake.page.snapshot).toHaveBeenCalledTimes(oldSnapshots);
  expect(web.app.capabilities.toolActions.has("browser_tabs")).toBe(false);
  expect(web.app.capabilities.toolActions.has("browser_guide")).toBe(true);
  expect(loadConfig(first.dir).browser?.extensionToken).toBe(fakeToken);
  const cleared = await put({ backend: "ego", extensionToken: null });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({ backend: "ego", extensionTokenSet: false });
  expect(loadConfig(first.dir).browser).not.toHaveProperty("extensionToken");
  expect(web.inputs.join("")).not.toContain(fakeToken);
}, 20_000);

it("returns usable node file receipts and recovery hints through the main session", async () => {
  const web = await fixture("node", false);
  const mac = await web.connect("Mac", "ego", undefined, async dir => {
    saveConfig(dir, { ...loadConfig(dir), browser: { backend: "profile", browser: "msedge" } });
    return {
      detect: () => [macBrowser("msedge", "Microsoft Edge")], entry: () => "/fixture/mcp.js",
      connect: async (_config, _expand, _signal, _disconnected, options) => ({ tools: [
        { name: "browser_take_screenshot", description: "Screenshot", defaultEffect: "write",
          inputSchema: { type: "object", properties: { filename: { type: "string" } }, required: ["filename"] },
          async call({ filename }) {
            await writeFile(join(options!.cwd!, filename as string), png, "base64");
            return { isError: false, output: [{ type: "text", text: `- [Screenshot](./${filename})\n${"text ".repeat(3000)}` }] };
          } },
        { name: "browser_snapshot", description: "Snapshot", defaultEffect: "read", inputSchema: { type: "object" },
          async call() { return { isError: true, output: [{ type: "text", text: "Ref f3e22 not found in the current page snapshot." }] }; } },
        { name: "browser_emulate_media", description: "Omitted parameters are left unchanged; null clears an override.", defaultEffect: "write",
          inputSchema: { type: "object", properties: { media: { anyOf: [{ type: "string", enum: ["screen", "print"] }, { type: "null" }] } } },
          async call(args) { return { isError: false, output: [{ type: "text", text: "media parameters: " + JSON.stringify(args) }] }; } },
        { name: "browser_drop", description: "Drop files", defaultEffect: "write", inputSchema: { type: "object" },
          async call() { return { isError: true, output: [{ type: "text", text: "Drop target did not accept the drop" }] }; } },
        { name: "browser_tabs", description: "Manage tabs", defaultEffect: "write", inputSchema: { type: "object", properties: {
          action: { type: "string" }, index: { type: "number" },
        } }, async call() {
          return { isError: false, output: [{ type: "text", text: "### Result\n- 0: [First](https://first.test/)\n" +
            "- 1: (current) [Second](https://second.test/) [isolatedContext: work]" }] };
        } },
        { name: "browser_run_code_unsafe", description: "Run a Playwright code snippet.", defaultEffect: "write", inputSchema: { type: "object" },
          async call() { return { isError: false, output: [] }; } },
      ] }),
    };
  });
  const path = join(mac.dir, "workspace", "browser-output", "shot.png");
  await web.message("browser_take_screenshot", { node: mac.id, filename: "shot.png" });
  function lastReceipt() {
    const content = JSON.parse(web.inputs.at(-1)!).at(-1).content;
    return JSON.parse(JSON.parse(content).stdout);
  }
  const receipt = lastReceipt().output;
  expect(receipt).toContain(`[Screenshot](${path})`);
  expect(receipt).toContain("text ".repeat(3000));
  expect(lastReceipt().files).toEqual([{ path, node: mac.id }]);
  await web.message("browser_snapshot", { node: mac.id });
  expect(web.inputs.at(-1)).toContain("ref 已过期，请先用 browser_snapshot 获取最新 ref 再操作。");

  await web.message("view_image", { path, node: "Mac" });
  expect(web.inputs.at(-1)).toContain(png);
  await web.message("send_file", { path, node: mac.id });
  const item = (await web.state()).timeline.find(entry => entry.kind === "message" && entry.attachments?.length);
  expect(item).toMatchObject({ attachments: [{ name: "shot.png" }] });
  const { url } = item!.attachments![0] as { url: string };
  expect(Buffer.from(await (await web.read(url)).arrayBuffer())).toEqual(Buffer.from(png, "base64"));

  expect(web.app.nodes.browserState(mac.id)?.tools.find(tool => tool.name === "browser_emulate_media")?.description)
    .toBe("Omitted parameters are left unchanged.");
  const pending = async () => (await web.state()).pending[0];
  async function callWrite(tool: string, args: object = {}) {
    await web.message(tool, { node: mac.id, ...args }, false);
    await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool });
    await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
    await web.app.main.waitForIdle(context);
    return lastReceipt().output;
  }
  expect(await callWrite("browser_emulate_media", { media: null })).toContain('media parameters: {"media":null}');
  const drop = await callWrite("browser_drop");
  expect(drop).toContain("Drop target did not accept the drop");
  expect(drop).toMatch(/browser_file_upload.*browser_run_code_unsafe.*setInputFiles.*派发拖放事件/);
  expect(await callWrite("browser_tabs", { action: "select", index: 1 })).toMatch(
    /^当前标签页：1 \[Second\]\(https:\/\/second\.test\/\) \[isolatedContext: work\]/);
  expect(web.app.nodes.browserState(mac.id)?.tools.find(tool => tool.name === "browser_run_code_unsafe")?.description)
    .toMatch(/加载节点上已有的脚本文件。.*非空 filename.*忽略 code。执行结果直接回传。/);
});

it("recommends installed supported browsers and shares automatic installation across HTTP and browser_setup", async () => {
  const web = await fixture("node", false);
  function runtime(failFirst = false) {
    let installed = false;
    const install = vi.fn(async () => { installed = true; });
    if (failFirst) install.mockRejectedValueOnce(new Error("无法启动 npm，请检查节点的 Node.js 和 npm。"));
    return { install, async options(dir: string): Promise<Partial<BrowserRuntime>> {
      await mkdir(join(dir, "tools", "playwright-mcp"), { recursive: true });
      return {
        detect: () => [
          { id: "firefox", name: "Firefox", path: "/Applications/Firefox.app", supported: false, reason: "Firefox 使用 Gecko。" },
          macBrowser("msedge", "Microsoft Edge"), macBrowser("chrome", "Google Chrome"),
        ],
        entry: () => installed ? fileURLToPath(new URL("./fixtures/browser-mcp.mjs", import.meta.url)) : undefined,
        install,
      };
    } };
  }
  const http = runtime(true);
  const mac = await web.connect("Mac", "ego", undefined, http.options);
  const route = "/api/nodes/" + mac.id + "/browser";
  const put = (body: object) => fetch(web.base + route, { method: "PUT",
    headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  expect(await (await web.read(route)).json()).toMatchObject({
    backend: "ego", recommended: "existing", playwrightInstalled: false, browsers: [
      { id: "msedge" }, { id: "chrome" }, { id: "firefox", supported: false, reason: expect.stringContaining("Gecko") },
    ],
  });
  expect((await fetch(web.base + route + "/install", { method: "POST" })).status).toBe(401);
  expect((await fetch(web.base + route + "/install", { method: "POST", headers: {
    cookie: web.sessionCookie(), origin: "https://example.test",
  } })).status).toBe(403);
  expect((await web.post("/api/nodes/missing/browser/install")).status).toBe(404);
  const failed = await put({ backend: "existing", browser: "msedge", extensionToken: "fixture-not-written" });
  expect(failed.status).toBe(502);
  const error = await failed.text();
  expect(error).toContain("无法启动 npm");
  expect(error).not.toContain("fixture-not-written");
  expect(loadConfig(mac.dir).browser).toBeUndefined();

  const auto = await put({ backend: "existing", browser: "msedge" });
  expect(auto.status).toBe(200);
  expect(await auto.json()).toMatchObject({ backend: "existing", browser: "msedge", playwrightInstalled: true });
  expect(http.install).toHaveBeenCalledTimes(2);
  expect((await put({ backend: "existing", browser: "msedge" })).status).toBe(200);
  expect(http.install).toHaveBeenCalledTimes(2);

  const standalone = runtime();
  const spare = await web.connect("Spare", "ego", undefined, standalone.options);
  const installed = await fetch(web.base + "/api/nodes/" + spare.id + "/browser/install", {
    method: "POST", headers: { cookie: web.sessionCookie() },
  });
  expect(installed.status).toBe(200);
  expect(await installed.json()).toMatchObject({ backend: "ego", recommended: "existing", playwrightInstalled: true });
  expect(standalone.install).toHaveBeenCalledOnce();
  expect(loadConfig(spare.dir).browser).toBeUndefined();

  const agent = runtime();
  const third = await web.connect("Agent", "ego", undefined, agent.options);
  await web.message("browser_setup", { action: "use_existing", node: third.id, browser: "chrome" }, false);
  const pending = async () => (await web.state()).pending[0];
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_setup" });
  expect(agent.install).not.toHaveBeenCalled();
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(agent.install).toHaveBeenCalledOnce();
  expect(loadConfig(third.dir).browser).toEqual({ backend: "existing", browser: "chrome" });
}, 20_000);

it("opens the selected browser's extension page and preserves roots management after switching to custom Chromium", async () => {
  const web = await fixture("node", false);
  const brave = macBrowser("brave", "Brave Browser");
  const egoLite = macBrowser("ego-lite", "ego lite");
  const open = vi.fn<BrowserRuntime["open"]>().mockResolvedValue(undefined);
  const connect = vi.fn(discoverMcp);
  let installed = false;
  const install = vi.fn(async () => { installed = true; });
  const mac = await web.connect("Custom", "ego", undefined, async dir => {
    await mkdir(join(dir, "tools", "playwright-mcp"), { recursive: true });
    return { detect: () => [brave, egoLite], open, connect, install,
      entry: () => installed ? fileURLToPath(new URL("./fixtures/browser-mcp.mjs", import.meta.url)) : undefined };
  });

  const route = "/api/nodes/" + mac.id + "/browser";
  const auth = { cookie: web.sessionCookie() };
  const launch = await web.post(route + "/open-extension", { browser: "brave" });
  expect(launch.status).toBe(200);
  const detection = await launch.json();
  expect(detection).toMatchObject({ backend: "ego", recommended: "existing", playwrightInstalled: false,
    message: expect.stringContaining("已在 Brave Browser 中打开扩展页") });
  expect(open).toHaveBeenCalledExactlyOnceWith(brave, detection.extensionUrl, expect.any(AbortSignal));
  expect(install).not.toHaveBeenCalled();
  expect(loadConfig(mac.dir).browser).toBeUndefined();
  expect((await web.post(route + "/open-extension", { browser: brave.executable })).status).toBe(400);
  expect((await fetch(web.base + route + "/open-extension", {
    method: "POST", headers: { ...auth, origin: "https://example.test" },
  })).status).toBe(403);
  expect(open).toHaveBeenCalledOnce();

  const switched = await fetch(web.base + route, { method: "PUT", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ backend: "existing", browser: "brave" }) });
  expect(switched.status).toBe(200);
  expect(await switched.json()).toMatchObject({ backend: "existing", browser: "brave", playwrightInstalled: true });
  expect(connect.mock.calls[0]?.[0]).toMatchObject({
    args: expect.arrayContaining(["--extension", "--browser", "chromium", "--executable-path", brave.executable]),
  });
  expect(connect.mock.calls[0]?.[0]).not.toMatchObject({ args: expect.arrayContaining(["--user-data-dir"]) });
  expect(web.app.capabilities.toolActions.has("browser_tabs")).toBe(true);

  const project = await mkdtemp(join(tmpdir(), "alter-browser-root-"));
  cleanup.push(() => rm(project, { recursive: true, force: true }));
  const root = await realpath(project);
  await web.app.nodes.addRoot(mac.id, root);
  expect((await web.app.nodes.all()).find(node => node.id === mac.id)).toMatchObject({
    capabilities: expect.arrayContaining([rootsAddCapability, "browser"]), roots: expect.arrayContaining([root]),
  });

  expect((await fetch(web.base + route + "/open-extension", { method: "POST", headers: auth })).status).toBe(200);
  expect(open).toHaveBeenLastCalledWith(brave, detection.extensionUrl, expect.any(AbortSignal));
  await web.message("browser_setup", { node: mac.id, action: "open_extension", browser: "ego-lite" }, false);
  const pending = async () => (await web.state()).pending[0];
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_setup" });
  expect(open).toHaveBeenCalledTimes(2);
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(open).toHaveBeenLastCalledWith(egoLite, detection.extensionUrl, expect.any(AbortSignal));
  expect(open).toHaveBeenCalledTimes(3);
  expect(web.inputs.at(-1)).toContain("已在 ego lite 中打开扩展页");
  expect(loadConfig(mac.dir)).toMatchObject({ browser: { backend: "existing", browser: "brave" }, roots: expect.arrayContaining([root]) });
}, 20_000);

it("configures a profile through PUT and browser_setup, and routes its MCP tools", async () => {
  const web = await fixture("node", false);
  const edge = macBrowser("msedge", "Microsoft Edge"), chrome = macBrowser("chrome", "Google Chrome");
  let installed = false;
  const mac = await web.connect("MacBook-Air", "ego", undefined, async dir => {
    await mkdir(join(dir, "tools", "playwright-mcp"), { recursive: true });
    return { detect: () => [edge, chrome], install: async () => { installed = true; },
      entry: () => installed ? fileURLToPath(new URL("./fixtures/browser-mcp.mjs", import.meta.url)) : undefined };
  });
  const route = "/api/nodes/" + mac.id + "/browser";
  const put = (body: object) => fetch(web.base + route, { method: "PUT",
    headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  expect((await put({ backend: "profile" })).status).toBe(400);
  const response = await put({ backend: "profile", browser: edge.id });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ backend: "profile", browser: edge.id, recommended: "existing", playwrightInstalled: true,
    checks: [{ id: "playwright", ok: true }, { id: "browser", ok: true }] });
  expect(web.app.nodes.browserState(mac.id)).toMatchObject({ backend: "profile", available: true, tools: [{ name: "browser_navigate" }] });
  const plugins = await (await web.read("/api/plugins")).json() as PluginView[];
  expect(plugins.find(plugin => plugin.id === "browser")?.status).toMatchObject({ state: "ok", checks: [
    { id: mac.id, label: "MacBook-Air · Microsoft Edge 独立配置", ok: true },
  ] });
  const tools = await (await web.read("/api/capabilities/tools")).json() as CapabilityTools[];
  expect(tools.find(item => item.id === "browser-" + mac.id)?.tools).toMatchObject([{ name: "browser_navigate", effect: "write" }]);

  const pending = async () => (await web.state()).pending[0];
  async function approve(tool: string) {
    await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool });
    await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
    await web.app.main.waitForIdle(context);
  }
  await web.message("browser_setup", { action: "use_profile", node: mac.id, browser: chrome.id }, false);
  await approve("browser_setup");
  expect(loadConfig(mac.dir).browser).toEqual({ backend: "profile", browser: chrome.id });
  await web.message("browser_navigate", { node: mac.id, url: "https://example.test/" }, false);
  await approve("browser_navigate");
  expect(web.inputs.at(-1)).toContain("profile-navigation:https://example.test/");
}, 20_000);

it("rejects profile switches for older nodes without sending an unsupported request", async () => {
  const web = await fixture("node", false);
  const { id } = (await web.app.nodes.create("Legacy"))!;
  const messages: HubMessage[] = [];
  const peer = { open: () => true, send(message: HubMessage) { messages.push(message); }, close() {} };
  await web.app.nodes.hello(id, peer, { type: "hello", protocol: protocolVersion, nodeId: "legacy-device", name: "Legacy",
    platform: "darwin", nodeVersion: "v24.21.0", roots: [], harnesses: [], tasks: [],
    browser: { backend: "ego", revision: "legacy-ego", available: true, tools: [], checks: [], override: false } });
  const response = await fetch(web.base + "/api/nodes/" + id + "/browser", { method: "PUT",
    headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" },
    body: JSON.stringify({ backend: "profile", browser: "msedge" }) });
  expect(response.status).toBe(409);
  expect(await response.text()).toContain("节点需要更新才能使用独立配置");
  expect(messages).toMatchObject([{ type: "welcome", browserRpc: true }]);
  expect(web.app.nodes.browserState(id)?.backend).toBe("ego");
});

it("turns browsing off through PUT and browser_setup, retains detect, and reconciles YAML after a reconnect", async () => {
  const web = await fixture("node", false);
  const runtime = { detect: () => [macBrowser("chrome", "Google Chrome"), macBrowser("msedge", "Microsoft Edge")],
    entry: () => fileURLToPath(new URL("./fixtures/browser-mcp.mjs", import.meta.url)) };
  const mac = await web.connect("Office", "viewport", undefined, async dir => {
    await mkdir(join(dir, "tools", "playwright-mcp"), { recursive: true });
    return runtime;
  });
  const path = "/api/nodes/" + mac.id + "/browser";
  const put = (backend: string, browser?: string) => fetch(web.base + path, { method: "PUT",
    headers: { cookie: web.sessionCookie(), "Content-Type": "application/json" }, body: JSON.stringify({ backend, browser }) });
  const state = () => web.app.nodes.browserState(mac.id);
  const detect = async () => (await web.read(path)).json();
  const user = join(web.dir, "config/user.yaml");
  const original = await readFile(user, "utf8");

  expect(await (await put("off")).json()).toMatchObject({ backend: "off", checks: [], browsers: [{ id: "chrome" }, { id: "msedge" }] });
  const plugins = await (await web.read("/api/plugins")).json() as PluginView[];
  expect(plugins.find(plugin => plugin.id === "browser")?.status).toEqual({
    state: "needs-config", detail: "还没有电脑启用浏览器，在下方选择方式",
    checks: [{ id: mac.id, label: "Office · 已关闭", ok: false }],
  });
  expect(loadConfig(mac.dir)?.browser).toEqual({ backend: "off" });
  expect(await web.locations()).toEqual({ server: false, nodes: [] });
  expect(web.app.capabilities.toolActions.has("browser_snapshot")).toBe(false);
  expect(await detect()).toMatchObject({ backend: "off", recommended: "existing", browsers: [{ id: "chrome", supported: true }, { id: "msedge", supported: true }] });
  await put("ego");
  await web.message("browser_setup", { node: mac.id, action: "use_off" }, false);
  const pending = async () => (await web.state()).pending[0];
  await expect.poll(pending, { timeout: 10_000 }).toMatchObject({ tool: "browser_setup" });
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(state()).toMatchObject({ backend: "off", available: false, tools: [] });
  await put("ego");

  await mac.stop();
  await expect.poll(state).toBeUndefined();
  await writeFile(user, original + "\nnodes:\n  Office: { browser: { backend: ego } }\n  " + mac.id + ": { browser: { backend: off } }\n");
  await web.app.syncSettings();
  const restarted = runNode(mac.dir, [{ id: "codex", executable: "codex", available: true }], { egoRunner: mac.fake.runner, browserRuntime: runtime });
  cleanup.push(restarted.stop);
  await expect.poll(state, { timeout: 5000 }).toMatchObject({ backend: "off", override: true, available: false, tools: [] });
  expect(loadConfig(mac.dir)?.browser).toEqual({ backend: "ego" });
  const version = web.app.settings.history()[0]!;
  expect(version.source).toBe("manual");
  await writeFile(user, original + "\nnodes:\n  Office: { browser: { backend: off, extensionToken: rejected } }\n");
  expect(await (await web.read("/api/settings")).json()).toMatchObject({ configError: expect.stringContaining("nodes browser") });
  expect(state()).toMatchObject({ backend: "off", override: true });

  await writeFile(user, original + "\nnodes:\n  Office: { browser: { backend: existing, browser: chrome } }\n");
  await expect.poll(state, { timeout: 5000 }).toMatchObject({ backend: "existing", browser: "chrome", override: true, available: true });
  await expect(web.app.nodes.manageBrowser(mac.id, { action: "use_off" }, undefined, "tool")).rejects.toMatchObject({ status: 409 });
  await writeFile(user, original + "\nnodes:\n  Office: { browser: { backend: profile, browser: chrome } }\n");
  await expect.poll(state, { timeout: 5000 }).toMatchObject({ backend: "profile", browser: "chrome", override: true, available: true });
  expect(await (await put("profile", "msedge")).json()).toMatchObject({ backend: "profile", browser: "msedge" });
  expect(web.app.settings.nodeOverrides.Office?.browser).toEqual({ backend: "profile", browser: "msedge" });
  expect(loadConfig(mac.dir).browser).toEqual({ backend: "ego" });
  expect(web.app.settings.history()[0]?.source).toBe("api");
  await writeFile(user, original + "\nnodes:\n  Office:\n    browser:\n      # backend: off\n");
  await expect.poll(state, { timeout: 5000 }).toMatchObject({ backend: "ego", override: false, available: true });
  expect(loadConfig(mac.dir)?.browser).toEqual({ backend: "ego" });
  const restored = await web.post("/api/settings/history/" + version.id + "/restore", {});
  expect(restored.status).toBe(200);
  await expect.poll(state, { timeout: 5000 }).toMatchObject({ backend: "ego", override: false, available: true });
}, 15_000);
