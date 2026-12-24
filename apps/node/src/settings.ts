import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { parseBrowserSelection, type HarnessId, type NodeSettings, type SettingGroup, type SettingItem, type SettingsChange } from "@alter/node-protocol";
import { loadRunConfig, lock, saveConfig, type Config } from "./config.ts";
import { overrideValue, settingMap, type ExecutorPlugin, type ExecutorRegistry, type ExecutorSetting } from "./executor-plugin.ts";
import { executors } from "./executors.ts";
import { installPython, pythonMirror, pythonStatus, removePython, setPythonMirror } from "./python.ts";
import { setUvMirror, uvMirror } from "./uv.ts";

const rootId = (root: string) => "workspace.root." + createHash("sha256").update(root).digest("hex");
const clip = (value: string, limit = 500) => value.length > limit ? value.slice(0, limit - 1) + "…" : value;

export function sameSettingsPeer(a: Config, b: Config) {
  return a.token === b.token && a.nodeId === b.nodeId && a.server === b.server;
}

export function settingsKey(config: Config) {
  return JSON.stringify([config.roots, config.browser?.backend, config.browser?.browser, config.models, config.paths]);
}

const harnessSettingId = (id: string, field: ExecutorSetting["field"]) => `harness.${id}.${field}`;

function harnessSetting(registry: ExecutorRegistry, item: string) {
  const match = /^harness\.([a-z0-9-]+)\.(model|path)$/.exec(item);
  if (!match) return;
  const plugin = registry.get(match[1]!);
  const setting = plugin?.settings.find(setting => setting.field === match[2]);
  if (plugin && setting) return { id: plugin.id, setting, map: settingMap[setting.field] };
}

export function inventorySettingChanged(registry: ExecutorRegistry, item: string, before: Config, after: Config) {
  if (!harnessSetting(registry, item)?.setting.refreshInventory) return false;
  const modelPlugins = Array.from(registry.values()).filter(plugin => plugin.settings.some(setting => setting.field === "model" && setting.refreshInventory));
  const inventoryKey = (config: Config) => JSON.stringify([config.paths ?? {}, ...modelPlugins.map(plugin => overrideValue(config.models, plugin.id))]);
  return inventoryKey(before) !== inventoryKey(after);
}

export function describeSettings(config: Config, installed: HarnessId[], secure: boolean, registry = executors, pythonDir?: string): NodeSettings {
  const roots: SettingItem[] = [];
  const uniqueRoots = new Set(config.roots);
  // Reserve two protocol groups and leave room in the socket frame for the other settings.
  let rootBytes = 0;
  for (const root of uniqueRoots) {
    const item: SettingItem = { id: rootId(root), title: clip(root),
      actions: [{ id: "remove", label: "移除", style: "danger", confirm: "移除后，节点将不再通过此目录授权新的任务。继续吗？" }] };
    rootBytes += Buffer.byteLength(JSON.stringify(item));
    if (roots.length === 18 * 40 || rootBytes > 900 * 1024) break;
    roots.push(item);
  }
  const groups: SettingGroup[] = [];
  for (let i = 0; i < Math.max(roots.length, 1); i += 40) {
    const count = groups.length + 1;
    groups.push({ id: count === 1 ? "workspace" : `workspace.${count}`, title: "允许访问的目录", scope: "anywhere", items: roots.slice(i, i + 40),
      ...(i + 40 >= roots.length && uniqueRoots.size > roots.length && { hint: "其余目录可在节点本机管理。" }) });
  }
  // The browser keeps its own richer section (backend cards, checks, extension token); only folders and agents go here.
  const harnessItem = (plugin: ExecutorPlugin, field: ExecutorSetting["field"]): SettingItem => {
    const model = field === "model", saved = overrideValue(config[settingMap[field]], plugin.id) ?? "";
    const placeholder = model ? "使用代理默认模型" : "自动查找可执行文件";
    const editable = model || secure;
    return { id: harnessSettingId(plugin.id, field), title: `${plugin.name} ${model ? "模型" : "可执行路径"}`,
      ...(!editable || saved.length > 500 ? { detail: clip(saved || placeholder) } : {}),
      ...(editable && { control: { type: "text", value: saved.length > 500 ? "" : saved, placeholder },
        ...(saved && { actions: [{ id: "clear", label: "恢复默认" }] }) }),
    };
  };
  // Only ready or configured executors are listed. An executable path row appears once a path was set.
  const items: SettingItem[] = [];
  for (const plugin of registry.values()) {
    if (!installed.includes(plugin.id) && !plugin.settings.some(({ field }) => overrideValue(config[settingMap[field]], plugin.id))) continue;
    for (const { field } of plugin.settings) {
      if (field === "model" || overrideValue(config.paths, plugin.id)) items.push(harnessItem(plugin, field));
    }
  }
  if (items.length) groups.push({ id: "harness", title: "编程代理", scope: "anywhere", ...(!secure && { hint: "可执行路径需通过 HTTPS 或本机回环连接修改。" }), items });
  if (pythonDir) {
    const python = pythonStatus(pythonDir);
    groups.push({ id: "runtime", title: "运行环境", scope: "device", hint: "供本机 Brain Shell 和节点任务使用。系统 Python 不会被修改。", items: [
      { id: "python.runtime", title: "Python", state: python.installed ? "ok" : python.installing ? "unknown" : python.error ? "error" : "warn", detail: python.detail,
        actions: python.installed
          ? [{ id: "remove", label: "移除", style: "danger", confirm: "移除托管 Python 和其中安装的包？可用的系统 Python 仍可使用。" }]
          : python.installing ? [] : [{ id: "install", label: "安装 Python", style: "primary" }] },
      { id: "python.uvMirror", title: "使用 uv 下载镜像", detail: "国内访问 GitHub 较慢时可用 gh-proxy.com。仅在本机找不到 uv 时生效。",
        control: { type: "toggle", value: uvMirror(pythonDir) } },
      { id: "python.mirror", title: "Python 下载镜像", detail: "可选。用于网络受限地区下载 Python。留空使用 uv 默认源。",
        control: { type: "text", value: pythonMirror(pythonDir), placeholder: "https://…" } },
    ] });
  }
  return { groups };
}

