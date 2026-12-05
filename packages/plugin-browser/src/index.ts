import { Readable } from "node:stream";
import { context, conversationDoc, defineTool, reply, schema, ToolLocations, type AlterApp, type AlterPlugin, type AttachmentStore, type ToolRegistration } from "@alter/core";
import { actions, checkedView, clip, createSpace, describePage, finishSpace, probeEgo, readGuide, runEgo, screenshotView, view, type EgoRunner, type View } from "./ego.ts";

export type { EgoRunner } from "./ego.ts";

const { int, obj, oneOf, opt, str } = schema;
const target = str({ pattern: "^(@[0-9]+|text=[\\s\\S]+)$", description: "A viewport snapshot ref (@21) or text=..." });
const nodeParam = opt(str({ minLength: 1, description: "Browser computer name or ID. Omit to select automatically." }));
type SpaceState = { id: number | null; selected?: string };
type BrowserSpaces = SpaceState & { nodes?: Record<string, SpaceState> };
const Space = conversationDoc<BrowserSpaces>("browser-space", () => ({ id: null }));
const server = "server";
export type BrowserRouting = { mode: "auto" | "local" | "node"; nodes: Pick<AlterApp["nodes"], "selectBrowser" | "callBrowser" | "all"> };
type Execute = ToolRegistration["execute"];
type Api = Pick<Parameters<Execute>[1], "conversationId" | "taskId" | "commit">;
type Ctx = Parameters<Execute>[2];
type Tx = Parameters<NonNullable<AlterPlugin["selectLocation"]>>[0];
const spaceName = (conversationId: Api["conversationId"], location: string) =>
  `Alter ${conversationId}${location === server ? "" : " / " + location}`;
