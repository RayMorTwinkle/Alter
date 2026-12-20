import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { discoverMcp, type Connection, type McpConfig } from "@alter/adapters";
import {
  browserSelection, browserToolName, existingBrowserChannels, isPlaywrightBackend, parseBrowserRequest, playwrightToolEffect, validBrowserToolName, type BrowserConfig, type BrowserDetection,
  type BrowserOperation, type BrowserSelection, type BrowserState,
} from "@alter/node-protocol";
import { probeEgo, type EgoRunner } from "@alter/plugin-browser/ego";
import { detectBrowsers, type BrowserInstallation } from "./browser-detect.ts";
import { browserOutputDirectory, cleanStaleBrowserUploads, prepareBrowserUploads } from "./browser-files.ts";
import { openBrowserPage } from "./browser-open.ts";
import { installPlaywright, playwrightEntry, playwrightVersion } from "./browser-install.ts";
import { inside, loadRunConfig, lock, saveConfig } from "./config.ts";

const extensionUrl = "https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm";
const extensionPending = "尚未确认扩展已连接。首次调用浏览器工具时，请在浏览器中允许连接并选择标签页。";
const profileInUse = "这个独立配置正被另一个窗口占用，关掉 Alter 打开的那个浏览器窗口后重试。";
const mcpStartupFailed = "无法启动 @playwright/mcp，请检查节点的运行环境或重新安装。";
const isProfileInUse = (error: unknown) => /ProcessSingleton|SingletonLock|Browser is already in use|(?:user[ -]data[ -]dir(?:ectory)?|profile)[^\r\n]*\bin use\b/i
  .test(error instanceof Error ? error.message : String(error));
const defaultConfig: BrowserConfig = { backend: "ego" };

function toolDescription(name: string, description: string) {
  if (name === "browser_emulate_media") return description.replace(/; null clears an override\./, ".");
  if (name === "browser_run_code_unsafe") return description +
    " filename 用于加载节点上已有的脚本文件。相对路径从浏览器输出目录解析。提供非空 filename 时优先执行文件中的代码，忽略 code。执行结果直接回传。";
  return description;
}

function supportedBrowser(browsers: BrowserInstallation[], id: string | undefined) {
  if (!id) throw new Error("请先选择要打开扩展页的浏览器。");
  const browser = browsers.find(item => item.id === id);
  if (!browser) throw new Error("在节点上找不到所选浏览器 " + id + "，请先检测已安装的浏览器。");
  if (!browser.supported) throw new Error(browser.reason);
  return browser;
}

export type BrowserRuntime = {
  detect: typeof detectBrowsers;
  entry: typeof playwrightEntry;
  install: typeof installPlaywright;
  connect: typeof discoverMcp;
  open: typeof openBrowserPage;
};

export class NodeBrowserRuntime {
  private config?: BrowserConfig;
  private override: BrowserSelection | null = null;
  private connection?: Connection;
  private executable?: string;
  private outputDir?: string;
  private readonly uploads = new Set<string>();
  private state?: BrowserState;
  private extension = { ok: false, detail: extensionPending };
  private failure?: string;
  private tail = Promise.resolve();
  private readonly dir: string;
  private readonly ego: EgoRunner;
  private readonly signal: AbortSignal;
  private readonly publish: (state: BrowserState) => void;
  private readonly runtime: BrowserRuntime;

  constructor(dir: string, ego: EgoRunner, signal: AbortSignal, publish: (state: BrowserState) => void, runtime?: Partial<BrowserRuntime>) {
    this.dir = dir;
    this.ego = ego;
    this.signal = signal;
    this.publish = publish;
    this.runtime = { detect: detectBrowsers, entry: playwrightEntry, install: installPlaywright, connect: discoverMcp, open: openBrowserPage, ...runtime };
  }

  private serial<T>(fn: () => Promise<T>) {
    const work = this.tail.then(fn);
    this.tail = work.then(() => {}, () => {});
    return work;
  }

  private update(next: BrowserState) {
    if (JSON.stringify(this.state) === JSON.stringify(next)) return;
    this.state = next;
    this.publish(next);
  }

  private async reset() {
    const connection = this.connection;
    this.connection = undefined;
    this.executable = undefined;
    this.outputDir = undefined;
    this.failure = undefined;
    this.extension = { ok: false, detail: extensionPending };
    await connection?.close?.().catch(() => {});
    await this.clearUploads();
  }