export function applySetting(dir: string, peer: Config, change: SettingsChange,
  browserIds: () => string[], secure: boolean, registry = executors, notify?: () => void) {
  const release = lock(dir, "config");
  try {
    const config = loadRunConfig(dir);
    if (!sameSettingsPeer(config, peer)) throw new Error("节点配对已变更");
    const value = typeof change.value === "string" ? change.value.trim() : undefined;
    if (value?.includes("\0")) throw new Error("设置值包含无效字符");

    if (change.item === "python.runtime" && (change.action === "install" || change.action === "remove")) {
      if (change.action === "install") void installPython(dir, process.env, { notify }).then(notify, () => notify?.());
      else removePython(dir);
      return config;
    } else if (change.item === "python.uvMirror" && typeof change.value === "boolean") {
      setUvMirror(dir, change.value);
      return config;
    } else if (change.item === "python.mirror" && typeof change.value === "string") {
      setPythonMirror(dir, change.value);
      return config;
    } else if (change.item.startsWith("workspace.root.") && change.action === "remove") {
      const roots = config.roots.filter(root => rootId(root) !== change.item);
      if (roots.length === config.roots.length) throw new Error("找不到此目录");
      config.roots = roots;
    } else if (change.item === "browser.selection" && value) {
      const [backend, browser, extra] = value.split(":");
      const selection = extra === undefined ? parseBrowserSelection({ backend, browser }) : undefined;
      if (!selection) throw new Error("请选择 ego、off、existing:<浏览器 ID> 或 profile:<浏览器 ID>");
      if (selection.browser && !browserIds().includes(selection.browser)) throw new Error("所选浏览器在此节点不可用");
      const { extensionToken } = config.browser ?? {};
      config.browser = { ...selection, ...(extensionToken && { extensionToken }) };
    } else {
      const match = harnessSetting(registry, change.item);
      if (!match || (value === undefined && change.action !== "clear")) throw new Error("无效的设置项、动作或值");
      const { id, map: field } = match;
      if (field === "paths") {
        if (!secure) throw new Error("可执行路径需通过 HTTPS 或本机回环连接修改");
        if (value) {
          if (!path.isAbsolute(value)) throw new Error("需要有效的绝对文件路径");
          try {
            accessSync(value, process.platform === "win32" ? constants.F_OK : constants.X_OK);
            if (!statSync(value).isFile()) throw new Error();
          } catch { throw new Error("所选路径不是可执行文件"); }
        }
      }
      const overrides = config[field] ??= {};
      if (value) overrides[id] = value;
      else delete overrides[id];
    }
    saveConfig(dir, config);
    return config;
  } finally { release(); }
}
