# ADR-0041 安卓节点：常驻服务、内置插件与哈工大 App 接入

- 状态：已接受
- 日期：2026-12-09
- 关联：[ADR-0026](0026-gateway-and-nodes.md)、[ADR-0029](0029-node-hosted-adapters.md)、[ADR-0031](0031-nodes-as-capability-hosts.md)、[ADR-0035](0035-plugins-by-placement-and-registration.md)

## 背景

用户的平板（vivo、Android 17，KernelSU + Zygisk Next + Vector）常带在身边，上面有一些只在手机上能用的服务。第一个是哈工大 App（`cn.edu.hit.welink`，华为 WeLink 定制版）：学校的消息、文件和图片都在里面，没有开放接口。

现有节点（`packages/node`）是 Node.js 程序，靠子进程跑代理和插件。安卓上没有合适的 Node 运行时，后台进程也随时可能被系统杀掉。

## 决策

### 节点形态

- **原生 Kotlin App**，源码放在 `packages/android`（Gradle 工程，不进 pnpm 工作区）。
- **一个前台服务常驻**，连 Brain 的 `/api/node/connect`，沿用节点协议 v1：配对、`hello`、心跳、断线重连、`tool.call` / `tool.result`。`hello.platform` 新增 `android`，`harnesses` 为空，不接任务。
- **不跑 Brain，也不跑 pi**。以后需要时另立 ADR。
- **对话界面用 WebView 加载现有 Web App**。原生界面只做配对、节点状态、保活检查和插件开关。

### 后台保活

保活是这个节点能不能用的前提，按层叠加：

1. 前台服务（`specialUse` 类型）+ 常驻通知，`START_STICKY`。
2. 开机自启（`BOOT_COMPLETED`），并用 WorkManager 每 15 分钟检查一次，服务不在就拉起。
3. 有 root 时，节点自己把**本 App 和被接入的 App**都加进系统白名单：Doze 白名单、`RUN_ANY_IN_BACKGROUND`、待机分组设为 `active`。
4. 厂商的后台管理（vivo 的「后台耗电管理」等）只能在系统设置里开。原生界面列出检查项，不满足的给出跳转。
5. 被接入的 App 也要活着才能收到消息。节点定期检查它的进程，被杀后在后台拉起。
6. 上面都不够时，再用 Vector 作用于系统框架，阻止系统杀这两个进程。这一层侵入性强，默认关闭。

节点记录每次断线的起止时间，在状态页和 `hello` 里上报，用来衡量保活效果。

### 安卓插件

- 安卓插件是节点 App 里的 Kotlin 模块，不是独立进程。对 Brain 来说它和其他节点插件一样，通过 `hello.plugins` 注册工具。见 [ADR-0042](0042-node-settings.md#节点工具与适配器)。
- 需要注入其他 App 的插件，hook 代码打在同一个 APK 里，作为 Vector 模块，作用域只勾被接入的 App。
- 注入的代码运行在被接入 App 的进程里。它启动后绑定节点 App 的服务，把自己的 Binder 交给节点。节点通过这个 Binder 调用工具，事件也从这里推上来。节点只接受被接入 App 的 uid 发来的绑定。

### 协议扩展

- **节点端消息来源**：新增 `source.event{seq, sourceId, at, item}`。语义与 Brain 端消息来源一致：触发分诊，不直接执行。沿用任务事件的 `seq` / `ack` / 本地 outbox，重连后补发，hub 按 `seq` 去重。
- **节点上传文件**：新增 HTTP 接口，节点用节点令牌上传文件，进入 Brain 现有的附件库（`attachments.receive`），`source` 记插件 id。工具结果里返回附件 id，不经 WebSocket 传大文件。

### 哈工大插件

工具按「AI 要做的事」划分，与邮件插件的 `mail_search` / `mail_read` / `mail_attachment` 对应。都是只读效果。

| 工具 | 做什么 | 主要参数 |
|---|---|---|
| `hit_chats` | 列出会话（群、团队群、单聊），带未读数、是否 @我、最后一条的时间和摘要 | `query`、`unread_only`、`mentions_only` |
| `hit_messages` | 按时间正序读某个会话的消息，附件带编号，不自动下载 | `chat`（名字或 ID）、`since` / `before`、`limit`（默认 30）、`query` |
| `hit_files` | 列出某个会话的全部文件：聊天附件与群「空间」文件合并去重 | `chat`、`type`、`since`、`query` |
| `hit_download` | 下载一个或多个文件，上传到 Brain 附件库，返回附件 | `files`（上两个工具给的编号），或 `chat` + 筛选条件批量下载 |

- **对模型友好**：
  - 会话可以用名字的一部分指定，匹配到多个时列出候选。
  - 结果去掉 App 内部标记，时间用本地时间，第一行给总览和翻页提示。
  - 批量下载有总量上限，超出时分批，回执写明还剩多少。
- **本地记录**：节点在本机 SQLite 中保存已拉取的消息和文件清单，之后只补新的。用户可在节点界面清空。跨会话搜索（`hit_search`）和新消息来源在此基础上第二步再做。
- **单聊**：与群聊同一接口，顺带支持，不专门优化。
- **不留痕迹**：只读，不发消息、不标已读。真机验证过拉取漫游历史不会清掉未读标记。
- **接入方式**：Vector hook，直接调用 App 自己的接口：
  - 漫游历史：`HighPriorityQueryProxy.getRoamingMessage`；
  - 下载：附件走 App 的下载队列；
  - 解密：收到的文件存在 AnyOffice 加密存储里，用 App 自己的读取方法（`utils.n.o0`）取明文。
- **真机验证结果**：「概率论与数理统计C」群取到 50 条消息（2026-09-01 至 12-09）和 26 个附件，均为明文 PDF / PNG。
- **风险**：App 内有 root、Xposed、Frida 检测代码。真机上登录和使用都未被拦截。账号是用户本人的学籍账号，hook 只读不写。

## 备选方案

- **通知监听**（不需要 root）：只能拿到通知里的摘要，拿不到文件和图片。用户明确要文件和图片，所以不作为主路线。
- **调用后端接口**：WeLink 的消息走华为私有长连接（`libtup_msg`），不是普通 HTTPS，逆向成本高于 hook。
- **无障碍服务操作界面**：脆弱，会抢屏幕，不能后台运行。
- **在安卓上跑 Node.js 复用现有节点**：体积大、耗电，后台更容易被杀。

## 后果

- 节点协议出现第一个非桌面平台。Brain 端要能处理无任务能力的节点、节点端消息来源和节点文件上传。
- 被接入 App 每次升级，hook 点都可能失效。插件要在启动时自检 hook 点，失败时把插件状态报为错误并写明原因，不静默。
- 依赖 root 和 Vector。没有 root 的设备只能用节点的基本功能。

## 如何验证

- 平板灭屏放 24 小时，节点在线率 ≥ 99%，最长单次断线不超过 5 分钟。
- 主会话一句「把概率论群的课件都拿给我」，能经 `hit_chats` / `hit_files` / `hit_download` 拿到全部 PDF。
- 主会话能读某个群的消息，按时间排序，图片能直接查看。
- （第二步）哈工大 App 收到新消息后 1 分钟内进入 Brain 分诊。
- 每个工具调用都有回执：成功、失败、节点离线、hook 失效都写明。

## 修订（2026-12-21）

Android 工程现位于 [apps/android](../../apps/android)，桌面节点位于 [apps/node](../../apps/node)。[哈工大插件](../../apps/android/app/src/main/java/top/raymor/alter/node/hit/HitTools.kt)已实现跨会话搜索 `hit_search`，连同上表共五个工具。
