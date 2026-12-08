import { fileURLToPath } from "node:url";
import type { NativePluginDescription, PluginStatus } from "@alter/core";
import { probeEgo, runEgo } from "./ego.ts";
import { createBrowserPlugin, type BrowserRouting } from "./index.ts";

export const browserDescription: NativePluginDescription = { id: "browser", name: "浏览器",
  provides: { channels: [], capabilities: ["browser"], sources: [] }, settings: [],
  skills: [fileURLToPath(new URL("../skills/browser-setup", import.meta.url))] };

export function browserInstance(runner = runEgo, routing?: BrowserRouting, changed?: () => void, pollMs = 15_000) {
  const plugin = createBrowserPlugin({ runner, routing });
  const browserNodes = async () => routing && routing.mode !== "local" ?
    (await routing.nodes.all()).filter(node => node.online && node.capabilities?.includes("browser")) : [];
  // Status depends on which computers are online, which the plugin hears nothing about; poll so the card follows them.
  const start = plugin.start;
  if (routing && routing.mode !== "local" && changed && start) plugin.start = async host => {
    const stop = await start(host);
    let last = (await browserNodes()).map(node => node.id).join();
    const timer = setInterval(() => void browserNodes().then(nodes => {
      const next = nodes.map(node => node.id).join();
      if (next !== last) { last = next; changed(); }
    }, () => {}), pollMs);
    timer.unref?.();
    return async () => { clearInterval(timer); await stop?.(); };
  };
  return { plugin,
    async status(): Promise<PluginStatus> {
      const online = await browserNodes();
      const ok = online.length > 0 || (routing ? await plugin.serverAvailable!() : await probeEgo(runner));
      return { state: ok ? "ok" : "error", ...(!ok && { detail: routing?.mode === "node" ? "没有在线的电脑提供浏览器" :
        "无法连接 ego-browser，请检查安装和运行状态。" }),
        checks: [{ id: "ego", label: "ego-browser 可用", ok }] };
    },
  };
}
