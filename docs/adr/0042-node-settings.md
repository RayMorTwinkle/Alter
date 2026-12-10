# ADR-0042 节点设置：设置页的「节点」分类与节点上报的设置项

- 状态：已接受
- 日期：2026-12-10
- 关联：[ADR-0026](0026-gateway-and-nodes.md)、[ADR-0031](0031-nodes-as-capability-hosts.md)、[ADR-0041](0041-android-node.md)

## 背景

安卓节点（ADR-0041）把连接状态、保活检查、哈工大插件开关和断开配对都做在原生界面里。Mac 节点的开机自启、崩溃后重启和可访问的文件夹则在网页节点详情里，只在桌面 App 里打开时能改。

同一台设备的设置分散在原生页、节点页和能力页，新增一个节点插件就要在原生界面再写一遍。

## 决策

### 每个控件只有一个家

- **设置 → 节点**：新分类，每台节点一张卡片，放所有能改的东西：后台保活、节点上的插件（开关、本地记录、清空）、设备名，以及 Mac 的后台运行、文件夹、外部工具、浏览器。
- **节点页**：只回答「现在正不正常」：在线、在线率、断线记录、编程代理、会话。每台节点有「设置」按钮跳到它的卡片。
- **能力 → 节点插件**：「管理」跳到所在节点卡片的插件区。

### 节点上报设置项（协议 v1 增量）

节点用一份通用描述上报自己的设置，网页按描述渲染，不为每种节点、每个插件写专用界面。

```ts
type NodeSettings = { groups: SettingGroup[] };
type SettingGroup = {
  id: string; title: string; hint?: string;
  pluginId?: string;          // 属于某个节点插件时填 catalog 里的插件 id
  items: SettingItem[];
};
type SettingItem = {
  id: string; title: string; titleSmall?: string; detail?: string;
  state?: "ok" | "warn" | "error" | "unknown";
  control?: { type: "toggle"; value: boolean } | { type: "text"; value: string; placeholder?: string };
  actions?: SettingAction[];
};
type SettingAction = {
  id: string; label: string;
  style?: "primary" | "plain" | "danger";
  confirm?: string;            // 有值时先让用户确认
  local?: boolean;             // 只能在这台设备上执行（root、打开系统设置页）
};
```

- 节点 → Brain：`{ type: "settings.state", settings: NodeSettings }`。连接后发一次，内容变化时再发（去抖 1 秒）。
- Brain → 节点：`{ type: "settings.apply", seq, item, value? , action? }`；节点回 `{ type: "settings.result", seq, ok, error? }`，随后发新的 `settings.state`。`local: true` 的动作 Brain 拒绝转发。
- Brain 只在内存里保留每个节点最新的一份，节点离线时网页显示「离线，显示的是最后一次上报」。
- 接口：`GET /api/nodes` 每个节点带 `settings?: NodeSettings` 和 `settingsAt?: number`；`POST /api/nodes/:id/settings` 体为 `{ item, value }` 或 `{ item, action }`，节点 10 秒内不回则返回 504。

文案由节点按用户语言给出（安卓按系统语言，简繁两套）；网页不翻译节点上报的文字。

### 设备上才能做的事：页面里的原生桥

root 修复、打开 vivo 或系统设置页只能在设备上执行。

- 安卓 WebView 只对已配对服务器的源注入 `window.AlterNode = { nodeId, run(item, action) → Promise<string | null> }`（返回错误文案或 null）。其他源、跳转后的外部页面拿不到。
- 网页在这台节点的 App 里打开时（`AlterNode.nodeId` 等于卡片的节点 id），`local` 动作显示为按钮并经桥执行；在别处只显示状态和「在 {设备名} 的 Alter App 里处理」。
- Mac 继续用已有的 Electron 桥（`window.alterDesktop`），设置卡片复用现有组件。

### 原生界面收窄

安卓原生界面只留：

- **配对页**。
- **保底诊断页**：连不上 Brain（离线超过 15 秒或 WebView 加载失败）时自动出现，显示错误原因、断线记录、重试和重新配对。

在线时顶栏胶囊打开网页的 `设置 → 节点 → 这台设备`。

## 后果

- 新增节点插件只需在节点里加一组设置项，网页、能力页自动出现。
- 设置经 Brain 中转，状态比原生界面晚一两秒。
- 网页节点卡片目前同时支持安卓的通用描述与 Mac 的 Electron 桥。

## 后续

Mac 可以改为和安卓一样上报设置项。待办见 [路线图](../roadmap.md#待办)。

## 如何验证

- 配对安卓节点，从节点详情或能力页的插件管理入口打开同一张「设置 → 节点」卡片，修改设备名和哈工大插件开关，确认回执与重新上报的状态一致。
- 分别在普通浏览器和该节点的 App 内查看同一张卡片，验证设备专属动作只在 App 内执行；断开节点后，检查网页保留最后一次上报，App 切换到诊断页。
