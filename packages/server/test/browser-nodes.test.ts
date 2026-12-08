/// <reference lib="es2024.promise" />
import "../../task-workspace/test/fixtures/mock-home.ts";
import { join } from "node:path";
import { context } from "@alter/core";
import { rootsAddCapability, sessionsReadCapability } from "@alter/node-protocol";
import { expect, it, vi } from "vitest";
import { say, toolCall } from "../../core/test/fixtures/gateway.ts";
import { pair } from "../../node/src/config.ts";
import { runNode } from "../../node/src/connection.ts";
import type { EgoRunner } from "../../plugin-browser/src/ego.ts";
import { fakeEgo, png } from "../../plugin-browser/test/fake.ts";
import { installedPlugins } from "../src/plugins.ts";
import { cleanup, setup } from "./web-fixture.ts";

const brainEgo = vi.hoisted(() => ({ run: vi.fn<EgoRunner>() }));
vi.mock("@alter/plugin-browser", async original => {
  const browser = await original<typeof import("@alter/plugin-browser")>();
  return { ...browser, browserInstance: (_runner: EgoRunner, routing: Parameters<typeof browser.browserInstance>[1]) =>
    browser.browserInstance(brainEgo.run, routing) };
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
  async function message(tool: string, args: object = {}, wait = true) {
    const response = await web.post("/api/messages", { text: "CALL " + JSON.stringify({ tool, args }) });
    expect(response.status).toBe(202);
    if (wait) await web.app.main.waitForIdle(context);
  }
  const locations = async () => {
    const capability = web.app.capabilities.manifests.find(cap => cap.id === "browser")!;
    return web.app.capabilities.locations(capability, await web.app.nodes.all());
  };
  async function connect(name: string, snapshot: string, install?: (fake: ReturnType<typeof fakeEgo>) => EgoRunner) {
    const { id, token } = (await web.app.nodes.create(name))!;
    const fake = fakeEgo();
    fake.page.snapshot.mockResolvedValue(snapshot);
    const dir = join(web.dir, "node-" + name), egoRunner = install?.(fake) ?? fake.runner;
    pair(dir, web.base, token, name, [web.dir]);
    const node = runNode(dir, [{ id: "codex", executable: "codex", available: true }], { egoRunner });
    cleanup.push(node.stop);
    await expect.poll(() => web.app.nodes.all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, online: true, capabilities: expect.arrayContaining([sessionsReadCapability, rootsAddCapability, "browser"]) }),
    ]));
    return { id, fake, stop: node.stop };
  }
  return { ...web, brain, inputs, offered, message, connect, locations };
}

it("routes through real node sockets, updates the catalog, and keeps approval on the Brain", async () => {
  const web = await fixture("node", true);
  await web.message("enable_tool", { capability: "browser" });
  expect(await web.locations()).toEqual({ server: false, nodes: [] });
  await web.message("browser_snapshot");
  const emptyTools = web.offered.at(-1);
  expect(emptyTools).toContain("browser_snapshot");
  expect(web.inputs.at(-1)).toContain("没有在线的电脑提供浏览器");
  const first = await web.connect("First", "First viewport");
  const second = await web.connect("Second", "Second viewport");
  expect(await web.locations()).toEqual({ server: false, nodes: [first.id, second.id] });
  await web.message("browser_open", { url: "https://example.test/", node: second.id });
  expect(second.fake.page.goto).toHaveBeenCalledWith("https://example.test/");
  expect(first.fake.page.goto).not.toHaveBeenCalled();
  await web.message("browser_snapshot");
  expect(web.offered.at(-1)).toEqual(emptyTools);
  expect(web.inputs.at(-1)).toContain("在 First、Second 上");
  expect(web.inputs.at(-1)).toContain("First viewport");
  await web.message("browser_screenshot", { node: "First" });
  expect(first.fake.page.screenshot).toHaveBeenCalledOnce();
  expect(web.inputs.at(-1)).toContain(png);
  const guide = "指南".repeat(50_000) + "完整结尾";
  first.fake.skill.mockResolvedValueOnce(guide);
  expect(await web.app.nodes.callBrowser(first.id, { command: "skill", script: "" }, 5000)).toBe(guide);
  await web.message("browser_guide", { node: "First" });
  expect(web.inputs.at(-1)).toContain("[end of guide]");

  const pending = async () => (await web.state()).pending[0];
  await web.message("browser_fill", { target: "@21", text: "测试" }, false);
  await expect.poll(pending).toMatchObject({ tool: "browser_fill" });
  expect(first.fake.page.fill).not.toHaveBeenCalled();
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "deny" });
  await web.app.main.waitForIdle(context);
  expect(first.fake.page.fill).not.toHaveBeenCalled();

  await web.message("browser_click", { target: "@21", node: second.id }, false);
  await expect.poll(pending).toMatchObject({ tool: "browser_click" });
  expect(second.fake.page.click).not.toHaveBeenCalled();
  await web.post("/api/permissions/" + (await pending())!.id, { decision: "once" });
  await web.app.main.waitForIdle(context);
  expect(second.fake.page.click).toHaveBeenCalledWith("@21");

  await web.message("browser_press", { key: "Enter" }, false);
  await expect.poll(pending).toMatchObject({ tool: "browser_press" });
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
  await web.message("enable_tool", { capability: "browser" });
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
  await web.message("enable_tool", { capability: "browser" });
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