  private async clearUploads() {
    await Promise.allSettled([...this.uploads].map(folder => rm(folder, { recursive: true, force: true })));
    this.uploads.clear();
  }

  private activeConfig(): BrowserConfig {
    const saved = loadRunConfig(this.dir).browser ?? defaultConfig;
    return this.override ? { ...this.override, ...(saved.extensionToken && { extensionToken: saved.extensionToken }) } : saved;
  }

  refresh() {
    return this.serial(async () => {
      const config = this.activeConfig();
      if (JSON.stringify(config) !== JSON.stringify(this.config) || isPlaywrightBackend(config.backend) && !this.connection)
        await this.refreshNow(config, this.signal);
    });
  }

  private async refreshNow(config: BrowserConfig, signal: AbortSignal, browsers = this.runtime.detect(),
    entry = this.runtime.entry(this.dir)) {
    signal.throwIfAborted();
    const changed = JSON.stringify(config) !== JSON.stringify(this.config);
    if (changed) await this.reset();
    this.config = config;
    let revision = changed || !this.state ? randomUUID() : this.state.revision;
    const egoAvailable = config.backend === "ego" && await probeEgo(this.ego, signal);
    const selected = browsers.find(browser => browser.id === config.browser);
    const browserInstalled = selected?.supported === true;
    if (this.connection && (!entry || !selected?.supported || selected.executable !== this.executable)) await this.reset();
    const profile = config.backend === "profile";
    if (profile && (!entry || !browserInstalled)) this.failure = undefined;
    if (isPlaywrightBackend(config.backend) && entry && selected?.supported && !this.connection) {
      let connection: Connection | undefined;
      const env: Record<string, string> = {};
      for (const key of ["PATH", "Path", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "PROGRAMFILES",
        "PROGRAMFILES(X86)", "TEMP", "TMP", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS"]) {
        const value = process.env[key];
        if (value) env[key] = value;
      }
      if (process.env.ELECTRON_RUN_AS_NODE === "1") env.ELECTRON_RUN_AS_NODE = "1";
      if (!profile && config.extensionToken) env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = config.extensionToken;
      const channel = existingBrowserChannels.find(channel => channel === config.browser) ?? "chromium";
      try {
        const cwd = await browserOutputDirectory(this.dir, true);
        await cleanStaleBrowserUploads(cwd);
        const args = [entry, ...(!profile ? ["--extension"] : []), "--browser", channel, "--executable-path", selected.executable];
        if (profile) {
          const profileDir = path.resolve(this.dir, "browser-profiles", selected.id);
          await mkdir(profileDir, { recursive: true, mode: 0o700 });
          args.push("--user-data-dir", profileDir);
        }
        const launch: McpConfig = { transport: "stdio", command: process.execPath,
          args: [...args, "--no-webmcp", "--output-dir", cwd, "--file-paths", "absolute"], env };
        connection = await this.runtime.connect(launch, async value => value, signal, reason => {
          void this.serial(async () => {
            if (this.connection !== connection) return;
            await this.reset();
            if (profile) this.failure = isProfileInUse(reason) ? profileInUse : "Playwright MCP 连接已断开，请重试。";
            if (this.state) this.update({ ...this.state, revision: randomUUID(), available: false, tools: [],
              checks: this.playwrightChecks(config.backend === "existing", true, true) });
          }).catch(() => {});
        }, { cwd });
        revision = randomUUID();
        this.connection = connection;
        this.executable = selected.executable;
        this.outputDir = cwd;
        this.failure = undefined;
      } catch (error) {
        this.failure = profile && isProfileInUse(error) ? profileInUse : mcpStartupFailed;
      }
    }
    const names = new Set<string>();
    const tools: BrowserState["tools"] = [];
    let bytes = 0;
    for (const tool of this.connection?.tools ?? []) {
      const name = browserToolName(tool.name);
      if (profile && name === "browser_install") continue;
      const report = { name: tool.name, description: toolDescription(name, tool.description), inputSchema: tool.inputSchema,
        effect: playwrightToolEffect(name, tool.defaultEffect === "read" ? "read" : "write") };
      bytes += Buffer.byteLength(JSON.stringify(report));
      if (!validBrowserToolName(tool.name) || names.has(name) || tools.length >= 128 || bytes > 512 * 1024) {
        await this.reset();
        tools.length = 0;
        this.failure = "Playwright MCP 返回的工具清单无效，请重新安装或检查节点版本。";
        break;
      }
      names.add(name);
      tools.push(report);
    }
    this.update({ backend: config.backend, ...(config.browser && { browser: config.browser }),
      revision, override: !!this.override, available: config.backend === "ego" ? egoAvailable : isPlaywrightBackend(config.backend) && !!this.connection,
      tools, checks: config.backend === "off" ? [] : config.backend === "ego" ? [{ id: "ego", label: "ego-browser 可用", ok: egoAvailable,
        ...(!egoAvailable && { detail: "无法连接 ego-browser，请检查安装和运行状态。" }) }] :
        this.playwrightChecks(config.backend === "existing", !!entry, browserInstalled, selected?.supported === false ? selected.reason : undefined) });
    return this.state!;
  }

  private playwrightChecks(existing: boolean, installed: boolean, browserInstalled: boolean, browserDetail?: string) {
    const failure = existing ? undefined : this.failure;
    return [
      { id: "playwright", label: "@playwright/mcp 已安装", ok: installed && !failure,
        ...(failure ? { detail: failure } : !installed && { detail: "请在这台电脑上安装 @playwright/mcp " + playwrightVersion + "。" }) },
      { id: "browser", label: "浏览器已安装", ok: browserInstalled,
        ...(!browserInstalled && { detail: browserDetail ?? "找不到所选浏览器，请安装对应版本或换用已安装的浏览器。" }) },
      ...(existing ? [{ id: "extension", label: "扩展已连接", ok: this.extension.ok,
        ...(!this.extension.ok && { detail: this.failure ?? this.extension.detail }) }] : []),
    ];
  }

  manage(input: unknown, signal: AbortSignal) {
    return this.serial(async (): Promise<BrowserDetection> => {
      const request = parseBrowserRequest(input);
      if (!request) throw new Error("无效的浏览器配置。请使用 detect 返回的浏览器 ID。");
      signal.throwIfAborted();
      const selection = request.action === "set_override" ? request.selection : browserSelection(request);
      const browsers = this.runtime.detect().toSorted((a, b) => Number(b.supported) - Number(a.supported));
      if (selection && isPlaywrightBackend(selection.backend)) supportedBrowser(browsers, selection.browser);
      let message: string | undefined;
      if (request.action === "open_extension") {
        const browser = supportedBrowser(browsers, request.browser ?? loadRunConfig(this.dir).browser?.browser);
        try { await this.runtime.open(browser, extensionUrl, signal); }
        catch {
          signal.throwIfAborted();
          throw new Error("无法在 " + browser.name + " 中打开扩展页，请检查该浏览器和节点的桌面会话。");
        }
        message = "已在 " + browser.name + " 中打开扩展页，请点「添加至 " + browser.name + "」或商店显示的安装按钮。";
      }
      if (request.action === "install" || isPlaywrightBackend(selection?.backend) && !this.runtime.entry(this.dir)) {
        try {
          await this.runtime.install(this.dir, signal);
          if (!this.runtime.entry(this.dir)) throw new Error("安装结束后找不到固定版本的 MCP。");
        } catch (error) {
          signal.throwIfAborted();
          const detail = error instanceof Error ? error.message : "请检查节点上的 npm 和网络。";
          throw new Error("无法完成 Playwright MCP 安装。" + detail);
        }
      }
      const token = "extensionToken" in request ? request.extensionToken : undefined;
      if (token !== undefined || selection && request.action !== "set_override") {
        signal.throwIfAborted();
        const release = lock(this.dir, "config");
        try {
          const config = loadRunConfig(this.dir);
          const browser: BrowserConfig = request.action === "set_override" ? { ...config.browser ?? defaultConfig } : { ...selection! };
          if (token === null) delete browser.extensionToken;
          else {
            const savedToken = token ?? config.browser?.extensionToken;
            if (savedToken) browser.extensionToken = savedToken;
          }
          saveConfig(this.dir, { ...config, browser });
        } finally { release(); }
      }
      if (request.action === "set_override") this.override = request.selection;
      const config = this.activeConfig();
      const recommended = browsers.some(browser => browser.supported) ? "existing" : "ego";
      const entry = this.runtime.entry(this.dir);
      // Detection may start stdio to list tools. It never invokes a browser action or requests a tab.
      const state = await this.refreshNow(config, this.signal, browsers, entry);
      const egoAvailable = config.backend === "ego" ? state.available : await probeEgo(this.ego, signal);
      return { backend: config.backend, ...(config.browser && { browser: config.browser }), extensionTokenSet: !!config.extensionToken,
        recommended, browsers: browsers.map(browser => ({
          id: browser.id, name: browser.name, path: browser.path, supported: browser.supported,
          ...(!browser.supported && { reason: browser.reason }),
        })), egoAvailable, playwrightInstalled: !!entry, playwrightVersion, checks: state.checks, extensionUrl,
        ...(message && { message }),
        nextSteps: config.backend === "profile" ? ["先刷新浏览器工具，再调用 browser_navigate 打开独立配置窗口。",
          "请在 Alter 打开的窗口中登录需要的网站。登录状态会保存在此节点的独立配置目录。"] :
          ["在所选浏览器的当前用户配置中打开商店链接，安装 Playwright Extension。",
          "首次调用浏览器工具时，在扩展页面确认连接并选择要复用的标签页。",
          "如需自动连接，请由用户通过节点浏览器设置接口或本机 config.json 写入扩展令牌。"] };
    });
  }

  call(operation: Extract<BrowserOperation, { command: "mcp" }>, signal: AbortSignal) {
    return this.serial(async () => {
      const { connection, state, config, outputDir } = this;
      const report = state?.tools.find(t => t.name === operation.name);
      const tool = connection?.tools.find(t => t.name === operation.name);
      if (!state?.available || state.revision !== operation.revision || !tool || !outputDir || report?.effect !== operation.effect)
        throw new Error("电脑上的浏览器工具已变更，请重新选择工具。");
      signal.throwIfAborted();
      const redact = (text: string) => config?.extensionToken ? text.replaceAll(config.extensionToken, "[已隐藏]") : text;
      const profile = config?.backend === "profile";
      const invoke = (args: Record<string, unknown>) => tool.call(args, signal).catch(error => {
        signal.throwIfAborted();
        if (profile) throw new Error(isProfileInUse(error) ? profileInUse : "Playwright MCP 调用失败，请检查所选浏览器和节点的桌面会话。");
        throw new Error("Playwright MCP 调用失败，请检查节点和扩展连接。");
      });
      const name = browserToolName(tool.name);
      let args = operation.args;
      const { paths } = args;
      if ((name === "browser_file_upload" || name === "browser_drop") && Array.isArray(paths) && paths.every(p => typeof p === "string")) {
        const { files, staging } = await prepareBrowserUploads(this.dir, loadRunConfig(this.dir).roots, paths, signal);
        // Chromium can read the files later, when the form is submitted.
        if (staging) this.uploads.add(staging);
        args = { ...args, paths: files };
      }
      signal.throwIfAborted();
      const result = await invoke(args);
      if (name === "browser_close" && !result.isError) await this.clearUploads();
      if (profile && result.isError && result.output.some(item => item.type === "text" && isProfileInUse(item.text)))
        return JSON.stringify({ isError: true, output: [{ type: "text", text: profileInUse }] });
      const extensionFailure = result.isError && result.output.some(item => item.type === "text" &&
        /extension|connect\.html|连接扩展/i.test(item.text));
      if (!profile && (extensionFailure || !result.isError && browserToolName(tool.name) !== "browser_install")) {
        const detached = extensionFailure || browserToolName(tool.name) === "browser_close";
        this.extension = { ok: !detached, detail: extensionFailure
          ? "无法连接 Playwright 扩展，请确认扩展已启用并允许本次连接。" : extensionPending };
        this.update({ ...state, checks: this.playwrightChecks(true, true, true) });
      }
      const files = new Set<string>();
      const output = result.output.map(item => {
        if (item.type !== "text") return item;
        const text = item.text.replace(/^(- \[[^\]\r\n]+\]\()([^\r\n]+)\)$/gm, (line, prefix: string, file: string) => {
          if (/^[a-z][a-z\d+.-]*:\/\//i.test(file)) return line;
          const absolute = path.resolve(outputDir, file);
          if (!inside(outputDir, absolute) || absolute === outputDir || redact(absolute) !== absolute) return line;
          files.add(absolute);
          return prefix + absolute + ")";
        });
        return { ...item, text: redact(text) };
      });
      return JSON.stringify({ ...result, output, ...(files.size && { files: [...files] }) });
    });
  }

  get egoAvailable() { return this.config?.backend === "ego" && this.state?.backend === "ego" && this.state.available; }

  close() { return this.serial(() => this.reset()); }
}
