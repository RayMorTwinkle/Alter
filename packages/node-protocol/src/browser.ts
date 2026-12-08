export const existingBrowserChannels = ["chrome", "chrome-beta", "chrome-dev", "chrome-canary", "msedge", "msedge-beta", "msedge-dev", "msedge-canary"] as const;
export type ExistingBrowser = string;
export const browserIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export function isExistingBrowser(value: unknown): value is ExistingBrowser {
  return typeof value === "string" && value.length <= 64 && browserIdPattern.test(value);
}

export type BrowserConfig = { extensionToken?: string } &
  ({ backend: "ego"; browser?: ExistingBrowser } | { backend: "existing"; browser: ExistingBrowser });
export type BrowserManagement =
  | { action: "detect" | "install" | "use_ego" }
  | { action: "use_existing"; browser: ExistingBrowser }
  | { action: "open_extension"; browser?: ExistingBrowser };
export function isExtensionToken(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,4096}$/.test(value);
}

export type BrowserConfigUpdate = { action: "configure"; extensionToken: string | null } &
  ({ backend: "ego"; browser?: never } | { backend: "existing"; browser: ExistingBrowser });
export type BrowserRequest = BrowserManagement | BrowserConfigUpdate;
export type BrowserCheck = { id: string; label: string; ok: boolean; detail?: string };
export type BrowserToolReport = { name: string; description: string; inputSchema: Record<string, unknown>; effect: "read" | "write" };
export type BrowserState = {
  backend: BrowserConfig["backend"]; browser?: ExistingBrowser; revision: string;
  available: boolean; checks: BrowserCheck[]; tools: BrowserToolReport[];
};
export type DetectedBrowser = { id: string; name: string; path: string; supported: boolean; reason?: string };
export type BrowserDetection = {
  backend: BrowserConfig["backend"]; browser?: ExistingBrowser; extensionTokenSet: boolean; recommended: BrowserConfig["backend"];
  browsers: DetectedBrowser[];
  egoAvailable: boolean; playwrightInstalled: boolean; playwrightVersion: string;
  checks: BrowserCheck[]; extensionUrl: string; nextSteps: string[]; message?: string;
};

export const browserToolName = (name: string) => name.startsWith("browser_") ? name : "browser_" + name;
export const validBrowserToolName = (name: string) =>
  /^[A-Za-z0-9_-]{1,64}$/.test(browserToolName(name)) && browserToolName(name) !== "browser_setup";

export function parseBrowserManagement(value: unknown): BrowserManagement | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { action, browser } = value as Record<string, unknown>;
  if (action === "use_existing") {
    if (isExistingBrowser(browser)) return { action, browser };
  } else if (action === "open_extension") {
    if (browser === undefined || isExistingBrowser(browser)) return { action, ...(browser !== undefined && { browser }) };
  } else if (browser === undefined && (action === "detect" || action === "install" || action === "use_ego")) return { action };
}

export function parseBrowserRequest(value: unknown): BrowserRequest | undefined {
  const management = parseBrowserManagement(value);
  if (management) return management;
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { action, backend, browser, extensionToken } = value as Record<string, unknown>;
  if (action !== "configure" || (extensionToken !== null && !isExtensionToken(extensionToken))) return;
  if (backend === "ego" && browser === undefined) return { action, backend, extensionToken };
  if (backend === "existing" && isExistingBrowser(browser)) return { action, backend, browser, extensionToken };
}
