# ADR-0045 架构收敛：单主 Brain、通用插件与通知总线、清晰包边界

- 状态：已接受
- 日期：2026-12-13
- 关联：[ADR-0035](0035-plugins-by-placement-and-registration.md)、[ADR-0037](0037-open-source-shape.md)、[ADR-0040](0040-capabilities-as-commands.md)、[ADR-0044](0044-phone-plugin.md)

## 背景

Alter 在连续迭代中演化为覆盖 Hub、Brain、桌面与安卓节点的分布式个人智能体，但随着功能快速叠加，代码层积累了四类结构债务：

1. **跨包穿透**：`gateway`、`desktop`、`server`、`web` 存在 30 余处跨包 `../../` 相对路径导入内部源码，公共网络校验（`publicAddress`）在多处重复实现。
2. **单主与多用户职责混杂**：Brain 内部仍保留大量面向早期共享宿主的 `ALTER_ROLE=user`、`role-policy`、`restrictedCapabilities` 与技能文件按角色隐藏逻辑，与「Brain 只服务单一主人、Hub 才处理多账号」的定位冲突。
3. **历史兼容包袱堆积**：存在大量早期版本的兼容路径（`legacyMemory`、`legacy-plugin-options`、`nativeAdapters`、`tainted` / `task-full` / `guess` 迁移代码）。
4. **核心模块耦合与特判渗透**：`NodeHub`、`node-sources` 和 `server.ts` 中硬编码了电话等垂直插件逻辑；Brain 侧插件分散在内置管理器、订阅源、自写插件与适配器多套实现中，靠 ID 前缀分流；`main.ts`、`broker.ts`、`server.ts` 承担过多混合职责。

## 决策

1. **坚持五项产品与架构原则**：
   - **主会话折中定位**：默认把多步、耗时、可并行或产出长的工作派给子代理任务；简单、急用或需要即时对话上下文的事情可直接通过工具或命令快速完成。
   - **主动性与跨设备中枢并重**：两者同为 Alter 核心能力，重构保持两者完整可用。
   - **万物皆插件**：Brain 侧与节点侧统一走通用插件注册、通用 RPC 调用与通用通知总线，垂直能力（如电话、浏览器、未来的微信/QQ）不再直接侵入核心调度器。
   - **Brain 单主**：只有项目主人一个用户，不再区分受限实例。
   - **历史兼容断舍离**：清除早期开发阶段的一次性数据与接口兼容补丁。

2. **强制包边界与公共基础能力**：
   - 将公网地址校验与绑定解析的 HTTP 客户端抽入 `@alter/core/net`（`packages/core/src/net.ts`），供 `plugin-runtime`、`server`、`gateway` 共享。
   - 在 `@alter/core`、`@alter/server`、`@alter/node` 中声明显式 `package.json` `exports`，消除 `packages/*/src` 内全部跨包 `../../` 穿透导入。

3. **通用插件注册机制与通用节点通知/RPC 总线**：
   - **Brain 插件注册表**：在 `packages/server/src/plugin-registry.ts` 引入统一 `PluginProvider` 契约与 `createPluginRegistry`，内置插件、订阅源、适配器（MCP/CLI/HTTP）、外部自写插件与节点目录均作为等价提供者注册，不再依赖前缀分流。
   - **节点插件通用 RPC**：`NodePlugins.invokeTool` 与 `NodeHub.invokePluginTool` 提供跨插件统一调用能力，`NodePluginToolReport.explicitApproval` 允许插件声明逐次审批，直调必须由工具在 `directCallers` 中声明来源（`user` 为网页点击，`adapter` 为有独立校验的服务端适配器），并提供 `inputSchema`。结果含 `output` 和已核验节点、插件归属的 `attachmentIds`；电话查询/操作抽离至独立适配模块 `packages/core/src/node-phone.ts`，服务端 `/api/nodes/*` 路由抽离至 `packages/server/src/node-routes.ts` 并提供通用端点 `POST /api/nodes/:id/plugins/:pluginId/tools/:toolName`。
   - **通用原生通知与声明式动作总线**：`NativeNotification` 支持 `source`、`nodeId` 与声明式 `actions`（每个动作指向节点插件工具 `{ nodeId, pluginId, tool, args }`）；`Notification` 支持 `nativePush`、`expiredTitle`、`nodeId`、`actions`，`selectNativeNotifications` / `expireOngoingNotifications` 通用处理任意插件发出的持续性/定时过期原生通知；`NodeSourceHandlerRegistry`（`packages/core/src/node-source-handlers.ts`）替代 `node-sources.ts` 中的硬编码插件判断；服务端 `/api/events?native=1` 发出 `event: native`（同时兼容 `?phone=1` 的 `event: phone`），桌面浮窗（`createNoticePopup` / `listenNativeNotifications`）和 Web 横幅/弹窗（`NoticeBanner` / `NoticePopup`）对任意带声明式动作的持续通知自动渲染按钮并经通用节点插件 RPC 执行。
   - **核心能力命令行化（ADR-0040 第二阶段）**：在 `packages/core/src/commands.ts` 新增 `createPluginCommand` 工厂，支持 `read` / `write` / `irreversible` 全效果链路及 Unicode 未加引号参数；将 `cal`（日历）、`mail`（邮件）、`feishu`（飞书）、`memory`（记忆）、`schedule`（定时）统一暴露为 `brain_bash` 可调用命令，主会话只通过命令调用这些能力，取消对应租用和直接工具入口。任务仍用原生工具。

