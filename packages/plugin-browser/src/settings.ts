import { fileURLToPath } from "node:url";
import type { NativePluginDescription, PluginStatus } from "@alter/core";
import { browserDisplayName, isPlaywrightBackend } from "@alter/node-protocol";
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
      const playwright = nodes.filter(node => isPlaywrightBackend(node.browser?.backend));
      const hasOff = online.some(node => node.browser?.backend === "off");
      const ego = !playwright.length && !hasOff || nodes.some(node => !isPlaywrightBackend(node.browser?.backend) && node.capabilities?.includes("browser")) ||
        await plugin.serverAvailable!();
      const reports = playwright.flatMap(node => node.browser?.tools ?? []);
      const next = JSON.stringify([ego, reports]);
      if (next !== key) {
        key = next;
        registered = ego && !reports.length ? plugin : plugin.forInventory(ego, reports);
      }
      return registered;
    },
    async status(): Promise<PluginStatus> {
      const online = await onlineNodes();
      if (online.length) {
        const reports = online.map(node => {
          const state = node.browser;
          const legacyEgo = !state && node.capabilities?.includes("browser");
          const backend = state?.backend ?? (legacyEgo ? "ego" : undefined);
          const browser = isPlaywrightBackend(backend) ? (state?.browser ? browserDisplayName(state.browser) : "现有浏览器") : "ego-browser";
          const mode = backend === "existing" ? "Playwright (" + browser + ")" :
            backend === "profile" ? browser + " 独立配置" :
            backend === "ego" ? browser : backend === "off" ? "已关闭" : "未配置";
          const enabled = isPlaywrightBackend(backend) || backend === "ego";
          const failed = state?.checks.find(check => !check.ok);
          const ok = enabled && (state ? state.available && !failed : !!legacyEgo);
          const issue = enabled && !ok ? failed?.detail ?? failed?.label ?? "浏览器尚未就绪，请检查这台电脑的浏览器设置" : undefined;
          const check = { id: node.id, label: node.name + " · " + mode, ok, ...(issue && { detail: issue }) };
          return { check, enabled, detail: ok ? node.name + " 上用 " + (backend === "profile" ? mode : browser) : issue && node.name + "：" + issue };
        });
        const checks = reports.map(report => report.check);
        const ready = reports.filter(report => report.check.ok);
        if (ready.length) return { state: "ok", detail: ready.map(report => report.detail).join("；"), checks };
        return { state: "needs-config", detail: reports.find(report => report.enabled)?.detail ??
          "还没有电脑启用浏览器，在下方选择方式", checks };
      }
      if (routing?.mode === "node") return { state: "error", detail: "没有在线的电脑提供浏览器", checks: [] };
      const ego = routing ? await plugin.serverAvailable!() : await probeEgo(runner);
      return { state: ego ? "ok" : "error", detail: ego ? "Brain 上用 ego-browser" : "无法连接 ego-browser，请检查安装和运行状态。",
        checks: [{ id: "ego", label: "Brain · ego-browser", ok: ego }] };
    },
  };
}
