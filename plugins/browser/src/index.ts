import { browserIdPattern, browserTimeoutMs, browserToolName, isPlaywrightBackend, parseBrowserManagement, playwrightToolEffect, type BrowserToolReport } from "@alter/node-protocol";
import { Readable } from "node:stream";
import { context, conversationDoc, defineTool, isCapabilityCommandCall, reply, schema, toolArgumentError, ToolLocations, wantsFullCapabilityOutput, type AlterApp, type AlterPlugin, type AttachmentStore, type ToolRegistration } from "@alter/core";
import { actions, checkedView, clip, createSpace, describePage, finishSpace, probeEgo, readGuide, runEgo, screenshotView, view, type EgoRunner, type View } from "./ego.ts";
import { actionLabel, actionSummary, linkedSnapshot, playwrightReadOutput, playwrightReceipt, type BrowserPage } from "./receipts.ts";

export type { EgoRunner } from "./ego.ts";

const { int, obj, oneOf, opt, str } = schema;
const target = str({ pattern: "^(@[0-9]+|text=[\\s\\S]+)$", description: "A viewport snapshot ref (@21) or text=..." });
const nodeSchema = str({ minLength: 1, description: "Browser computer name or ID. Omit to select automatically." });
const nodeParam = opt(nodeSchema);
const setupBrowserError = "use_existing 和 use_profile 必须提供浏览器 ID。open_extension 可指定浏览器 ID，或使用节点当前选择。";
const narrowResult = "可用 browser_find 或 browser_snapshot 的 target、depth 缩小范围。";
type SpaceState = { id: number | null; selected?: string };
type BrowserSpaces = SpaceState & { nodes?: Record<string, SpaceState> };
const Space = conversationDoc<BrowserSpaces>("browser-space", () => ({ id: null }));
const server = "server";
export type BrowserRouting = { mode: "auto" | "local" | "node"; nodes: Pick<AlterApp["nodes"], "selectBrowser" | "callBrowser" | "all" | "browserState" | "subscribeBrowser" | "selectBrowserSetup" | "manageBrowser" | "readBrowserOutput"> };
type Execute = ToolRegistration["execute"];
type Api = Parameters<Execute>[1];
type Ctx = Parameters<Execute>[2];
type Tx = Parameters<NonNullable<AlterPlugin["selectLocation"]>>[0];
const spaceName = (conversationId: Api["conversationId"], location: string) =>
  `Alter ${conversationId}${location === server ? "" : " / " + location}`;
const atLocation = (space: BrowserSpaces | undefined, location: string) =>
  location === server ? space : space?.nodes?.[location];

function commandExample(name: string): Record<string, string | Record<string, string>[]> | undefined {
  switch (name) {
    case "navigate": case "open": return { url: "https://example.com" };
    case "snapshot": case "click": return { target: "@21", ref: "@21", element: "Sign in" };
    case "type": return { target: "@21", ref: "@21", element: "Search box", text: "hello" };
    case "fill-form": return { fields: [{ name: "Email", type: "textbox", target: "@21", ref: "@21", value: "user@example.com" }] };
    case "take-screenshot": return { filename: "page.png" };
    case "find": return { query: "Sign in", text: "Sign in", pattern: "Sign in" };
    case "tabs": return { action: "list" };
  }
}

type BrowserPlugin = AlterPlugin & {
  forInventory(ego: boolean, reports: BrowserToolReport[]): AlterPlugin;
};

