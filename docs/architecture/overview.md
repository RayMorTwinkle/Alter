# 架构总览

> 版本 v0（2026-11-22，设计阶段）。架构图随版本演进，旧版本保留在 git 历史中。

```mermaid
flowchart TB
  subgraph Surfaces["Surface（指令入口）"]
    Web["Web（主入口）"]
    FeishuBot["飞书机器人"]
    Future["以后：RayVoice / 听记"]
  end

  subgraph Main["主会话 Orchestrator"]
    CP["控制面工具<br/>dispatch_task · task_status<br/>answer_permission_request · reply_user"]
    Mem["记忆工具"]
    Lease["租用工具<br/>enable_tool（30 轮滑动窗口）"]
  end

  subgraph Tasks["任务（子代理）"]
    T1["fork 模式：带主会话上下文"]
    T2["fresh 模式：只带任务说明"]
  end

  Broker["Capability Broker<br/>按副作用分级授权 · 审计 · 密钥注入"]

  subgraph Plugins["插件"]
    Email["邮箱"]
    Browser["浏览器"]
    Feishu["飞书 Connector"]
    IM["微信 / QQ / WeLink"]
    Cal["日程"]
    Shell["shell / 文件"]
  end

  Store[("SQLite<br/>会话 · 任务 · 记忆 · 账本")]
  Bus["事件总线 + 调度器<br/>新消息 · 定时 · 日程"]
  Inbox["收件箱（不可信数据）"]

  Surfaces -->|指令| Main
  Main -->|派遣| Tasks
  Main --> Lease --> Broker
  Tasks --> Broker --> Plugins
  Tasks -->|"finish(summary, refs)"| Store
  Main <--> Store
  Plugins -->|Connector 收到的消息| Inbox --> Bus
  Bus -->|定时唤醒 / 事件摘要| Main
```

## 模块与对应 ADR

| 模块 | 职责 | ADR |
|---|---|---|
| 运行时 | 基于 pi-durable 的会话、任务、持久化 | [0001](../adr/0001-build-on-pi-durable.md) |
| 主会话 | 唯一对话入口，派任务，租用高频工具 | [0002](../adr/0002-main-session-control-plane-and-leases.md) |
| Surface / Connector | 区分指令与数据 | [0003](../adr/0003-surface-vs-connector.md) |
| Capability Broker | 统一能力清单与三档权限 | [0004](../adr/0004-capabilities-and-permission-tiers.md) |
| 节点 | 运行电脑上的编程代理、浏览器和节点转接器 | [0031](../adr/0031-nodes-as-capability-hosts.md) |
| 记忆 | 分层记忆与强制任务账本 | [0005](../adr/0005-memory-and-task-ledger.md) |

能力声明用 `runsOn` 指定执行位置，默认为 `server`，也可用 `node` 或 `both`。目录记录 Brain 是否可用以及在线节点 ID，主会话提示显示对应电脑名称。每种能力沿用一套工具和原有租约，节点上下线更新可用位置。已启用的能力没有执行位置时，调用返回明确错误。节点转接器仍按其各自的配置注册和收回工具。

插件按 Brain 或节点的运行位置展示，并列出已注册的主会话工具、任务工具、消息来源和渠道。网页通过 [统一插件目录](web-api.md#统一插件目录239) 读取这些信息。CLI 转接器对每个命令注册一个工具，Broker 可以按实参中的子命令判断效果，逐工具覆写优先。GitHub 新预设使用运行位置的 `gh`。参见 [ADR-0035](../adr/0035-plugins-by-placement-and-registration.md)。

`dispatch_task` 省略 `runner` 时在 Brain 执行 Alter 任务，传 `runner: {}` 时自动选择节点和代理。浏览器通过同一套工具访问本机或在线节点，Broker 在 Brain 审批，批准的调用绑定到选定位置。参见[节点协议](node-protocol.md)。

## 部署形态

本地部署在 Mac 上用 launchd 运行网关与管理员 Brain。SM 部署用一个容器运行网关与管理员 Brain，监督脚本分别重启异常退出的进程，普通用户实例仍由网关按需启动。公网只经过网关，网关通过容器内回环访问管理员 Brain。

云端节点用同一镜像单独运行，通过网关连接所属账号，持有独立的节点状态和工作目录。用户电脑全部离线时，自动派单可交给在线的云端节点。SM 上的浏览器能力由在线的用户电脑提供。参见 [SM 部署手册](../../deploy/sm/README.md)。

## 主动功能（设计中）

| 类别 | 例子 |
|---|---|
| 目标驱动 | 用户最近要考试 → 搜往年题 |
| 收件分诊 | 邮箱、微信、GitHub 通知里有没有重要的事 |
| 动态监看 | 关注的仓库、黑客松、话题有无更新 |
| 时间驱动 | 日程提醒，截止日前倒推准备 |
| 跟进 | 交代的事未完成、对方未回复、PR 无人 review |

通知分三级：立即打扰 / 每日摘要 / 静默记录；有安静时段与每日主动 token 预算。

核心指标是**打扰精准率**：推送给用户的内容中，用户认为有用的比例。漏斗：触发 → 预过滤 → 推送 → 打开 → 采纳。
