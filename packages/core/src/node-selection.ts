import type { BrowserState, HarnessId } from "@alter/node-protocol";
import { harnessPriority, type NodeRunner } from "./node-state.ts";
import type { TaskRecord } from "./state.ts";

export type SelectableNode = {
  id: string;
  name: string;
  online: boolean;
  cloud?: boolean;
  lastSeen: number | null;
  roots: string[];
  capabilities?: string[];
  browser?: BrowserState;
  harnesses: {
    id: HarnessId; state: string; available: boolean;
    reason?: string; detail?: string; version?: string; models?: string[]; model?: string; sessions?: boolean;
  }[];
  plugins?: { name: string; enabled: boolean; state: string; tools: { name: string; effect?: string }[] }[];
};

export function findNode<T extends { id: string; name: string; online: boolean }>(nodes: T[], target: string) {
  // Re-pairing can leave an offline record with the same name.
  return nodes.find(node => node.id === target) ?? nodes.find(node => node.name === target && node.online) ??
    nodes.find(node => node.name === target);
}

export function hasNoHarnesses(node: Pick<SelectableNode, "harnesses">) {
  return node.harnesses.every(h => h.state === "missing");
}

export function pluginInventory(node: Pick<SelectableNode, "plugins">) {
  return node.plugins?.map(({ name, tools, enabled, state }) => ({
    name,
    tools: tools.map(tool => tool.name),
    ...((!enabled || state !== "ok") && { state: enabled ? state : "off" }),
  }));
}

export function callablePlugins(node: Pick<SelectableNode, "plugins">) {
  return (node.plugins ?? []).filter(plugin => plugin.enabled && plugin.state === "ok")
    .map(({ name, tools }) => ({ name, tools: tools.filter(tool => tool.effect !== undefined).map(tool => tool.name) }))
    .filter(plugin => plugin.tools.length);
}

export function unavailableRunnerMessage(node: SelectableNode, leasing: boolean, harness?: HarnessId) {
  const none = node.lastSeen !== null && hasNoHarnesses(node);
  const reason = harness ? `${node.name} 没有 ${harness}${none ? "（这台没有编程代理）" : ""}`
    : `${node.name} 没有${none ? "" : "可用的"}编程代理`;
  const plugins = callablePlugins(node);
  if (!plugins.length) return reason;
  const action = leasing ? "用 enable_tool 启用" : "在 Alter 任务中使用";
  return reason + "。它有插件：" + plugins.map(({ name, tools }) => `${name}（${tools.join("、")}）`).join("、") +
    (node.online ? "，" : "，节点当前离线，上线后可") + action;
}

export const usageWindow = 30 * 24 * 60 * 60 * 1000;
type Use = { count: number; recent: number };

function compareUse(a: Use | undefined, b: Use | undefined) {
  return (b?.count ?? 0) - (a?.count ?? 0) || (b?.recent ?? 0) - (a?.recent ?? 0);
}

function usage<K>(tasks: TaskRecord[], keyFor: (runner: NodeRunner) => K | undefined) {
  const byKey = new Map<K, Use>();
  for (const task of tasks) {
    const key = task.runner && keyFor(task.runner);
    if (key === undefined) continue;
    const previous = byKey.get(key);
    byKey.set(key, { count: (previous?.count ?? 0) + 1, recent: Math.max(previous?.recent ?? 0, task.createdAt) });
  }
  return byKey;
}

export function mostUsedNode<T extends { id: string; name: string }>(nodes: T[], tasks: TaskRecord[]) {
  const byNode = usage(tasks, runner => runner.node);
  return nodes.toSorted((a, b) => compareUse(byNode.get(a.id), byNode.get(b.id)) || a.name.localeCompare(b.name, "zh-CN"))[0];
}