4. **核心大模块与前端大文件拆解**：
   - `broker.ts` 拆为持久化状态与决策层 `broker-state.ts` + 审批流编排层 `broker.ts`。仅可信内置注册可豁免内部控制审批。重启保留有效用户卡片，终止过期或不可处理的请求并唤醒等待方。
   - `main.ts` 抽离 LIFO 生命周期容器 `lifecycle.ts` 与主会话提示装配 `main-prompt.ts`。
   - `server.ts` 抽离事件流与背压管理 `sse.ts` 和节点路由 `node-routes.ts`。
   - `nodes.ts` 拆离 `node-browser-hub.ts`（浏览器协调）、`node-sessions-hub.ts`（会话/设置 RPC）与 `node-selection.ts`（执行器选择与状态拼装），主协调器缩减至约 430 行。
   - `tasks.ts` 拆离后台任务执行与结案模块 `task-worker.ts`。
   - `packages/web` 将 `strings.ts`（1501 行）拆为 `strings-hant.ts` / `strings-hans.ts` + 薄聚合入口，`Mesh.tsx` 拆离物理布局引擎 `mesh-layout.ts`，`Capabilities.tsx` 拆离通用插件表单与工具列表组件 `PluginControls.tsx`。
   - `packages/core/src/index.ts` 按领域分组导出，明确内核边界。
   - `packages/node` 放宽 macOS 下 `dsh` Node 版本探针超时与并发测试 worker 上限，消除并发场景偶发超时。

## 备选方案

- **维持现有兼容层、仅增量叠加新插件**：新增微信/QQ/录音等插件会继续膨胀 `NodeHub` 与 `server.ts`，维护成本加速失控。
- **一次性搬迁全部 85 个 `core/src` 文件到深层子目录**：会产生大量测试导入路径噪音而未解决真正的耦合问题，因此优先拆分职责、立住包边界与通用抽象。

## 后果

- `packages/*/src` 跨包 `../../` 相对导入归零，依赖关系由 `package.json` `exports` 严格约束。
- Brain 代码不再包含多用户受限分支与旧版迁移补丁，权限和启动路径更清晰。
- 后续接入微信、QQ、通话录音或新的桌面/手机能力时，只需实现插件提供者 / 节点来源处理器 / 原生通知元数据，无需修改核心协议和 `NodeHub`。
- 代价：依赖早期未迁移数据库（旧 `memory` 表、`guess` 列、`tainted` / `task-full` 字段）的极旧实例不再支持原地自动迁移；单人自用与新部署不受影响。

## 如何验证

- 全仓 17 个 TypeScript 包 `pnpm typecheck` 零错误。
- `grep -rn 'from "\.\./\.\./' packages/*/src` 返回空。
- `packages/web` 与 `packages/desktop` 生产构建通过，`pnpm demo` 通过，各包测试通过且覆盖新增的 `PluginRegistry`、`NodeSourceHandlerRegistry` 与通用原生通知选择逻辑。
