import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { DiscoveredTool } from "@alter/adapters";
import type { BrowserState } from "@alter/node-protocol";
import { NodeBrowserRuntime, type BrowserRuntime } from "../src/browser.ts";
import { detectBrowsers, type BrowserExecutable } from "../src/browser-detect.ts";
import { browserPageCommand } from "../src/browser-open.ts";
import { installPlaywright, playwrightEntry, playwrightVersion } from "../src/browser-install.ts";
import { loadConfig, saveConfig } from "../src/config.ts";

it("detects macOS browsers in both app folders and reports why Firefox and Safari are unsupported", () => {
  const apps = [
    ["/Applications/Google Chrome.app", "Google Chrome"],
    ["/Applications/Microsoft Edge Dev.app", "Microsoft Edge Dev"],
    ["/Users/test/Applications/Brave Browser.app", "Brave Browser"],
    ["/Users/test/Applications/Arc.app", "Arc"],
    ["/Applications/Vivaldi.app", "Vivaldi"],
    ["/Applications/Opera.app", "Opera"],
    ["/Applications/Chromium.app", "Chromium"],
    ["/Users/test/Applications/Dia.app", "Dia"],
    ["/Applications/ego lite.app", "ego lite"],
  ] as const;
  const files = apps.flatMap(([app, executable]) => [app, app + "/Contents/MacOS/" + executable]);
  const found = detectBrowsers("darwin", "/Users/test", {}, file =>
    files.includes(file) || ["/System/Applications/Safari.app", "/Applications/Firefox.app", "/Applications/Brave Browser.app"].includes(file));
  expect(found.map(browser => browser.id)).toEqual([
    "chrome", "msedge-dev", "brave", "arc", "vivaldi", "opera", "chromium", "dia", "ego-lite", "firefox", "safari",
  ]);
  expect(found.slice(0, 9)).toMatchObject(apps.map(([app, executable]) => ({
    path: app, supported: true, executable: app + "/Contents/MacOS/" + executable,
  })));
  expect(found.slice(9)).toMatchObject([
    { id: "firefox", supported: false, reason: expect.stringContaining("Gecko") },
    { id: "safari", supported: false, reason: expect.stringContaining("WebKit") },
  ]);
});

it("detects Windows per-user, Program Files and packaged browser executables", () => {
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "D:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" };
  const chrome = env.LOCALAPPDATA + "\\Google\\Chrome\\Application\\chrome.exe";
  const edge = env["ProgramFiles(x86)"] + "\\Microsoft\\Edge\\Application\\msedge.exe";
  const arc = env.LOCALAPPDATA + "\\Microsoft\\WindowsApps\\Arc.exe";
  const opera = env.LOCALAPPDATA + "\\Programs\\Opera\\launcher.exe";
  const dia = env.ProgramFiles + "\\WindowsApps\\TheBrowserCompany.Dia_1.9.0.292_x64__ttt1ap7aakyb4\\Dia.exe";
  const paths = [chrome, edge, arc, opera, dia];
  expect(detectBrowsers("win32", "C:\\Users\\test", env, file => paths.includes(file),
    dir => dir === env.ProgramFiles + "\\WindowsApps" ? ["TheBrowserCompany.Dia_1.9.0.292_x64__ttt1ap7aakyb4"] : [])).toMatchObject(
    ["chrome", "msedge", "arc", "opera", "dia"].map((id, i) => ({ id, path: paths[i], executable: paths[i], supported: true })),
  );
});

it("targets the app bundle on macOS and the executable on Windows without using the default browser", () => {
  const url = "https://chromewebstore.google.com/detail/example";
  const app = "/Applications/ego lite.app";
  const browser: BrowserExecutable = {
    id: "ego-lite", name: "ego lite", path: app, supported: true, executable: app + "/Contents/MacOS/ego lite",
  };
  expect(browserPageCommand(browser, url, "darwin")).toEqual({
    command: "/usr/bin/open", args: ["-a", app, url], detached: false,
  });
  const executable = "C:\\Program Files\\Vivaldi\\Application\\vivaldi.exe";
  expect(browserPageCommand({ ...browser, id: "vivaldi", path: executable, executable }, url, "win32")).toEqual({
    command: executable, args: [url], detached: true,
  });
});