const atLocation = (space: BrowserSpaces | undefined, location: string) =>
  location === server ? space : space?.nodes?.[location];

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function createBrowserPlugin({ runner = runEgo, snapshotLimit = 12_000, routing }: {
  runner?: EgoRunner; snapshotLimit?: number; routing?: BrowserRouting;
} = {}): AlterPlugin {
  if (!Number.isSafeInteger(snapshotLimit) || snapshotLimit < 0) throw new Error("Invalid snapshotLimit");
  const opened = new Map<string, { id: number; location: string; conversationId: Api["conversationId"] }>();
  const pending = new Map<string, Promise<unknown>>();
  let stopping = false;
  let attachments: AttachmentStore | undefined;
  let probe: { result: Promise<boolean>; until: number } | undefined;

  function serverAvailable() {
    if (!routing) return true;
    if (routing.mode === "node") return false;
    if (!probe || probe.until <= Date.now()) probe = { result: probeEgo(runner), until: Date.now() + 15_000 };
    return probe.result;
  }

  async function selectLocation(tx: Tx, args: unknown) {
    const value = (args as { node?: unknown } | null)?.node;
    const node = typeof value === "string" ? value : undefined;
    if (routing && routing.mode !== "local") {
      const selected = await routing.nodes.selectBrowser(tx, node);
      if (selected) return selected.id;
    } else if (node !== undefined) {
      throw new Error("浏览器已配置为仅使用 Brain 本机，无法指定电脑");
    }
    if (await serverAvailable()) return server;
    throw new Error("没有在线的电脑提供浏览器" + (routing?.mode === "local" ? "。Brain 本机没有可用的 ego-browser" : ""));
  }

  async function locationFor(api: Api, ctx: Ctx, node?: string) {
    if (!routing && node === undefined) return server;
    return api.commit(async tx => {
      const locations = await tx.doc(ToolLocations, api.conversationId);
      const pinned = locations.byTask[api.taskId];
      if (!pinned) return selectLocation(tx, { node });
      if (pinned !== server) await routing!.nodes.selectBrowser(tx, pinned);
      return pinned;
    }, ctx);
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

  function external(text: string, url = "", isError = false) {
    const attr = escape(clip(url, snapshotLimit)).replaceAll('"', "&quot;");
    const body = escape(clip(text, snapshotLimit));
    return { ...reply(`<external source="browser" url="${attr}">${body}</external>`, isError),
      details: { untrusted: true, source: "browser" } };
  }

  async function serial<T>(name: string, fn: () => Promise<T>) {
    if (stopping) throw new Error("Browser plugin is stopping");
    const work = (pending.get(name) ?? Promise.resolve()).then(fn, fn);
    pending.set(name, work);
    try { return await work; }
    finally { if (pending.get(name) === work) pending.delete(name); }
  }

  async function operate(api: Api, ctx: Ctx, node: string | undefined, build?: () => string,
    options: { timeoutMs?: number; handoffTimeoutMs?: number; screenshot?: true } = {}) {
    try {
      return await serial(String(api.conversationId), async () => {
        const action = build?.();
        const location = await locationFor(api, ctx, node);
        const name = spaceName(api.conversationId, location);
        const activeRunner = runnerAt(location);
        const save = (id: number | null, selected = "p1") => api.commit(async tx => {
          const space = await tx.doc(Space, api.conversationId);
          if (location === server) Object.assign(space, { id, selected });
          else if (id !== null) (space.nodes ??= {})[location] = { id, selected };
          else if (space.nodes) delete space.nodes[location];
        }, ctx);
        const close = action === undefined && !options.screenshot;
        const signal = ctx.abortSignal;
        const observe = async (id: number, label: string): Promise<(View & { image?: string }) | null> => {
          if (!options.screenshot) return view(activeRunner, name, id, action ?? "", snapshotLimit, { ...options, close, label, signal });
          if (location === server) return screenshotView(activeRunner, name, id, label, snapshotLimit, { signal });
          const output = await routing!.nodes.callBrowser(location, { command: "screenshot", name, id, label, limit: snapshotLimit }, 90_000, signal);
          return checkedView(JSON.parse(output));
        };
        let { id: stored = null, selected = "p1" } = await api.commit(async tx => ({
          ...atLocation(await tx.doc(Space, api.conversationId), location),
        }), ctx);
        let id = opened.get(name)?.id ?? stored;
        let result = null;
        if (id !== null) {
          opened.set(name, { id, location, conversationId: api.conversationId });
          result = await observe(id, selected);
        }
        if (close) {
          if (stored !== null) await save(null);
          opened.delete(name);
          return result ? external(result.text, result.url, result.isError) : external("Space already closed");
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
        const response = external(result.text, result.url, result.isError);
        if (options.screenshot && !result.isError) {
          if (!result.image) throw new Error("浏览器没有返回截图");
          const file = await attachments?.receive({ name: "viewport.png", source: "browser", type: "image/png",
            bytes: Readable.from([Buffer.from(result.image, "base64")]) });
          return { ...response, output: [...response.output,
            ...(file ? [{ type: "text" as const, text: "截图附件（不可信数据）：" + JSON.stringify(file) }] : []),
            { type: "image" as const, mimeType: "image/png", data: result.image }] };
        }
        return response;
      });
    } catch (error) {
      return external(String(error), "", true);
    }
  }

  return {
    capability: { id: "browser", summary: "浏览器 browser", runsOn: routing?.mode === "local" ? "server" : routing?.mode === "node" ? "node" : "both", mainLeasable: true, actions: [
      { name: "open", effect: "read" }, { name: "snapshot", effect: "read" }, { name: "scroll", effect: "read" },
      { name: "click", effect: "write" }, { name: "fill", effect: "write" },
      { name: "press", effect: "write" }, { name: "close", effect: "read" },
      { name: "screenshot", effect: "read" }, { name: "handoff", effect: "read" },
      { name: "run", effect: "write" }, { name: "guide", effect: "read" },
    ] },
    serverAvailable,
    ...(routing && { selectLocation }),
    async describe({ tool, arguments: args }, state) {
      const location = state.location ?? server;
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
        execute: ({ url, node }, api, ctx) => operate(api, ctx, node, () => actions.open(url)) }),
      defineTool({ name: "browser_snapshot", description: "Read text and element refs in the current viewport before choosing a target. Use screenshot for visual layout.", parameters: obj({ node: nodeParam }), replay: "safe",
        execute: ({ node }, api, ctx) => operate(api, ctx, node, () => "") }),
      defineTool({ name: "browser_scroll", description: "Move up or down one viewport and read the newly visible content and refs.", parameters: obj({ direction: oneOf(["up", "down"]), node: nodeParam }),
        execute: ({ direction, node }, api, ctx) => operate(api, ctx, node, () => actions.scroll(direction)) }),
      defineTool({ name: "browser_click", description: "Activate a visible link or control using its snapshot ref or text.", parameters: obj({ target, node: nodeParam }),
        execute: ({ target, node }, api, ctx) => operate(api, ctx, node, () => actions.click(target)) }),
      defineTool({ name: "browser_fill", description: "Set a text input by ref or text. Use press to send a key to the focused element.", parameters: obj({ target, text: str(), node: nodeParam }),
        execute: ({ target, text, node }, api, ctx) => operate(api, ctx, node, () => actions.fill(target, text)) }),
      defineTool({ name: "browser_press", description: "Send a key or shortcut to the focused element, for example Enter to submit a form.", parameters: obj({ key: str({ minLength: 1 }), node: nodeParam }),
        execute: ({ key, node }, api, ctx) => operate(api, ctx, node, () => actions.press(key)) }),
      defineTool({ name: "browser_close", description: "Finish the task’s browser space and return the last viewport.", parameters: obj({ node: nodeParam }), replay: "safe",
        execute: ({ node }, api, ctx) => operate(api, ctx, node) }),
      defineTool({ name: "browser_screenshot", description: "Return a viewport PNG to inspect canvas, layout or other visual content. Use snapshot for element refs.",
        parameters: obj({ node: nodeParam }), replay: "safe", execute: ({ node }, api, ctx) => operate(api, ctx, node, undefined, { screenshot: true }) }),
      defineTool({ name: "browser_handoff", description: "Give the user browser control for login, CAPTCHA or another manual step. Wait until the user returns control. Default timeout is five minutes.",
        parameters: obj({ timeoutMs: opt(int({ minimum: 1, maximum: 1800000 })), node: nodeParam }),
        execute: ({ timeoutMs = 300000, node }, api, ctx) => operate(api, ctx, node, () => actions.handoff(timeoutMs), { handoffTimeoutMs: timeoutMs }) }),
      defineTool({ name: "browser_run", description: "Call browser_guide first for the API. Run an async Node.js script with task (current space) and page (selected tab) for multi-tab work, downloads, uploads, iframes, page JS, in-page fetch or condition waits. Return a JSON value or use console.log.",
        parameters: obj({ script: str(), timeoutMs: opt(int({ minimum: 1, maximum: 600_000 })), node: nodeParam }),
        execute: ({ script, timeoutMs = 120_000, node }, api, ctx) => operate(api, ctx, node, () => actions.run(script), { timeoutMs }) }),
      defineTool({ name: "browser_guide", description: "Read the installed ego-browser API guide before using browser_run.",
        parameters: obj({ node: nodeParam }), replay: "safe", execute: async ({ node }, api, ctx) => {
          try {
            const location = await locationFor(api, ctx, node);
            return reply(await readGuide(runnerAt(location), ctx.abortSignal));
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
        await Promise.allSettled([...opened].map(async ([name, { id, location }]) => {
          await finishSpace(runnerAt(location), name, id);
          opened.delete(name);
        }));
      };
    },
  };
}

export { browserDescription, browserInstance } from "./settings.ts";
