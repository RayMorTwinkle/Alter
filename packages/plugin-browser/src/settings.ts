import { fileURLToPath } from "node:url";
import type { NativePluginDescription, PluginStatus } from "@alter/core";
import { probeEgo, runEgo } from "./ego.ts";
import { createBrowserPlugin, type BrowserRouting } from "./index.ts";

export const browserDescription: NativePluginDescription = { id: "browser", name: "浏览器",
  provides: { channels: [], capabilities: ["browser"], sources: [] }, settings: [],
  skills: [fileURLToPath(new URL("../skills/browser-setup", import.meta.url))] };

export function browserInstance(runner = runEgo, routing?: BrowserRouting, changed?: () => void | Promise<void>, pollMs = 15_000) {
  const plugin = createBrowserPlugin({ runner, routing });
  const onlineNodes = async () => routing && routing.mode !== "local" ? (await routing.nodes.all()).filter(node => node.online) : [];
  const providesBrowser = (node: Awaited<ReturnType<typeof onlineNodes>>[number]) =>
    node.browser?.backend !== "off" && (node.browser || node.capabilities?.includes("browser"));
  const start = plugin.start;
  if (routing && routing.mode !== "local" && changed && start) plugin.start = async host => {
    const stop = await start(host);
    const off = routing.nodes.subscribeBrowser(changed);
    const timer = routing.mode === "auto"
      ? setInterval(() => void Promise.resolve(changed()).catch(() => {}), pollMs).unref()
      : undefined;
    return async () => { clearInterval(timer); off(); await stop(); };
  };

  let key: string | undefined;
  let registered: typeof plugin | ReturnType<typeof plugin.forInventory> = plugin;
  return { plugin,
    async refreshTools() {
      if (!routing || routing.mode === "local") return plugin;
      const online = await onlineNodes();
      const nodes = online.filter(providesBrowser);
      const existing = nodes.filter(node => node.browser?.backend === "existing");
      const hasOff = online.some(node => node.browser?.backend === "off");
      const ego = !existing.length && !hasOff || nodes.some(node => node.browser?.backend !== "existing" && node.capabilities?.includes("browser")) ||
        await plugin.serverAvailable!();
      const reports = existing.flatMap(node => node.browser?.tools ?? []);
      const next = JSON.stringify([ego, reports]);
      if (next !== key) {
        key = next;
        registered = ego && !reports.length ? plugin : plugin.forInventory(ego, reports);
      }
      return registered;
    },
    async status(): Promise<PluginStatus> {
      const nodes = (await onlineNodes()).filter(providesBrowser);
      const brain = routing ? await plugin.serverAvailable!() : await probeEgo(runner);
      const ego = brain || nodes.some(node => node.browser?.backend !== "existing" && node.capabilities?.includes("browser"));
      const existing = nodes.filter(node => node.browser?.backend === "existing");
      if (existing.length) {
        const checks = existing.flatMap(node => (node.browser?.checks ?? []).map(check => existing.length === 1 && !ego ? check :
          { ...check, id: node.id + ":" + check.id, label: node.name + " · " + check.label }));
        if (ego) checks.unshift({ id: "ego", label: "ego-browser 可用", ok: true });
        const ready = ego || existing.some(node => node.browser?.checks.every(check => check.ok));
        return { state: ready ? "ok" : "needs-config", checks,
          ...(!ready && { detail: checks.find(check => !check.ok)?.detail }) };
      }
      return { state: ego ? "ok" : "error", ...(!ego && { detail: routing?.mode === "node" ? "没有在线的电脑提供浏览器" :
        "无法连接 ego-browser，请检查安装和运行状态。" }),
        checks: [{ id: "ego", label: "ego-browser 可用", ok: ego }] };
    },
  };
}