export function existingToolParameters(tool: BrowserToolReport) {
  const { properties, ...schema } = tool.inputSchema;
  return { ...schema, type: "object" as const, properties: { ...properties as Record<string, unknown>, node: nodeSchema } };
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function tabReceipt(text: string) {
  const current = /^### Result\r?\n(?:- \d+:[^\r\n]*\r?\n)*?- (\d+): \(current\) ([^\r\n]*)/m.exec(text);
  if (current) return `当前标签页：${current[1]} ${current[2]}\n\n`;
  return /^### Result\r?\nNo open tabs\./m.test(text) ? "当前没有打开的标签页。\n\n" : "";
}

function hasSnapshotFile(name: string, args: Record<string, unknown>, text: string, files: string[]) {
  const linked = new Set([...text.matchAll(/^- \[[^\]\r\n]*snapshot[^\]\r\n]*\]\(([^\r\n]+)\)\r?$/gim)].map(match => match[1]));
  const filename = typeof args.filename === "string" ? args.filename.replaceAll("\\", "/").replace(/^\.\//, "") : undefined;
  return files.some(file => {
    const path = file.replaceAll("\\", "/");
    return (/\.(md|txt|ya?ml)$/i.test(file) && (linked.has(file) || name === "browser_snapshot")) ||
      (name === "browser_snapshot" && filename !== undefined && (path === filename || path.endsWith("/" + filename)));
  });
}

