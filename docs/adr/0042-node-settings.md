# ADR-0042 节点详情与「本机」设置

- 状态：已接受
- 日期：2026-12-10
- 取代：[ADR-0029](0029-node-hosted-adapters.md)
- 关联：[ADR-0026](0026-gateway-and-nodes.md)、[ADR-0031](0031-nodes-as-capability-hosts.md)、[ADR-0041](0041-android-node.md)

## 背景

安卓节点（ADR-0041）把连接状态、保活检查、哈工大插件开关和断开配对都做在原生界面里。Mac 节点的开机自启、崩溃后重启和可访问的文件夹则在网页节点详情里，只在桌面 App 里打开时能改。

同一台设备的设置分散在原生页、节点页和能力页，新增一个节点插件就要在原生界面再写一遍。

## 决策

### 按使用设备划分设置

- **节点详情**可从网页与其他节点访问，显示状态、24 小时在线率、最近断线、提供的能力、编程代理模型、浏览器、插件状态和授权目录。这里可改设备名、移除授权目录或移除节点。
- **设置 → 本机**只在该设备自己的 App 内出现。安卓放后台保活、权限、vivo 开关、启用哈工大插件和清空本地记录。Mac 放原生选择器添加文件夹、开机自启与后台运行、本机 Brain 和更新。
- **能力 → 来源**管理 Brain 是否接收哈工大新消息用于分诊，每台设备由 `/api/sources` 中对应的「哈工大新消息（设备名）」控制。
- 扩大目录或系统权限需要在设备上操作。移除目录、停用能力和移除节点可从其他设备操作。接管已有会话前，用户须在该设备授权会话目录。

### 节点上报设置项（协议 v1 增量）

节点用一份通用描述上报自己的设置，网页按描述渲染，不为每种节点、每个插件写专用界面。

```ts
type NodeSettings = { groups: SettingGroup[] };
type SettingGroup = {
  id: string; title: string; hint?: string;
  scope?: "anywhere" | "device";
  pluginId?: string;          // 所属节点插件的本地 ID，对应 plugins[].id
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

`scope` 描述整组设置的摆放位置。`anywhere` 放在节点详情，`device` 放在「本机」。旧节点省略时，Brain 按 `anywhere` 返回。Brain 从旧快照中移除已退役的远程添加目录和新消息分诊控件。Android 的 `connection`、`device` 为 `anywhere`，`keepalive`、`plugin.hit` 为 `device`。桌面节点的 `workspace` 与 `harness` 为 `anywhere`，其中 `workspace` 只上报现有目录及移除动作。插件状态另外随节点插件清单上报，节点详情可直接显示。

设备的 WebView 复用相同的设置 API，故 `scope` 只用于摆放。动作的 `local: true` 仍由 Brain 拒绝转发，设备通过原生桥处理。

文案由节点按用户语言给出（安卓按系统语言，简繁两套）；网页不翻译节点上报的文字。

### 设备上才能做的事：页面里的原生桥

root 修复、打开 vivo 或系统设置页只能在设备上执行。

- 安卓 WebView 只对已配对服务器的源注入 `window.AlterNode = { nodeId, run(item, action) → Promise<string | null> }`（返回错误文案或 null）。其他源、跳转后的外部页面拿不到。
- 网页在这台节点的 App 里打开时（`AlterNode.nodeId` 等于卡片的节点 id），`local` 动作显示为按钮并经桥执行；在别处只显示状态和「在 {设备名} 的 Alter App 里处理」。
- Mac 通过已有的 Electron 桥（`window.alterDesktop`）在本机选择并保存目录。

### 原生界面收窄

安卓原生界面只留：

- **配对页**。
- **保底诊断页**：连不上 Brain（离线超过 15 秒或 WebView 加载失败）时自动出现，显示错误原因、断线记录、重试和重新配对。

在线时顶栏胶囊打开网页的「设置 → 本机」。

### 节点工具与适配器

MCP 或 CLI 的通用包装由运行 Brain 的一侧通过 [ADR-0023](0023-adapters.md) 接入；需要设备能力的封装由节点插件提供。按节点配置适配器会把工具拆成每台设备一套，因此移除节点适配器的配置、运行和远程管理。编译进节点的插件通过 `hello.plugins` 和 `plugins.state` 上报能力。

## 后果

- Brain 保留最后一份设置上报以供离线查看。
- 旧桌面节点配置中的 `adapters` 字段可继续读取，节点忽略该字段。
- Brain 先升级时可继续识别旧安卓节点上报的原生插件。

## 如何验证

- 在普通浏览器查看安卓节点的状态并改名，在该设备的 App 打开「本机」，核对保活、哈工大插件开关和本地记录。
- 在 Mac 用本机选择器添加目录，再从节点详情移除它。尝试从网页接管目录未授权的会话，确认提示在本机授权。
- 切换「能力 → 来源」中对应设备的开关，核对停用时的消息不会进入 Brain 分诊，重新启用后新消息可以送达。
