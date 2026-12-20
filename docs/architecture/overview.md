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

Brain 在本机时，主动连到 hub 建立中转，网页和其他设备仍使用 hub 地址访问它。一个账号在同一时间使用一个 Brain。当前新注册的普通账号不分配云端 Brain，未配对的 Mac App 首次登录时可启用本机 Brain。部署者可在 SM 上运行常开的 Brain。中转与迁移见 [ADR-0033](../adr/0033-local-brain-and-relay.md) 和[网关说明](hub.md#本地-brain)，容器、端口和回滚见 [SM 部署手册](../../deploy/sm/README.md)。

默认单用户的部署引导和官方试用套餐按 [ADR-0037](../adr/0037-open-source-shape.md) 推进。当前 Brain 可在「设置 → 模型」添加供应商，分别设置主模型和任务模型的回退顺序。详见 [ADR-0038](../adr/0038-model-pool.md)。

## 主会话、任务与主动提醒

主会话接收用户指令，把多步工作派给任务会话。任务可在 Brain 内运行，也可指定由在线节点的执行器接手。Capability Broker 根据工具的副作用、授权范围和用户决定处理能力调用。结果和引用写入任务账本，并回到主会话。参见[派单与租约](../adr/0002-main-session-control-plane-and-leases.md)、[记忆与账本](../adr/0005-memory-and-task-ledger.md)、[审批规则](../adr/0021-permission-loosening.md)和[节点协议](node-protocol.md)。

日程、定时安排、盯梢和巡检可唤醒主会话。消息来源送来的外部记录进入分诊，可形成提醒、摘要或静默记录。参见[对话入口与消息来源](../adr/0003-surface-vs-connector.md)、[唤醒与通知](../adr/0012-main-wakeups-watch-and-notify.md)和[巡检](../adr/0015-check-in.md)。

## 插件与设备

插件按运行位置分为 Brain 插件和节点插件，统一通过 `PluginProvider` 注册表（[plugin-registry.ts](../../apps/brain/src/plugin-registry.ts)）和节点能力总线接入。Brain 插件包括飞书、邮箱、日历、RSS、外部自写插件与 MCP/CLI/HTTP 适配器。节点插件提供浏览器、设备本机的外部工具、Android 上的电话短信与哈工大插件等，并通过通用节点工具 RPC（`invokePluginTool`）、通用来源处理器注册表（`NodeSourceHandlerRegistry`）和通用原生通知总线（`nativePush` / `ongoing`）与 Brain 协作。Brain 始终只服务单一主人，多账号与套餐隔离完全留在 hub 层。详见 [ADR-0035](../adr/0035-plugins-by-placement-and-registration.md)、[ADR-0037](../adr/0037-open-source-shape.md) 和 [ADR-0045](../adr/0045-architecture-convergence.md)，运行位置可在网页「能力」页的[统一插件目录](web-api.md#统一插件目录)查看。

Mac 和 Windows 节点可以接收编码任务。Android 节点通过前台服务提供设备插件，以 WebView 显示对话页。节点管理入口在网页「设置 → 节点」。参见 [ADR-0031](../adr/0031-nodes-as-capability-hosts.md)、[ADR-0041](../adr/0041-android-node.md)和 [ADR-0042](../adr/0042-node-settings.md)。

## 数据保留与增长

Brain 启动时执行保留策略，常驻期间每 24 小时再执行一次。默认保留 90 天的热历史，调试 trace 仍按 14 天清理。SQLite 归档在各自存储事务中完成。现有 Brain 备份包含这些 SQLite 数据和插件日志归档。[任务账本](../adr/0005-memory-and-task-ledger.md) · [模型用量](../adr/0038-model-pool.md#用量恢复) · [邮件恢复](../adr/0007-mail-connector-on-libraries.md#长期运行与恢复)

以下按单实例的生产表结构估算。假定每天 10 个后台任务、40 次主会话唤醒、160 次模型尝试（含回退和分诊）、40 个外部事件。表中数量是按这些假设换算的逻辑记录量。

| 数据 | 每日增量假设 | 一年增量与保留规则 |
| --- | ---: | --- |
| Alter 任务索引、账本 | 10 条任务、12 条结果或审批记录 | 3,650 条任务及 4,380 条账本记录。终态任务按 UTC 月压缩归档。活跃和待审批任务留在热索引。账本保留可分页的原偏移。 |
| 审计、审批评审、唤醒及租约 | 50 条审计、5 条评审、40 次唤醒、10 条租约 | 约 38,000 条。过期历史按月压缩，Web 历史、统计和任务续接仍可查。活跃租约与未结审批保留。 |
| Brain 用量 | 160 条尝试 | 58,400 条，热表约 14,400 条。终态记录超过 90 天移入 `usage_archive`。使用真实表结构写入 1,600 条合成记录并归档，扣除 SQLite 空闲页后约 445 B/条，按此估算约 25 MiB/年。 |
| 调试 trace、内容及关联 | 160 条 trace，每条假设引用 25 段输入 | 14 天约 2,240 条 trace 和 56,000 条输入引用，另有工具结果。内容按哈希去重，过期或无引用内容删除。实际体积随正文、附件和模型上下文变化。 |
| 外部事件、通知、去重 | 40 个事件，通常各有通知及去重回执 | 约 14,600 个事件来源回执。产品事件缓冲区及通知各保留 500 条，已处理事件超过 90 天可清理，待分诊队列与去重回执保留。邮件原文仍通过 IMAP 查询。 |
| 日历、记忆及变更 | 2 个日历项目、4 次记忆编辑 | 约 730 个日历项目及 1,460 条记忆变更。超过 90 天的已结束或已删除日历、已被替代的记忆和旧变更移入各库的归档表。日历按日期查询、记忆按 ID 读取和撤销仍可用。活跃记忆与 FTS 索引随保留的用户内容增长。 |
| 插件运行审计 | 80 次网络、授权、日志等操作 | 约 29,200 行。活动日志最早记录达到 90 天时，整段移入本机 gzip 归档。 |
| pi-durable 会话条目、任务、提交和文档 | 400 条 transcript/运行时条目、200 个耐久任务、55 次提交，另有文档版本和回执 | 约 146,000 条 entries、73,000 条 tasks、20,000 条 submissions。以 entry 平均 2 KiB 计，单该表约 285 MiB/年。分叉、续接、模型上下文、恢复与回执查重依赖这些记录，保留在 `main.sqlite`。 |

归档减小常用索引和文档的工作集，归档历史仍占磁盘。SQLite 删除释放的页供后续写入使用。历史会话条目、每事件查重、每工具操作回执、节点送达标记、回访账本、定时安排的删除标记和工作区附件也会按活动量累积。它们当前跟随恢复或产品生命周期。网关 `modelUsage` 按账号、模型、来源、月汇总，`quotaUsage` 按套餐周期累计，会话及配对码按网关已有到期逻辑清理。模型账单、服务商及节点执行器的原始会话独立于 Brain 归档。

### 外部操作回执

| 操作 | 成功发生在本地确认前时的处理 |
| --- | --- |
| 邮件发送、回复、转发、附件投递 | 启动及每日按 Message-ID 对账并处理 Sent 副本。无 Sent 证据的 SMTP 意图保持未知。 |
| 邮件草稿和日历新建 | 草稿重放先按 Message-ID 查询 Drafts。日历新建重放复用事件 ID，从 SQLite 取回事件。 |
| 飞书用户发消息 | 同次调用在去重窗口内复用 UUID。已确认消息直接返回 ID。参见[飞书 ADR](../adr/0009-feishu-surface-and-connector.md)。 |
| 飞书机器人通知与卡片、文件、用户回复 | 卡片已使用确定性 UUID，通知已有本地预留。远端成功、本地确认缺失时，通知状态、附件消息和回复仍需查聊天记录。OAuth 刷新令牌已在远端轮换而本地未保存时，需要重新连接。 |
| IMAP 移动与标志更新、浏览器交互、MCP/HTTP/CLI 与节点插件的任意写入 | 远端操作和可核对的对象因能力而异。目前沿用各工具的重放策略。IMAP 移动可查询源与目标文件夹。节点任务已有序号和终态 ACK，原生执行器、站点和通用插件内的写入仍需各自提供幂等键或查询。 |
| 网关代理上游计费 | Brain 记录本地已知的尝试。hub 仍使用按期汇总，跨进程的实际扣费需要上游账单和稳定请求标识。 |

## 代码模块

### 应用

| 包 | 职责 |
|---|---|
| [hub](../../apps/hub) | Hub 入口、账号、配对、Brain 中转和模型代理 |
| [brain](../../apps/brain) | Brain 的 HTTP、SSE、节点连接与 Web API |
| [web](../../apps/web) | 对话、任务、能力、节点与设置页面 |
| [desktop](../../apps/desktop) | Mac App、节点 helper、桌面更新与本机 Brain 入口 |
| [node](../../apps/node) | 桌面及容器节点、执行器和浏览器 |
| [android](../../apps/android) | Android 节点、后台连接、WebView 和内置设备插件 |

### 基础库

| 包 | 职责 |
|---|---|
| [core](../../packages/core) | pi-durable 集成、主会话、任务、审批、记忆、巡检和模型池 |
| [node-protocol](../../packages/node-protocol) | Brain 与节点之间的消息类型和协议 |
| [adapters](../../packages/adapters) | MCP、CLI、OpenAPI 工具转接器 |
| [task-workspace](../../packages/task-workspace) | Brain 与节点共用的任务工作区、产物清单和工作区提示 |
| [plugin-sdk](../../packages/plugin-sdk) | 插件能力、工具、事件来源等契约 |
| [plugin-runtime](../../packages/plugin-runtime) | 外部插件加载、执行与生命周期 |

### 插件

| 包 | 职责 |
|---|---|
| [browser](../../plugins/browser) | 浏览器能力及运行后端 |
| [calendar](../../plugins/calendar) | 本地日历与提醒 |
| [feishu](../../plugins/feishu) | 飞书对话渠道与用户账号连接 |
| [mail](../../plugins/mail) | 邮件读写与新邮件来源 |
| [phone](../../plugins/phone) | Android 电话和短信能力 |
| [sources](../../plugins/sources) | RSS 等模板化消息来源 |

### 评测

| 包 | 职责 |
|---|---|
| [evals](../../evals) | 离线演示及派单、审批与分诊评测 |
