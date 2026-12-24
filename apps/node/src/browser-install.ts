import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { killTree, spawnTree } from "./spawn.ts";

export const playwrightVersion = "0.0.86";

export function playwrightEntry(dir: string) {
  const folder = path.join(dir, "tools", "playwright-mcp", "node_modules", "@playwright", "mcp");
  const entry = path.join(folder, "cli.js");
  try {
    if (existsSync(entry) && JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")).version === playwrightVersion) return entry;
  } catch { /* Missing or incomplete installation. */ }
}

export async function installPlaywright(dir: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const prefix = path.join(dir, "tools", "playwright-mcp");
  const bundledNpm = process.env.ALTER_NODE_NPM_CLI;
  if (bundledNpm && !existsSync(bundledNpm)) throw new Error("找不到安装用的内置 npm，请重新安装 Alter。");
  mkdirSync(prefix, { recursive: true, mode: 0o700 });
  const args = ["install", "--prefix", prefix, "--prefer-offline", "--no-update-notifier", "--no-audit", "--no-fund", "--ignore-scripts", "--save-exact", "@playwright/mcp@" + playwrightVersion];
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH ?? process.env.Path].filter(Boolean).join(path.delimiter),
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", ...(bundledNpm && { ELECTRON_RUN_AS_NODE: "1" }) };
  delete env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  const child = spawnTree(bundledNpm ? process.execPath : "npm", bundledNpm ? [bundledNpm, ...args] : args, prefix, env, "ignore");
  await new Promise<void>((resolve, reject) => {
    const abort = () => { void killTree(child).catch(() => {}); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("无法启动 npm，请检查节点的 Node.js 和 npm。"));
    });
    child.once("close", code => {
      signal.removeEventListener("abort", abort);
      if (code === 0 && playwrightEntry(dir)) resolve();
      else reject(new Error("安装 @playwright/mcp 失败（退出码 " + code + "），请检查节点的 npm 和网络。"));
    });
  });
}
