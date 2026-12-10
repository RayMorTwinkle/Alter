export const existingBrowserChannels = ["chrome", "chrome-beta", "chrome-dev", "chrome-canary", "msedge", "msedge-beta", "msedge-dev", "msedge-canary"] as const;
export type ExistingBrowser = string;
const browserDisplayNames: Readonly<Record<string, string>> = {
  chrome: "Google Chrome", "chrome-beta": "Google Chrome Beta", "chrome-dev": "Google Chrome Dev", "chrome-canary": "Google Chrome Canary",
  msedge: "Microsoft Edge", "msedge-beta": "Microsoft Edge Beta", "msedge-dev": "Microsoft Edge Dev", "msedge-canary": "Microsoft Edge Canary",
  brave: "Brave Browser", arc: "Arc", vivaldi: "Vivaldi", opera: "Opera", chromium: "Chromium", dia: "Dia",
  "ego-lite": "ego lite", firefox: "Firefox", safari: "Safari",
};
export function browserDisplayName(id: ExistingBrowser) {
  return Object.hasOwn(browserDisplayNames, id) ? browserDisplayNames[id]! : id;
}
export const browserIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export function isExistingBrowser(value: unknown): value is ExistingBrowser {
  return typeof value === "string" && value.length <= 64 && browserIdPattern.test(value);
}

export function isPlaywrightBackend(backend: unknown): backend is "existing" | "profile" {
  return backend === "existing" || backend === "profile";
}

export type BrowserSelection =
  | { backend: "ego" | "off"; browser?: never }
  | { backend: "existing"; browser: ExistingBrowser }
  | { backend: "profile"; browser: ExistingBrowser };
export type BrowserConfig = { extensionToken?: string } &
  (BrowserSelection | { backend: "ego"; browser?: ExistingBrowser });
export function parseBrowserSelection(value: unknown): BrowserSelection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => key !== "backend" && key !== "browser")) return;
  const { backend, browser } = value as Record<string, unknown>;
  if ((backend === "ego" || backend === "off") && browser === undefined) return { backend };
  if (isPlaywrightBackend(backend) && isExistingBrowser(browser)) return { backend, browser };
}
export type BrowserManagement =
  | { action: "detect" | "install" | "use_ego" | "use_off" }
  | { action: "use_existing"; browser: ExistingBrowser }
  | { action: "use_profile"; browser: ExistingBrowser }
  | { action: "open_extension"; browser?: ExistingBrowser };
export function isExtensionToken(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,4096}$/.test(value);
}

export type BrowserConfigUpdate = { action: "configure"; extensionToken: string | null } & BrowserSelection;
export type BrowserOverride = { action: "set_override"; selection: BrowserSelection | null; extensionToken?: string | null };
export type BrowserRequest = BrowserManagement | BrowserConfigUpdate | BrowserOverride;
export function browserSelection(request: BrowserRequest): BrowserSelection | undefined {
  if (request.action === "configure") return parseBrowserSelection({ backend: request.backend, browser: request.browser });
  if (request.action === "use_existing") return { backend: "existing", browser: request.browser };
  if (request.action === "use_profile") return { backend: "profile", browser: request.browser };
  if (request.action === "use_ego" || request.action === "use_off") return { backend: request.action === "use_ego" ? "ego" : "off" };
}
export type BrowserCheck = { id: string; label: string; ok: boolean; detail?: string };
export type BrowserToolReport = { name: string; description: string; inputSchema: Record<string, unknown>; effect: "read" | "write" };
export type BrowserState = {
  backend: BrowserConfig["backend"]; browser?: ExistingBrowser; revision: string;
  available: boolean; override?: boolean; checks: BrowserCheck[]; tools: BrowserToolReport[];
};
export type DetectedBrowser = { id: string; name: string; path: string; supported: boolean; reason?: string };
export type BrowserDetection = {
  backend: BrowserConfig["backend"]; browser?: ExistingBrowser; extensionTokenSet: boolean; recommended: "existing" | "ego";
  browsers: DetectedBrowser[];
  egoAvailable: boolean; playwrightInstalled: boolean; playwrightVersion: string;
  checks: BrowserCheck[]; extensionUrl: string; nextSteps: string[]; message?: string;
};

export const browserToolName = (name: string) => name.startsWith("browser_") ? name : "browser_" + name;
const playwrightReads = new Set(["browser_snapshot", "browser_take_screenshot", "browser_find", "browser_console_messages",
  "browser_network_requests", "browser_network_request", "browser_wait_for"]);
export function playwrightToolEffect(name: string, fallback: BrowserToolReport["effect"], args?: unknown): BrowserToolReport["effect"] {
  const tool = browserToolName(name);
  if (tool === "browser_tabs") return (args as { action?: string } | undefined)?.action === "list" ? "read" : "write";
  return playwrightReads.has(tool) ? "read" : fallback;
}
export const validBrowserToolName = (name: string) =>
  /^[A-Za-z0-9_-]{1,64}$/.test(browserToolName(name)) && browserToolName(name) !== "browser_setup";

export function parseBrowserManagement(value: unknown): BrowserManagement | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { action, browser } = value as Record<string, unknown>;
  if (action === "use_existing" || action === "use_profile") {
    if (isExistingBrowser(browser)) return { action, browser };
  } else if (action === "open_extension") {
    if (browser === undefined || isExistingBrowser(browser)) return { action, ...(browser !== undefined && { browser }) };
  } else if (browser === undefined && (action === "detect" || action === "install" || action === "use_ego" || action === "use_off")) return { action };
}

export function parseBrowserRequest(value: unknown): BrowserRequest | undefined {
  const management = parseBrowserManagement(value);
  if (management) return management;
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { action, backend, browser, extensionToken, selection } = value as Record<string, unknown>;
  if (action === "set_override") {
    const parsed = selection === null ? null : parseBrowserSelection(selection);
    if (parsed !== undefined && (extensionToken === undefined || extensionToken === null || isExtensionToken(extensionToken)))
      return { action, selection: parsed, ...(extensionToken !== undefined && { extensionToken }) };
  }
  if (action !== "configure" || (extensionToken !== null && !isExtensionToken(extensionToken))) return;
  const parsed = parseBrowserSelection({ backend, browser });
  if (parsed) return { action, ...parsed, extensionToken };
}
