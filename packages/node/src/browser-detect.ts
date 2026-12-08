import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DetectedBrowser } from "@alter/node-protocol";
import { resolveCommand } from "./spawn.ts";

type BrowserLocation = Pick<DetectedBrowser, "id" | "name" | "path">;
export type BrowserExecutable = BrowserLocation & { supported: true; executable: string };
export type BrowserInstallation = BrowserExecutable | BrowserLocation & { supported: false; reason: string };

const browsers = [
  ["chrome", "Google Chrome", ["Google/Chrome/Application/chrome.exe"], "google-chrome"],
  ["chrome-beta", "Google Chrome Beta", ["Google/Chrome Beta/Application/chrome.exe"], "google-chrome-beta"],
  ["chrome-dev", "Google Chrome Dev", ["Google/Chrome Dev/Application/chrome.exe"], "google-chrome-unstable"],
  ["chrome-canary", "Google Chrome Canary", ["Google/Chrome SxS/Application/chrome.exe"], null],
  ["msedge", "Microsoft Edge", ["Microsoft/Edge/Application/msedge.exe"], "microsoft-edge"],
  ["msedge-beta", "Microsoft Edge Beta", ["Microsoft/Edge Beta/Application/msedge.exe"], "microsoft-edge-beta"],
  ["msedge-dev", "Microsoft Edge Dev", ["Microsoft/Edge Dev/Application/msedge.exe"], "microsoft-edge-dev"],
  ["msedge-canary", "Microsoft Edge Canary", ["Microsoft/Edge SxS/Application/msedge.exe"], null],
  ["brave", "Brave Browser", ["BraveSoftware/Brave-Browser/Application/brave.exe"], "brave-browser"],
  ["arc", "Arc", ["Programs/Arc/Arc.exe", "Arc/Arc.exe", "Microsoft/WindowsApps/Arc.exe",
    "Microsoft/WindowsApps/TheBrowserCompany.Arc_ttt1ap7aakyb4/Arc.exe"], null],
  ["vivaldi", "Vivaldi", ["Vivaldi/Application/vivaldi.exe", "Programs/Vivaldi/Application/vivaldi.exe"], "vivaldi"],
  ["opera", "Opera", ["Opera/opera.exe", "Opera/launcher.exe", "Programs/Opera/opera.exe", "Programs/Opera/launcher.exe"], "opera"],
  ["chromium", "Chromium", ["Chromium/Application/chrome.exe", "Chromium/chrome.exe"], "chromium"],
  ["dia", "Dia", ["Programs/Dia/Dia.exe", "Dia/Dia.exe", "Microsoft/WindowsApps/Dia.exe", "Microsoft/WindowsApps/TheBrowserCompany.Dia_ttt1ap7aakyb4/Dia.exe"], null],
  ["ego-lite", "ego lite", ["Programs/ego lite/ego lite.exe", "ego lite/ego lite.exe"], null],
  ["firefox", "Firefox", ["Mozilla Firefox/firefox.exe"], "firefox"],
  ["safari", "Safari", ["Safari/Safari.exe"], null],
] as const;

const unsupported: Record<string, string> = {
  firefox: "Firefox 使用 Gecko，无法连接 Chromium 版 Playwright Extension。",
  safari: "Safari 使用 WebKit，无法连接 Chromium 版 Playwright Extension。",
};

export function detectBrowsers(platform = process.platform, home = homedir(), env = process.env,
  exists: (file: string) => boolean = existsSync, list: (dir: string) => string[] = readdirSync): BrowserInstallation[] {
  const applications = ["/Applications", path.posix.join(home, "Applications")];
  const programs = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA ?? path.win32.join(home, "AppData", "Local")]
    .filter((dir): dir is string => !!dir && path.win32.isAbsolute(dir));
  const packages = platform === "win32" ? programs.flatMap(dir => {
    const root = path.win32.join(dir, "WindowsApps");
    try {
      return list(root).filter(name => /^TheBrowserCompany\.(Arc|Dia)_[\w.-]+$/i.test(name))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true })).map(name => ({ root, name }));
    } catch { return []; } // Windows may only permit access through the per-user launch aliases.
  }) : [];
  return browsers.flatMap(([id, name, windows, linux]): BrowserInstallation[] => {
    if (platform === "darwin") {
      const dirs = id === "safari" ? [...applications, "/System/Applications"] : applications;
      const apps = dirs.map(dir => path.posix.join(dir, name + ".app")).filter(exists);
      const reason = unsupported[id];
      if (reason) return apps[0] ? [{ id, name, path: apps[0], supported: false, reason }] : [];
      for (const app of apps) {
        const executable = path.posix.join(app, "Contents", "MacOS", name);
        if (exists(executable)) return [{ id, name, path: app, supported: true, executable }];
      }
      return apps[0] ? [{ id, name, path: apps[0], supported: false, reason: "找不到应用程序的浏览器可执行文件。" }] : [];
    }
    const packaged = packages.filter(({ name }) => name.toLowerCase().startsWith("thebrowsercompany." + id + "_"))
      .map(({ root, name: folder }) => path.win32.join(root, folder, name + ".exe"));
    const executable = platform === "win32" ? [...programs.flatMap(dir => windows.map(file => path.win32.join(dir, file))), ...packaged].find(exists)
      : linux ? resolveCommand(linux, env) : undefined;
    if (!executable) return [];
    const reason = unsupported[id];
    return reason ? [{ id, name, path: executable, supported: false, reason }]
      : [{ id, name, path: executable, supported: true, executable }];
  });
}
