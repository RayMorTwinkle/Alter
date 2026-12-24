import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { BrowserExecutable } from "./browser-detect.ts";

export function browserPageCommand(browser: BrowserExecutable, url: string, platform = process.platform) {
  return platform === "darwin" ? { command: "/usr/bin/open", args: ["-a", browser.path, url], detached: false }
    : { command: browser.executable, args: [url], detached: true };
}

export async function openBrowserPage(browser: BrowserExecutable, url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const { command, args, detached } = browserPageCommand(browser, url);
  if (!detached) {
    await promisify(execFile)(command, args, { signal });
    return;
  }
  // A GUI browser can survive the node and can stay open indefinitely.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