it("uses the desktop's bundled npm CLI with an isolated prefix and browser downloads disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-playwright-install-"));
  const npm = join(dir, "fake-npm.mjs");
  try {
    await writeFile(npm, `
      import assert from "node:assert/strict";
      import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const [action, flag, prefix, ...args] = process.argv.slice(2);
      assert.equal(action, "install");
      assert.equal(flag, "--prefix");
      assert.equal(realpathSync(prefix), process.cwd());
      assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
      assert.equal(process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, "1");
      assert.equal(process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN, undefined);
      assert.ok(args.includes("--ignore-scripts"));
      assert.ok(args.includes("@playwright/mcp@${playwrightVersion}"));
      const folder = join(prefix, "node_modules", "@playwright", "mcp");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "package.json"), JSON.stringify({ version: "${playwrightVersion}" }));
      writeFileSync(join(folder, "cli.js"), "");
    `);
    vi.stubEnv("ALTER_NODE_NPM_CLI", npm);
    vi.stubEnv("PLAYWRIGHT_MCP_EXTENSION_TOKEN", "fixture-token");
    expect(playwrightEntry(dir)).toBeUndefined();
    await installPlaywright(dir, AbortSignal.timeout(5000));
    expect(playwrightEntry(dir)).toBe(join(dir, "tools", "playwright-mcp", "node_modules", "@playwright", "mcp", "cli.js"));
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it("launches the installed browser per profile ID, reports lock failures and resets on changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alter-browser-profile-"));
  const signal = new AbortController().signal;
  const cwd = join(dir, "tools", "playwright-mcp");
  const entry = join(cwd, "cli.js");
  const browser = (id: string) => ({ id, name: id, supported: true as const, path: join(dir, id), executable: join(dir, id) });
  const edge = browser("msedge"), brave = browser("brave");
  const lockMessage = "这个独立配置正被另一个窗口占用，关掉 Alter 打开的那个浏览器窗口后重试。";
  const call = vi.fn<DiscoveredTool["call"]>();
  const navigate: DiscoveredTool = { name: "browser_navigate", description: "Navigate", inputSchema: { type: "object" }, defaultEffect: "write", call };
  const close = vi.fn(async () => {});
  const connect = vi.fn<BrowserRuntime["connect"]>().mockResolvedValue({ close, tools: [navigate, { ...navigate, name: "browser_install" }] });
  const install = vi.fn<BrowserRuntime["install"]>();
  let state: BrowserState | undefined;
  const node = new NodeBrowserRuntime(dir, async () => "", signal, value => { state = value; }, {
    detect: () => [edge, brave], connect, install, entry: () => entry,
  });
  try {
    saveConfig(dir, { nodeId: "fixture", name: "Fixture", server: "http://127.0.0.1:1", token: "user.fixture-secret", roots: [],
      browser: { backend: "ego", extensionToken: "fixture-token" } });
    connect.mockRejectedValueOnce(new Error("Failed to create a ProcessSingleton"));
    const failed = await node.manage({ action: "use_profile", browser: edge.id }, signal);
    expect(failed.checks[0]).toMatchObject({ id: "playwright", ok: false, detail: lockMessage });
    expect(state?.available).toBe(false);

    const detection = await node.manage({ action: "detect" }, signal);
    const profilePath = join(dir, "browser-profiles", edge.id);
    expect(connect.mock.lastCall?.[0]).toMatchObject({ args: [entry, "--browser", "msedge", "--executable-path", edge.executable,
      "--user-data-dir", profilePath, "--no-webmcp", "--output-dir", cwd] });
    expect(connect.mock.lastCall?.[0]).not.toHaveProperty("env.PLAYWRIGHT_MCP_EXTENSION_TOKEN");
    expect((await stat(profilePath)).isDirectory()).toBe(true);
    expect(detection.checks.map(({ id, ok }) => [id, ok])).toEqual([["playwright", true], ["browser", true]]);
    expect(state).toMatchObject({ backend: "profile", available: true, tools: [{ name: navigate.name }] });

    const operation = { command: "mcp" as const, name: navigate.name, revision: state!.revision, args: {}, effect: "write" as const };
    call.mockResolvedValueOnce({ isError: true, output: [{ type: "text", text: "Browser is already in use for " + profilePath }] });
    expect(JSON.parse(await node.call(operation, signal))).toEqual({ isError: true, output: [{ type: "text", text: lockMessage }] });
    call.mockRejectedValueOnce(new Error("user data dir is in use"));
    await expect(node.call(operation, signal)).rejects.toThrow(lockMessage);
    await expect(node.call({ ...operation, name: "browser_install" }, signal)).rejects.toThrow("工具已变更");

    await writeFile(join(profilePath, "persisted"), "fixture");
    await node.manage({ action: "use_profile", browser: brave.id }, signal);
    const bravePath = join(dir, "browser-profiles", brave.id);
    expect(connect.mock.lastCall?.[0]).toMatchObject({ args: [entry, "--browser", "chromium", "--executable-path", brave.executable,
      "--user-data-dir", bravePath, "--no-webmcp", "--output-dir", cwd] });
    expect(close).toHaveBeenCalledOnce();
    expect((await stat(bravePath)).isDirectory()).toBe(true);
    expect((await stat(join(profilePath, "persisted"))).isFile()).toBe(true);
    expect(loadConfig(dir).browser).toEqual({ backend: "profile", browser: brave.id, extensionToken: "fixture-token" });
    await expect(node.call(operation, signal)).rejects.toThrow("工具已变更");
    await node.manage({ action: "use_existing", browser: brave.id }, signal);
    expect(close).toHaveBeenCalledTimes(2);
    expect(connect.mock.lastCall?.[0]).toMatchObject({ args: expect.arrayContaining(["--extension"]),
      env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "fixture-token" } });
    expect(install).not.toHaveBeenCalled();
  } finally {
    await node.close();
    await rm(dir, { recursive: true, force: true });
  }
});
