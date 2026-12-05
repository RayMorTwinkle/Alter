import type { PluginDescription, PluginStatus } from "@alter/core";
import { probeEgo, runEgo } from "./ego.ts";
import { createBrowserPlugin, type BrowserRouting } from "./index.ts";

export const browserDescription: PluginDescription = { id: "browser", name: "浏览器",
  provides: { channels: [], capabilities: ["browser"], sources: [] }, settings: [] };

export function browserInstance(runner = runEgo, routing?: BrowserRouting) {
  const plugin = createBrowserPlugin({ runner, routing });
  return { plugin,
    async status(): Promise<PluginStatus> {
      const online = routing && routing.mode !== "local" ?
        (await routing.nodes.all()).filter(node => node.online && node.capabilities?.includes("browser")) : [];
      const ok = online.length > 0 || (routing ? await plugin.serverAvailable!() : await probeEgo(runner));
      return { state: ok ? "ok" : "error", ...(!ok && { detail: routing?.mode === "node" ? "没有在线的电脑提供浏览器" :
        "无法连接 ego-browser，请检查安装和运行状态。" }),
        checks: [{ id: "ego", label: "ego-browser 可用", ok }] };
    },
  };
}