export function selectNodeRunner(
  nodes: SelectableNode[],
  history: TaskRecord[],
  leasing: boolean,
  requested: Partial<Pick<NodeRunner, "node" | "harness" | "session">>,
): { runner: NodeRunner } | { error: string } {
  const eligible = (node: SelectableNode) => node.harnesses.some(h => h.state === "ready" && (!requested.harness || h.id === requested.harness));
  const needsSetup = (candidates: SelectableNode[]) => {
    for (const candidate of candidates) {
      const h = candidate.harnesses.find(h => h.id === requested.harness && h.state === "needs_setup");
      if (h) return candidate.name + " 的 " + h.id + " 需要配置：" + (h.reason ?? h.detail ?? "请先完成登录和模型配置");
    }
  };
  let node: SelectableNode | undefined;
  let reason: string;
  if (requested.node) {
    node = findNode(nodes, requested.node);
    if (!node) return { error: "找不到电脑 " + requested.node };
    reason = "按指定电脑选择";
  } else {
    const computers = nodes.filter(n => !n.cloud);
    const online = computers.filter(n => n.online && n.harnesses.length > 0);
    node = mostUsedNode(online.filter(eligible), history);
    reason = "按最常用在线电脑选择";
    if (!node && online.length) return { error: needsSetup(online) ?? (requested.harness
      ? "没有在线的电脑提供 " + requested.harness : "没有在线的电脑提供可用的编程代理") };
    if (!node) {
      node = mostUsedNode(nodes.filter(n => n.cloud && n.online && eligible(n)), history);
      reason = computers.some(n => n.online) ? "落到云端节点（在线个人节点未提供编程代理）" : "落到云端节点（你的电脑都不在线）";
    }
    if (!node) {
      const cloud = nodes.filter(n => n.cloud && n.online);
      node = mostUsedNode(computers.filter(eligible), history);
      if (!node) return { error: needsSetup([...cloud, ...computers]) ?? (cloud.length
        ? "在线云端节点没有可用的" + (requested.harness ? " " + requested.harness : "编程代理")
        : computers.length ? "没有电脑提供可用的" + (requested.harness ? " " + requested.harness : "编程代理")
        : "还没有连接任何电脑，无法派到电脑上；可以不带 runner 在 Alter 里做") };
      reason = "按最常用离线电脑选择";
    }
  }
  const byHarness = usage(history, runner => runner.node === node!.id && runner.picked === "explicit" ? runner.harness : undefined);
  const harness = requested.harness ?? node.harnesses.filter(h => h.state === "ready").map(h => h.id)
    .sort((a, b) => compareUse(byHarness.get(a), byHarness.get(b)) || harnessPriority(a) - harnessPriority(b))[0];
  // An explicitly addressed node can queue a task before its first inventory arrives.
  const awaitingInventory = !node.online && node.lastSeen === null && !!requested.node && !!requested.harness;
  if (!harness || (!eligible(node) && !awaitingInventory)) {
    return { error: needsSetup([node]) ?? unavailableRunnerMessage(node, leasing, requested.harness) };
  }
  return {
    runner: {
      node: node.id, harness, reason, picked: requested.harness ? "explicit" : "auto",
      ...(requested.session && { session: requested.session }),
    },
  };
}

export function buildNodesPrompt(nodes: SelectableNode[], leasing: boolean) {
  if (!nodes.length) return "";
  const inventory = nodes.map(n => ({
    name: n.name, online: n.online, ...(n.cloud && { cloud: true }),
    harnesses: n.harnesses.filter(h => h.available).map(h => ({ id: h.id, sessions: !!h.sessions })),
    roots: n.roots, plugins: pluginInventory(n),
  }));
  return "\n我的电脑（节点资料）" + JSON.stringify(inventory) + "。" +
    (leasing && nodes.some(n => n.plugins?.length) ? "使用节点插件时，用 enable_tool 启用，capability 填工具名或能力目录中的 ID。" : "") +
    "需要写代码、改文件或使用节点上的编程代理时，可以用 dispatch_task 的 runner 派单。自动选择时只有电脑都离线才会用云端节点；回执里的位置和理由应告知用户。派给离线电脑的任务会排队；结束后报告自动送回，不用轮询 task_status。" +
    "sessions 表示支持已有会话，dsh 是 DeepSeek Harness，pi 是内置 pi。用户要求接着在 opencode、dsh 等代理里的对话做时，先用 node_sessions 找到对应会话，再将 sessionId 填入 dispatch_task 的 runner.session；这时 brief 会原样发进那个会话，要写成用户本人在原界面里会说的话，不要写“继续这个对话、向它提问”之类的转述。新任务默认开启新会话。";
}

export function buildNodesStatus(nodes: SelectableNode[], leasing: boolean) {
  return nodes.map(node => ({
    id: node.id, name: node.name, online: node.online, cloud: !!node.cloud,
    harnesses: node.harnesses.map(({ id, state, reason, detail, version, models, model }) => ({
      id, state, reason: reason ?? detail, version, models, model,
    })),
    ...(node.lastSeen !== null && hasNoHarnesses(node) && { reason: "这台没有编程代理" }),
    plugins: pluginInventory(node),
    ...(leasing && node.online && callablePlugins(node).length && { pluginHint: "用 enable_tool 启用插件工具" }),
  }));
}