export function createBrowserPlugin({ runner = runEgo, snapshotLimit = 12_000, routing }: {
  runner?: EgoRunner; snapshotLimit?: number; routing?: BrowserRouting;
} = {}): BrowserPlugin {
  if (!Number.isSafeInteger(snapshotLimit) || snapshotLimit < 0) throw new Error("Invalid snapshotLimit");
  const opened = new Map<string, { id: number; location: string; conversationId: Api["conversationId"] }>();
  const pending = new Map<string, Promise<unknown>>();
  const pages = new Map<string, { revision: string; page: BrowserPage }>();
  let stopping = false;
  let attachments: AttachmentStore | undefined;
  let probe: { result: Promise<boolean>; until: number } | undefined;

  function serverAvailable() {
    if (!routing) return true;
    if (routing.mode === "node") return false;
    if (!probe || probe.until <= Date.now()) probe = { result: probeEgo(runner), until: Date.now() + 15_000 };
    return probe.result;
  }

  async function selectLocation(tx: Tx, args: unknown, tool: string) {
    const value = (args as { node?: unknown } | null)?.node;
    const node = typeof value === "string" ? value : undefined;
    if (routing && routing.mode !== "local") {
      if (tool === "browser_setup") {
        if (node === undefined) throw new Error("请指定要配置的电脑");
        if (!parseBrowserManagement(args)) throw new Error(setupBrowserError);
        return (await routing.nodes.selectBrowserSetup(tx, node)).id;
      }
      const selected = await routing.nodes.selectBrowser(tx, node, tool, egoTools.has(tool));
      if (selected) return selected.id;
    } else if (node !== undefined) {
      throw new Error("浏览器已配置为仅使用 Brain 本机，无法指定电脑");
    }
    if (egoTools.has(tool) && await serverAvailable()) return server;
    throw new Error("没有在线的电脑提供浏览器" + (routing?.mode === "local" ? "。Brain 本机没有可用的 ego-browser" : ""));
  }

  async function locationFor(api: Api, ctx: Ctx, tool: string, args: unknown) {
    if (!routing && (args as { node?: unknown } | null)?.node === undefined) return { location: server };
    return api.commit(async tx => {
      const locations = await tx.doc(ToolLocations, api.conversationId);
      const pinned = locations.byTask[api.taskId];
      if (!pinned) return { location: await selectLocation(tx, args, tool) };
      if (pinned !== server && tool !== "browser_setup") await routing!.nodes.selectBrowser(tx, pinned, tool, egoTools.has(tool));
      return { location: pinned, revision: locations.revisions?.[api.taskId], pinned: true };
    }, ctx);
  }

  function currentTool(location: string, name: string) {
    const state = location === server ? undefined : routing?.nodes.browserState(location);
    const playwright = state && isPlaywrightBackend(state.backend) ? state : undefined;
    const mcp = playwright?.tools.find(t => browserToolName(t.name) === name);
    const ego = playwright ? undefined : egoTools.get(name);
    return { state, mcp, ego };
  }

  function rememberPage(location: string, revision: string, page: BrowserPage): BrowserPage {
    if (page.noTabs) {
      pages.delete(location);
      return page;
    }
    // Playwright may omit the Page section when the current tab header is unchanged.
    const previous = pages.get(location);
    const prior = previous?.revision === revision ? previous.page : undefined;
    const url = page.url ?? prior?.url;
    const title = page.title ?? (url === prior?.url ? prior?.title : undefined);
    if (url || title) pages.set(location, { revision, page: { url, title } });
    return { ...page, url, title };
  }

  function runnerAt(location: string): EgoRunner {
    if (location === server) {
      if (routing?.mode === "node") throw new Error("浏览器已配置为仅使用节点");
      return runner;
    }
    if (!routing || routing.mode === "local") throw new Error("浏览器已配置为仅使用 Brain 本机");
    return async (script, { command = "nodejs", timeoutMs = 90_000, signal } = {}) =>
      routing.nodes.callBrowser(location, { command, script }, timeoutMs, signal);
  }

  function external(api: Api, text: string, url = "", isError = false, { files = "", playwright = false, hint = "", summary = "", shortOutput }: {
    files?: string; playwright?: boolean; hint?: string; summary?: string; shortOutput?: string;
  } = {}) {
    const command = isCapabilityCommandCall(api.callId);
    const clipped = !command && (text.length > snapshotLimit || text.endsWith("… [truncated]"));
    const advice = (clipped ? "\n结果过长已截断，" + (playwright ? narrowResult : "可滚动到相关位置后再用 browser_snapshot。") : "") +
      (isError && text.includes("not found in the current page snapshot") ? "\nref 已过期，请先用 browser_snapshot 获取最新 ref 再操作。" : "") +
      (hint ? "\n" + hint : "");
    const details = { untrusted: true, source: "browser" };
    // Nested tool output is bounded for model context. The command consumes the full text separately.
    if (command) return { ...reply("", isError), details: { ...details, commandOutput: text + advice,
      ...(summary && { commandSummary: summary }), ...(shortOutput !== undefined && { commandShortOutput: shortOutput + advice }) } };
    const attr = escape(clip(url, snapshotLimit)).replaceAll('"', "&quot;");
    return { ...reply(`<external source="browser" url="${attr}">${escape(clip(text, snapshotLimit) + files)}</external>${advice}`, isError), details };
  }

  async function serial<T>(name: string, fn: () => Promise<T>) {
    if (stopping) throw new Error("Browser plugin is stopping");
    const work = (pending.get(name) ?? Promise.resolve()).then(fn, fn);
    pending.set(name, work);
    try { return await work; }
    finally { if (pending.get(name) === work) pending.delete(name); }
  }

  async function operate(api: Api, ctx: Ctx, node: string | undefined, build?: () => string,
    { summary, ...options }: { summary?: string; timeoutMs?: number; handoffTimeoutMs?: number; screenshot?: true } = {}) {
    try {
      return await serial(String(api.conversationId), async () => {
        const action = build?.();
        const location = node ?? server;
        const name = spaceName(api.conversationId, location);
        const activeRunner = runnerAt(location);
        const save = (id: number | null, selected = "p1") => api.commit(async tx => {
          const space = await tx.doc(Space, api.conversationId);
          if (location === server) Object.assign(space, { id, selected });
          else if (id !== null) (space.nodes ??= {})[location] = { id, selected };
          else if (space.nodes) delete space.nodes[location];
        }, ctx);
        const close = action === undefined && !options.screenshot;
        const command = isCapabilityCommandCall(api.callId);
        const signal = ctx.abortSignal;
        const observe = async (id: number, label: string): Promise<(View & { image?: string }) | null> => {
          if (!options.screenshot) return view(activeRunner, name, id, action ?? "",
            command ? undefined : snapshotLimit, { ...options, label, signal, describe: command && !!summary });
          if (location === server) return screenshotView(activeRunner, name, id, label, snapshotLimit, { signal });
          const output = await routing!.nodes.callBrowser(location, { command: "screenshot", name, id, label, limit: snapshotLimit }, 90_000, signal);
          return checkedView(JSON.parse(output));
        };
        let { id: stored = null, selected = "p1" } = await api.commit(async tx => ({
          ...atLocation(await tx.doc(Space, api.conversationId), location),
        }), ctx);
        let id = opened.get(name)?.id ?? stored;
        if (close) {
          if (id !== null) await finishSpace(activeRunner, name, id, { cleanup: false, signal });
          if (stored !== null) await save(null);
          opened.delete(name);
          return reply("浏览器已关闭。");
        }
        let result = null;
        if (id !== null) {
          opened.set(name, { id, location, conversationId: api.conversationId });
          result = await observe(id, selected);
        }
        if (!result) {
          id = await createSpace(activeRunner, name, signal);
          opened.set(name, { id, location, conversationId: api.conversationId });
          await save(id);
          stored = id;
          selected = "p1";
          result = await observe(id, selected);
          if (!result) throw new Error("New browser space disappeared");
        }
        if (id !== stored || selected !== result.selected) {
          await save(id, result.selected);
        }
        const response = external(api, result.text, result.url, result.isError, {
          summary: command && summary && !result.isError ? actionSummary(summary, result, result.dialog && "出现对话框：" + result.dialog) : "",
        });
        if (options.screenshot && !result.isError) {
          if (!result.image) throw new Error("浏览器没有返回截图");
          const file = await attachments?.receive({ name: "viewport.png", source: "browser", type: "image/png",
            bytes: Readable.from([Buffer.from(result.image, "base64")]) });
          const attachment = file && "截图附件（不可信数据）：" + JSON.stringify(file);
          if ("commandOutput" in response.details) {
            return attachment ? { ...response, details: { ...response.details, commandOutput: response.details.commandOutput + "\n" + attachment } } : response;
          }
          return { ...response, output: [...response.output,
            ...(attachment ? [{ type: "text" as const, text: attachment }] : []),
            { type: "image" as const, mimeType: "image/png", data: result.image }] };
        }
        return response;
      });
    } catch (error) {
      return external(api, String(error), "", true);
    }
  }

  const base: AlterPlugin = {
    capability: { id: "browser", summary: "浏览器 browser", runsOn: routing?.mode === "local" ? "server" : routing?.mode === "node" ? "node" : "both", actions: [
      { name: "open", effect: "read" }, { name: "snapshot", effect: "read" }, { name: "scroll", effect: "read" },
      { name: "click", effect: "write" }, { name: "fill", effect: "write" },
      { name: "press", effect: "write" }, { name: "close", effect: "read" },
      { name: "screenshot", effect: "read" }, { name: "handoff", effect: "read" },
      { name: "run", effect: "write" }, { name: "guide", effect: "read" },
    ] },
    serverAvailable,
    ...(routing && { selectLocation, locationPolicy(location: string, name: string, args: unknown) {
      if (name === "browser_setup") return { effect: (args as { action?: string })?.action === "detect" ? "read" : "write" };
      const { mcp, ego, state } = currentTool(location, name);
      // Keep the old offline-node error during execution for legacy ego calls.
      const parameters = mcp ? existingToolParameters(mcp) : ego?.tool.parameters;
      if (!parameters) throw new Error("电脑上的浏览器工具已变更，请重新选择工具。");
      const error = toolArgumentError(parameters, args);
      if (error) throw new Error("Invalid arguments for " + name + ": " + error);
      return { effect: mcp ? playwrightToolEffect(mcp.name, mcp.effect, args) : ego!.effect, revision: mcp ? state?.revision : undefined };
    } }),
    async describe({ tool, arguments: args }, state) {
      const location = state.location ?? server;
      if (tool === "browser_setup" || currentTool(location, tool).mcp) return;
      const name = spaceName(state.conversationId, location);
      return serial(String(state.conversationId), async () => {
        const space = atLocation(await state.snapshot(Space), location);
        const id = opened.get(name)?.id ?? space?.id;
        if (id == null) return;
        const target = (tool === "browser_fill" || tool === "browser_click") && typeof args.target === "string" ? args.target : undefined;
        return describePage(runnerAt(location), name, id, target, tool === "browser_press", space?.selected, { timeoutMs: 4500 });
      });
    },
    tools: [
      defineTool({ name: "browser_open", description: "Navigate the selected tab to an HTTP(S) URL and read the viewport.", parameters: obj({ url: str(), node: nodeParam }),
        execute: ({ url, node }, api, ctx) => operate(api, ctx, node, () => actions.open(url), { summary: actionLabel("browser_open", {}) }) }),
      defineTool({ name: "browser_snapshot", description: "Read text and element refs in the current viewport before choosing a target. Use screenshot for visual layout.", parameters: obj({ node: nodeParam }), replay: "safe",
        execute: ({ node }, api, ctx) => operate(api, ctx, node, () => "") }),
      defineTool({ name: "browser_scroll", description: "Move up or down one viewport and read the newly visible content and refs.", parameters: obj({ direction: oneOf(["up", "down"]), node: nodeParam }),
        execute: ({ direction, node }, api, ctx) => operate(api, ctx, node, () => actions.scroll(direction), { summary: actionLabel("browser_scroll", {}) }) }),
      defineTool({ name: "browser_click", description: "Activate a visible link or control using its snapshot ref or text.", parameters: obj({ target, node: nodeParam }),
        execute: ({ target, node }, api, ctx) => operate(api, ctx, node, () => actions.click(target), { summary: actionLabel("browser_click", { target }) }) }),
      defineTool({ name: "browser_fill", description: "Set a text input by ref or text. Use press to send a key to the focused element.", parameters: obj({ target, text: str(), node: nodeParam }),
        execute: ({ target, text, node }, api, ctx) => operate(api, ctx, node, () => actions.fill(target, text), { summary: actionLabel("browser_fill", { target }) }) }),
      defineTool({ name: "browser_press", description: "Send a key or shortcut to the focused element, for example Enter to submit a form.", parameters: obj({ key: str({ minLength: 1 }), node: nodeParam }),
        execute: ({ key, node }, api, ctx) => operate(api, ctx, node, () => actions.press(key), { summary: actionLabel("browser_press", { key }) }) }),
      defineTool({ name: "browser_close", description: "Close the task’s browser space.", parameters: obj({ node: nodeParam }), replay: "safe",
        execute: ({ node }, api, ctx) => operate(api, ctx, node) }),
      defineTool({ name: "browser_screenshot", description: "Return a viewport PNG to inspect canvas, layout or other visual content. Use snapshot for element refs.",
        parameters: obj({ node: nodeParam }), replay: "safe", execute: ({ node }, api, ctx) => operate(api, ctx, node, undefined, { screenshot: true }) }),
      defineTool({ name: "browser_handoff", description: "Give the user browser control for login, CAPTCHA or another manual step. Wait until the user returns control. Default timeout is five minutes.",
        parameters: obj({ timeoutMs: opt(int({ minimum: 1, maximum: 1800000 })), node: nodeParam }),
        execute: ({ timeoutMs = 300000, node }, api, ctx) => operate(api, ctx, node, () => actions.handoff(timeoutMs),
          { handoffTimeoutMs: timeoutMs, summary: actionLabel("browser_handoff", {}) }) }),
      defineTool({ name: "browser_run", description: "Call browser_guide first for the API. Run an async Node.js script with task (current space) and page (selected tab) for multi-tab work, downloads, uploads, iframes, page JS, in-page fetch or condition waits. Return a JSON value or use console.log.",
        parameters: obj({ script: str(), timeoutMs: opt(int({ minimum: 1, maximum: 600_000 })), node: nodeParam }),
        execute: ({ script, timeoutMs = 120_000, node }, api, ctx) => operate(api, ctx, node, () => actions.run(script), { timeoutMs }) }),
      defineTool({ name: "browser_guide", description: "Read the installed ego-browser API guide before using browser_run.",
        parameters: obj({ node: nodeParam }), replay: "safe", execute: async ({ node }, api, ctx) => {
          try {
            const location = node ?? server;
            const guide = await readGuide(runnerAt(location), ctx.abortSignal);
            return isCapabilityCommandCall(api.callId) ? external(api, guide) : reply(guide);
          }
          catch (error) { return reply(String(error), true); }
        } }),
    ],
    async onTaskEnd(conversation) {
      await serial(String(conversation.id), async () => {
        const locations = await conversation.commit(async tx => {
          const saved = await tx.doc(Space, conversation.id);
          return new Map([[server, saved.id], ...Object.entries(saved.nodes ?? {}).map(([id, location]) => [id, location.id] as const)]);
        }, context);
        for (const open of opened.values()) if (open.conversationId === conversation.id) locations.set(open.location, open.id);
        const closed = await Promise.allSettled([...locations].map(async ([location, id]) => {
          const name = spaceName(conversation.id, location);
          if (id == null) return;
          opened.set(name, { id, location, conversationId: conversation.id });
          await finishSpace(runnerAt(location), name, id);
          await conversation.commit(async tx => {
            const space = await tx.doc(Space, conversation.id);
            if (location === server) space.id = null;
            else if (space.nodes) delete space.nodes[location];
          }, context);
          opened.delete(name);
        }));
        const failed = closed.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      });
    },
    async start(host) {
      attachments = host.attachments;
      stopping = false;
      return async () => {
        stopping = true;
        await Promise.allSettled(pending.values());
        pages.clear();
        await Promise.allSettled([...opened].map(async ([name, { id, location }]) => {
          await finishSpace(runnerAt(location), name, id);
          opened.delete(name);
        }));
      };
    },
  };

  const egoTools = new Map(base.tools.map((tool, i) => [tool.name, { tool, effect: base.capability.actions[i]!.effect }]));
  const setup = defineTool({
    name: "browser_setup",
    description: "配置指定电脑的浏览器后端。先用只读的 detect 列出已安装的浏览器，让用户指认要用哪一个。" +
      "优先推荐 existing，通过 Playwright 连接用户现有的受支持 Chromium 浏览器。use_existing 接受 detect 返回的浏览器 ID，并在缺少 MCP 时自动安装。" +
      "use_profile 接受同样的浏览器 ID，在节点本地使用持久的独立配置，无需扩展，并在缺少 MCP 时自动安装。" +
      "open_extension 在指定浏览器或节点当前选定的浏览器中打开扩展商店页，由用户点击安装。" +
      "仅当没有受支持的浏览器或用户明确要求时才用 use_ego。install 可单独安装 Playwright MCP，use_off 停用这台电脑的浏览器能力。",
    parameters: obj({ node: str({ minLength: 1 }), action: oneOf(["detect", "use_ego", "use_existing", "use_profile", "use_off", "install", "open_extension"]),
      browser: opt(str({ pattern: browserIdPattern.source, maxLength: 64, description: "Browser ID returned by detect." })) }),
    async execute(args, api, ctx) {
      const request = parseBrowserManagement(args);
      if (!request) return reply(setupBrowserError, true);
      try {
        const { location } = await locationFor(api, ctx, "browser_setup", args);
        return reply(JSON.stringify(await routing!.nodes.manageBrowser(location, request, ctx.abortSignal, "tool")));
      } catch (error) { return reply(error instanceof Error ? error.message : String(error), true); }
    },
  });

  async function execute(name: string, args: Record<string, unknown>, api: Api, ctx: Ctx) {
    try {
      const { location, revision, pinned } = await locationFor(api, ctx, name, args);
      const { state, mcp, ego } = currentTool(location, name);
      if (pinned && revision !== (mcp ? state?.revision : undefined)) throw new Error("电脑上的浏览器后端已变更，请重新调用工具。");
      if (ego) return ego.tool.execute({ ...args, node: location }, api, ctx);
      if (!mcp || !state || !routing) throw new Error("电脑上的浏览器工具已变更，请重新选择工具。");
      const { node: _, ...input } = args;
      const output = await routing.nodes.callBrowser(location, { command: "mcp", name: mcp.name, revision: state.revision,
        args: input, effect: mcp.effect }, browserTimeoutMs, ctx.abortSignal);
      const result = JSON.parse(output) as { isError: boolean; files?: string[]; output: ({ type: "text"; text: string } |
        { type: "image"; mimeType: string; data: string })[] };
      const command = isCapabilityCommandCall(api.callId);
      const full = command && wantsFullCapabilityOutput(api.callId);
      const closed = name === "browser_close" && !result.isError;
      if (closed) {
        pages.delete(location);
        if (!command) return reply("浏览器已关闭。");
      }
      const text = result.output.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
      const isTabs = name === "browser_tabs";
      const meta = playwrightReceipt(text, isTabs);
      let page = closed ? {} : rememberPage(location, state.revision, meta.page);
      const action = command ? actionLabel(name, input, meta.tabCount) : undefined;
      const tabsTool = state.tools.find(tool => browserToolName(tool.name) === "browser_tabs");
      if (action && !result.isError && !closed && !page.noTabs && !page.url && !page.title && name !== "browser_tabs" && tabsTool) {
        // Recover the current page after a restart when the node reports only an action result.
        try {
          const response = await routing.nodes.callBrowser(location, { command: "mcp", name: tabsTool.name,
            revision: state.revision, args: { action: "list" }, effect: tabsTool.effect }, 3_000, ctx.abortSignal);
          const listing = JSON.parse(response) as typeof result;
          if (!listing.isError) {
            const text = listing.output.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
            page = rememberPage(location, state.revision, playwrightReceipt(text, true).page);
          }
        } catch { /* The action succeeded even if the node no longer supplies page details. */ }
      }
      const returnsValue = name === "browser_evaluate" || name === "browser_run_code_unsafe";
      const resultLine = returnsValue || isTabs ? undefined : meta.result.split(/\r?\n/, 1)[0];
      const summary = action && (result.isError
        ? actionSummary("browser " + name.slice("browser_".length).replaceAll("_", "-") + " 执行失败", page,
          returnsValue ? undefined : meta.error || text.trim().split(/\r?\n/, 1)[0])
        : actionSummary(action, page, closed ? undefined : meta.notice ?? resultLine));
      let shortOutput: string | undefined;
      if (command && !full) {
        if (returnsValue && !result.isError) shortOutput = meta.result || (playwrightReadOutput(text) === text ? text : "");
        else if (returnsValue || !action) {
          const content = (result.isError ? meta.error : meta.result) || playwrightReadOutput(text);
          shortOutput = returnsValue ? content : content || undefined;
        }
      }
      const files = result.files?.length ? "\n\n浏览器输出文件。使用 view_image 或 send_file 时传入下列 path 和 node。\n" +
        result.files.map(path => JSON.stringify({ path, node: location })).join("\n") : "";
      const hint = result.isError && name === "browser_drop" && text.includes("Drop target did not accept the drop")
        ? "如果页面有文件输入框，可用 browser_file_upload，或用 browser_run_code_unsafe 调用 setInputFiles。自定义拖放区域可用 browser_run_code_unsafe 派发拖放事件。" : "";
      const tab = !result.isError && isTabs && input.action !== "list" ? tabReceipt(text) : "";
      let body = tab + (text || (closed ? "浏览器已关闭。" : ""));
      const outputInFile = command && !result.isError && result.files && hasSnapshotFile(name, input, text, result.files);
      // A truncated preview must count the same lines as --full, including any expanded snapshot.
      const snapshot = (full || shortOutput !== undefined && (action || !outputInFile)) && linkedSnapshot(text, result.files ?? []);
      if (snapshot) {
        try {
          const file = await routing.nodes.readBrowserOutput(location, snapshot, ctx.abortSignal);
          body += "\n\n### Snapshot contents\n" + file.content.toString("utf8");
        } catch (error) {
          body += "\n\n无法读取快照文件：" + (error instanceof Error ? error.message : String(error));
        }
      }
      const response = external(api, body, "", result.isError, { files, playwright: true, hint, summary, shortOutput });
      const nodeName = result.files?.length && command
        ? (await routing.nodes.all().catch(() => [])).find(node => node.id === location)?.name : undefined;
      return { ...response, output: command ? response.output : [...response.output, ...result.output.filter(item => item.type === "image")],
        details: { ...response.details, ...(nodeName && { nodeName }),
          ...(result.files?.length && { files: result.files.map(path => ({ path, node: location })),
            ...(outputInFile && { outputInFile: true }) }) } };
    } catch (error) {
      return external(api, error instanceof Error && error.message === "浏览器响应过大" ? error.message + "，" + narrowResult : String(error), "", true);
    }
  }

  function browserCommand(tools: ToolRegistration[]): NonNullable<AlterPlugin["command"]> {
    return {
      name: "browser", description: "操作和读取浏览器",
      async subcommands(tx, node, name) {
        const available = await Promise.all(tools.filter(tool => tool.name !== "browser_setup").map(async tool => {
          const sub = tool.name.slice("browser_".length).replaceAll("_", "-");
          if (name !== undefined && name !== sub) return;
          let location: string;
          try { location = await selectLocation(tx, { node }, tool.name); }
          catch (error) {
            if (name !== undefined) throw error;
            return;
          }
          const { mcp, ego } = currentTool(location, tool.name);
          const parameters = mcp ? existingToolParameters(mcp) : ego?.tool.parameters;
          if (!parameters || !mcp && (!ego || ego.effect === "irreversible")) return;
          return { name: sub, tool: tool.name, description: mcp?.description ?? ego!.tool.description, parameters,
            example: commandExample(sub),
            effect: args => mcp ? playwrightToolEffect(mcp.name, mcp.effect, args) : ego!.effect as "read" | "write",
          } satisfies Awaited<ReturnType<NonNullable<AlterPlugin["command"]>["subcommands"]>>[number];
        }));
        return available.filter(item => item !== undefined);
      },
    };
  }

  function forInventory(ego: boolean, reports: BrowserToolReport[]): AlterPlugin {
    const variants = new Map<string, { description: string; parameters: object; effect: typeof base.capability.actions[number]["effect"] }[]>();
    const add = (name: string, entry: NonNullable<ReturnType<typeof variants.get>>[number]) => {
      const list = variants.get(name) ?? [];
      if (!list.some(item => JSON.stringify(item) === JSON.stringify(entry))) list.push(entry);
      variants.set(name, list);
    };
    if (ego) for (const [name, { tool, effect }] of egoTools) add(name, { description: tool.description, parameters: tool.parameters, effect });
    for (const tool of reports) add(browserToolName(tool.name), {
      description: tool.description, parameters: existingToolParameters(tool), effect: tool.effect,
    });
    const actions: AlterPlugin["capability"]["actions"] = [];
    const tools: ToolRegistration[] = [];
    for (const [name, list] of variants) {
      const first = list[0]!;
      const parameters = list.length === 1 ? first.parameters : {
        type: "object", anyOf: list.map(item => item.parameters),
      };
      const description = list.length === 1 ? first.description
        : [...new Set(list.map(item => item.description))].join("\n") + "\nSpecify node to choose the browser backend.";
      const effect = list.some(item => item.effect === "write") ? "write" : first.effect;
      actions.push({ name: name.slice("browser_".length), effect });
      tools.push(defineTool({ name, description, parameters,
        ...(list.length === 1 && egoTools.get(name)?.tool.parameters === parameters && { replay: egoTools.get(name)?.tool.replay }),
        execute: (args, api, ctx) => execute(name, args as Record<string, unknown>, api, ctx),
      }));
    }
    if (routing && routing.mode !== "local") {
      actions.push({ name: "setup", effect: "write", mainOnly: true,
        effectFor: args => (args as { action?: string })?.action === "detect" ? "read" : "write" });
      tools.push(setup);
    }
    return { ...base, capability: { ...base.capability, actions }, tools, command: browserCommand(tools) };
  }
  return { ...(routing ? forInventory(true, []) : { ...base, command: browserCommand(base.tools) }), forInventory };
}

export { browserDescription, browserInstance } from "./settings.ts";
