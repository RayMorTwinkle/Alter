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

- 安卓插件是节点 App 里的 Kotlin 模块，不是独立进程。对 Brain 来说它和其他节点插件一样，通过 `hello.adapters` 注册工具，`kind` 新增 `native`。
- 需要注入其他 App 的插件，hook 代码打在同一个 APK 里，作为 Vector 模块，作用域只勾被接入的 App。
- 注入的代码运行在被接入 App 的进程里。它启动后绑定节点 App 的服务，把自己的 Binder 交给节点。节点通过这个 Binder 调用工具，事件也从这里推上来。节点只接受被接入 App 的 uid 发来的绑定。

### 协议扩展

- **节点端消息来源**：新增 `source.event{seq, sourceId, at, item}`。语义与 Brain 端消息来源一致：触发分诊，不直接执行。沿用任务事件的 `seq` / `ack` / 本地 outbox，重连后补发，hub 按 `seq` 去重。
- **节点上传文件**：新增 HTTP 接口，节点用节点令牌上传文件，进入 Brain 现有的附件库（`attachments.receive`），`source` 记插件 id。工具结果里返回附件 id，不经 WebSocket 传大文件。

### 哈工大插件

- **消息来源**：新消息（单聊、群聊）。每条带会话、发送者、正文、类型；图片和文件带文件名、大小，不自动下载。
- **工具**：列会话、读某会话的近期消息、下载消息里的图片或文件（下载后上传到 Brain，返回附件）。都是只读效果。
- **接入方式**：Vector hook。具体 hook 点以静态逆向报告为准，优先选 Java 层的消息回调和 App 自己的下载接口，不解析界面。
- **风险**：App 内有 root、Xposed、Frida 检测代码。检测到后的行为未知，需要在真机确认。账号是用户本人的学籍账号，hook 只读不写，不替用户发消息。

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
- 哈工大 App 收到新消息后 1 分钟内进入 Brain 分诊。
- 主会话能列出会话、读消息、拿到一张图片和一个文件，并在对话里看到它们。
- 每个工具调用都有回执：成功、失败、节点离线、hook 失效都写明。
