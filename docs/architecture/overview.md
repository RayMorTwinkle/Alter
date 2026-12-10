# 架构总览

Alter 分为 hub、Brain 和节点。Web 和各端 App 是用户访问 Brain 的入口。部署方式和默认单用户的设计见 [ADR-0037](../adr/0037-open-source-shape.md)。

```mermaid
flowchart LR
  UI["Web / App"] --> Hub["hub<br/>账号、配对、路由"]
  Hub <-->|"本地转发 / 远程中转"| Brain["Brain<br/>主会话、任务、记忆、巡检"]
  Nodes["节点<br/>执行器、浏览器、设备插件"] <-->|"节点连接经 hub 路由"| Hub
  Brain --> Store[("Brain 数据<br/>会话、账本、记忆、配置")]
  Brain <--> Plugins["Brain 插件"]
```

## 三种角色

| 角色 | 职责 | 运行位置 |
|---|---|---|
| hub（网关） | 管理账号与配对，将页面、SSE 和节点连接路由到所属 Brain；现有网关也提供套餐模型代理 | SM 上的 Docker 服务，或自行部署的服务器 |
| Brain | 运行主会话、保存对话和记忆、管理配置与技能、执行巡检、派单并处理审批 | SM 上的 Docker 服务，或在 Mac App 内运行 |
| 节点 | 上报设备能力，接收工具调用或派给本机执行器的任务，回传结果 | Mac App、Windows 的 `alter-node`、原生 Android App；`alter-node` 也可运行在 Linux 容器中 |

Brain 在本机时，主动连到 hub 建立中转，网页和其他设备仍使用 hub 地址访问它。一个账号在同一时间使用一个 Brain。当前新注册的普通账号不分配云端 Brain，未配对的 Mac App 首次登录时可启用本机 Brain。部署者可在 SM 上运行常开的 Brain。中转与迁移见 [ADR-0033](../adr/0033-local-brain-and-relay.md) 和[网关说明](gateway.md#本地-brain)，容器、端口和回滚见 [SM 部署手册](../../deploy/sm/README.md)。

默认单用户的部署引导和官方试用套餐按 [ADR-0037](../adr/0037-open-source-shape.md) 推进。当前 Brain 可在「设置 → 模型」添加供应商，分别设置主模型和任务模型的回退顺序。详见 [ADR-0038](../adr/0038-model-pool.md)。

## 主会话、任务与主动提醒

主会话接收用户指令，把多步工作派给任务会话。任务可在 Brain 内运行，也可指定由在线节点的执行器接手。Capability Broker 根据工具的副作用、授权范围和用户决定处理能力调用。结果和引用写入任务账本，并回到主会话。参见[派单与租约](../adr/0002-main-session-control-plane-and-leases.md)、[记忆与账本](../adr/0005-memory-and-task-ledger.md)、[审批规则](../adr/0021-permission-loosening.md)和[节点协议](node-protocol.md)。

日程、定时安排、盯梢和巡检可唤醒主会话。消息来源送来的外部记录进入分诊，可形成提醒、摘要或静默记录。参见[对话入口与消息来源](../adr/0003-surface-vs-connector.md)、[唤醒与通知](../adr/0012-main-wakeups-watch-and-notify.md)和[巡检](../adr/0015-check-in.md)。

## 插件与设备

插件按运行位置分为 Brain 插件和节点插件。Brain 插件包括飞书、邮箱、日历、RSS 等。节点插件提供浏览器、设备本机的外部工具、Android 上的哈工大插件等。插件可以注册多种能力，包括主会话工具、任务工具、消息来源和对话渠道。[ADR-0037](../adr/0037-open-source-shape.md) 也将执行器纳入节点插件的注册设计。分类和注册规则见 [ADR-0035](../adr/0035-plugins-by-placement-and-registration.md)，运行位置可在网页「能力」页的[统一插件目录](web-api.md#统一插件目录)查看。

Mac 和 Windows 节点可以接收编码任务。Android 节点通过前台服务提供设备插件，以 WebView 显示对话页。节点管理入口在网页「设置 → 节点」。参见 [ADR-0031](../adr/0031-nodes-as-capability-hosts.md)、[ADR-0041](../adr/0041-android-node.md)和 [ADR-0042](../adr/0042-node-settings.md)。

## 代码模块

| 包 | 职责 |
|---|---|
| [gateway](../../packages/gateway) | hub 入口、账号、配对、Brain 中转和模型代理 |
| [server](../../packages/server) | Brain 的 HTTP、SSE、节点连接与 Web API |
| [core](../../packages/core) | pi-durable 集成、主会话、任务、审批、记忆、巡检和模型池 |
| [web](../../packages/web) | 对话、任务、能力、节点与设置页面 |
| [desktop](../../packages/desktop) | Mac App、节点 helper、桌面更新与本机 Brain 入口 |
| [node](../../packages/node) | 桌面及容器节点、执行器、浏览器和节点转接器 |
| [android](../../packages/android) | Android 节点、后台连接、WebView 和内置设备插件 |
| [node-protocol](../../packages/node-protocol) | Brain 与节点之间的消息类型和协议 |
| [adapters](../../packages/adapters) | MCP、CLI、OpenAPI 工具转接器 |
| [task-workspace](../../packages/task-workspace) | Brain 与节点共用的任务工作区、产物清单和工作区提示 |
| [plugin-sdk](../../packages/plugin-sdk) | 插件能力、工具、事件来源等契约 |
| [plugin-runtime](../../packages/plugin-runtime) | 外部插件加载、执行与生命周期 |
| [plugin-browser](../../packages/plugin-browser) | 浏览器能力及运行后端 |
| [plugin-calendar](../../packages/plugin-calendar) | 本地日历与提醒 |
| [plugin-feishu](../../packages/plugin-feishu) | 飞书对话渠道与用户账号连接 |
| [plugin-mail](../../packages/plugin-mail) | 邮件读写与新邮件来源 |
| [plugin-sources](../../packages/plugin-sources) | RSS 等模板化消息来源 |
| [evals](../../packages/evals) | 离线演示及派单、审批与分诊评测 |
