# Web API 契约（v1.30）

Web 前端（`apps/web`）与服务端（`apps/brain`）之间的接口。HTTP 服务使用 `node:http`，网页推送用 SSE，节点连接使用 WebSocket（`ws`）。

## 运行

| 变量 | 默认 | 说明 |
|---|---|---|
| `ALTER_HEARTBEAT` | `on` | `off` 关闭巡检 |
| `ALTER_HEARTBEAT_HOURS` | `08:00-23:00` | 本地巡检时间窗，含起点，支持跨午夜 |
| `ALTER_TZ` | `Asia/Shanghai` | 提醒与每日重复使用的用户时区 |
| `ALTER_WEB_HOST` | `127.0.0.1` | 只监听本机；需要局域网访问时显式改 |
| `ALTER_WEB_PORT` | `4317` | |
| `ALTER_APPROVAL_TIMEOUT_MINUTES` | `1440` | 最终到期时间，修改只影响新请求 |
| `ALTER_APPROVAL_DEFAULT_MS` | `60000` | 任务审批的默认等待时间（毫秒） |
| `ALTER_APPROVAL_MODEL` | `on` | 首次启动使用的审批模式，config/user.yaml 中的设置优先 |
| `ALTER_USER_ID` | `admin` | 实例所属用户，也是节点 token 的路由前缀 |
| `ALTER_WEB_PASSWORD` | 无 | 直连 Brain 的登录密码。未设置密码且未指定鉴权模式时，Brain 默认使用网关鉴权 |
| `ALTER_FEISHU_APP_ID` / `ALTER_FEISHU_APP_SECRET` | 无 | 飞书凭证的环境变量后备值 |
| `ALTER_FEISHU_REDIRECT_URI` | 当前 Web 访问地址下的 `/api/feishu/oauth/callback` | 与开放平台登记值完全一致 |
| `ALTER_FEISHU_DOMAIN` | `feishu` | 国际版用 `lark` |

服务端同时托管前端构建产物（`apps/web/dist`），开发时前端用 Vite 代理 `/api`。

飞书自建应用需启用机器人，并在开放平台为事件和回调选择长连接。订阅消息事件 `im.message.receive_v1` 和卡片回调 `card.action.trigger`。在机器人私聊中发送配对码即可绑定。

### 飞书用户账号

在开放平台自建应用的「安全设置 → 重定向 URL」登记 `http://127.0.0.1:4317/api/feishu/oauth/callback`。浏览器必须能访问此地址。改用其他端口、域名或反向代理时，登记引导接口给出的地址。代理终止 TLS 时，请显式配置公网 HTTPS 回调地址。

在「权限管理」为用户身份开通以下权限并发布版本。授权页按空格分隔请求这六个 scope。

| Scope | 用途 |
|---|---|
| `offline_access` | 获取可续期的用户令牌 |
| `im:chat:read` | 列出用户所在会话 |
| `im:message` | 用户身份读写消息的基础权限 |
| `im:message.p2p_msg:get_as_user` | 读取单聊历史消息 |
| `im:message.group_msg:get_as_user` | 读取群聊历史消息 |
| `im:message.send_as_user` | 以授权用户身份发消息 |

网页通过顶层导航访问授权起点。服务使用授权码和 PKCE（S256）换取令牌，按用户身份调用飞书 API。令牌在插件的应用身份目录下的 `feishu-user.json` 中以 0600 权限原子保存。服务运行时提前刷新，重启后也会检查到期时间。刷新失败后需要重新连接。

机器人配对与账号授权独立。断开账号会删除本地令牌并作废未完成的授权请求，机器人仍可使用。

平台接口见[获取授权码](https://open.feishu.cn/document/authentication-management/access-token/obtain-oauth-code)、[列出群聊和单聊](https://github.com/larksuite/cli/blob/main/skills/lark-im/references/lark-im-chat-list.md)、[读取会话历史](https://open.feishu.cn/document/server-docs/im-v1/message/list)和[发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create)。

## 鉴权

- `POST /api/login` `{ password }` → `204`，设置 `HttpOnly; SameSite=Strict` 的会话 Cookie；失败 `401`
- `POST /api/logout` → `204`
- 飞书 OAuth 的 `GET /api/feishu/oauth/callback` 通过 10 分钟内单次有效的 state 验证跨站回调。其余受保护的 API 未登录返回 `401`
- 有 JSON 请求体的写请求要求 `Content-Type: application/json`。网页附件上传使用 `application/octet-stream`。技能复制和删除可省略请求体，浏览器提供的 `Origin` 必须与实例来源一致。

## 附件

- 已登录的客户端通过 `POST /api/attachments?name=<文件名>&type=<MIME>&text=<附言>` 上传一个文件。请求体是文件原始字节，`Content-Type: application/octet-stream`。`name` 必填，`type` 和 `text` 可选，查询参数需 URL 编码。成功返回 `202 { id, attachment }`，同时创建一条网页用户消息，附言为消息文本。超过 25 MiB 返回 `413`。
- 节点通过 `POST /api/node/attachments` 上传原始字节，使用节点 Bearer 令牌、`X-Alter-Adapter-Id`、`X-Alter-Filename` 及可选的 MIME `Content-Type`。成功返回 `201 {id, name, type, size, sha256, source}`，上限同为 25 MiB。上传创建附件，工具回执通过 `attachmentIds` 把附件元数据交给主会话。字段编码和状态码见[节点附件上传](node-protocol.md#节点附件上传adr-0041)。
- 上传后的消息通过和普通 `POST /api/messages` 相同的时间线与 SSE 发送。入站附件引用包含本机路径、名称、类型、字节数、SHA-256 和来源。文件保存在当前实例的 `workspaceRoot/inbox/YYYY-MM-DD/`，日期按实例时区，重名增加数字后缀。
- 主会话通过 `send_file` 发往网页的文件在时间线上产生独立的 `kind: "message"` 条目，`attachments` 中提供 `url`。使用同一会话请求 `GET <url>` 或 `HEAD <url>`。下载由当前实例鉴权，链接使用不可猜测的 ID，下载响应强制保存为文件。网页可以直接使用引用里的 URL，不需要传递或解析服务器路径。
- 开发模式（`ALTER_RUNTIME=development`）默认使用实例数据目录下的 `workspace/`，只允许将工作区设置为该目录或其子目录。飞书机器人的文件和图片收发需要开启租户权限 `im:resource`。

## 网关与首次设置

```ts
type GatewayMode = "single" | "multi";
type GatewayInfo = { mode: GatewayMode; needsAdmin: boolean; protocolVersion: number; version: string; official: boolean };
type GatewaySetup = { needsAdmin: boolean };
type GatewaySetupInput = { code: string; username: string; password: string };
type GatewayIdentity = { id: string; username: string; role: "admin" | "user" };
type GatewaySession = GatewayIdentity & { brain: { location: "none" | "cloud" | "local"; online: boolean } };
type GatewayModeInput = { mode: "single" } | { mode: "multi"; acceptDisclaimer: true };
type GatewayModeResponse = { mode: GatewayMode };
type GatewayError = { error: string; setup?: true };
type DesktopHub = { server: string; official: boolean };
```

- 启动时调用公开的 `GET /gateway/info` 读取 `GatewayInfo`，并在 `mode === "single"` 时隐藏注册与邀请码相关入口。`needsAdmin` 为真时进入 `/setup`。公开的 `GET /gateway/setup` 返回 `GatewaySetup`。初始化前网关也会重定向页面，并为登录与会话探测返回 `401 { setup: true, error }`。
- `POST /gateway/setup` 接收 `GatewaySetupInput`，成功返回 `201`、`GatewaySession` 和网关登录 Cookie。格式错误返回 `400`，设置码错误返回 `403`，已创建或用户名已使用返回 `409`，限流返回 `429`。成功后可进入 `/app` 使用服务器上的 Brain。
- 管理员使用 `GET /gateway/admin/mode` 读取模式，使用 `PUT /gateway/admin/mode` 提交 `GatewayModeInput`，两者成功时返回 `200` 和 `GatewayModeResponse`。切到多账号时展示「不推荐一台服务器给多人用」，并在用户同意后提交。无效输入返回 `400`，未登录返回 `401`，非管理员返回 `403`。
- 多账号注册调用 `POST /gateway/register { username, password, invite }`，成功返回 `201` 和 `GatewayIdentity`。单用户注册和创建邀请码返回 `403`。调用 `POST /gateway/login { username, password }` 获得网关 Cookie，登录和 `GET /gateway/me` 返回 `GatewaySession`。`POST /gateway/logout` 返回 `204`。
- 管理员通过 `GET /gateway/admin/users` 查看账号与实例状态、实际端口、RSS 和上次登录时间。`PATCH /gateway/admin/users/:id` 接受 `disabled?`、`role?`、`password?`。`POST /gateway/admin/users/:id/restart` 重启受管实例。
- `GET /gateway/admin/invites` 列出邀请码，`POST /gateway/admin/invites { days? }` 创建单次使用的邀请码，`DELETE /gateway/admin/invites/:code` 撤销邀请码。
- 网页端请求函数见 `apps/web/src/api.ts` 导出的 `gatewayApi`。完整返回类型、状态码、节点升级路由和部署示例见[网关契约](hub.md)。

Mac App 通过 `window.alterDesktop` 暴露 `hub(): Promise<DesktopHub>`、`setHub(url: string): Promise<DesktopHub>` 和 `signOut(): Promise<void>`。使用前检测方法是否存在。桌面端将选定的 origin 保存在本机配置目录的 `desktop-hub.json`，以 `https://alter.raymor.top` 为官方 origin。允许 HTTPS、本机回环 HTTP，去掉 URL 中的路径、参数和片段。切换成功后主窗口加载目标 Hub 的 `/app`。启动时 `ALTER_DESKTOP_SERVER` 优先，其次是已有 Brain 或节点绑定，再读已保存选择。该环境变量固定目标时，切换到其他 origin 会报错。

切换 Hub 与解除配对由主窗口调用。已有其他 Hub 的 Brain 或未完成的 Brain 设置时，先停用或完成设置；已有其他 Hub 的节点配对时，用 `signOut()` 退出并解除本机配对。后续登录可重新配对。方法失败时用 `desktopError(error)` 取中文提示。节点协议错误可从 `node.status().state` 读取；本地 Brain 中转协议错误可从 `brain.status().error` 读取。

## 数据类型

```ts
type TimelineItem = {
  id: string;                 // 稳定 ID（条目 ID 或提交 ID），前端据此去重
  kind: "user" | "assistant" | "thinking" | "tool" | "message" | "report" | "permission" | "notice";
  text: string;
  at: number;                 // 毫秒时间戳
  tool?: string;              // tool：调用的工具名
  args?: string;              // tool：参数的 JSON 文本，最多 600 个字符，截断后可能不是完整 JSON
  isError?: boolean;          // tool：结果返回后写入
  silent?: true;              // assistant：本回合已静默
  reason?: string;            // stay_silent 提供的原因
  runner?: NodeRunner;
  status?: "queued";          // 离线派发的工具结果
  taskId?: string;            // report / permission 关联的任务，或 dispatch_task 成功返回的任务 ID
  source?: string;            // user 项的渠道 ID，缺少来源的旧记录返回 web
  attachments?: (InboundAttachment | DownloadAttachment)[];
  sourceLabel?: string;       // 非网页渠道可带消息写入时保存的显示名
  model?: string;             // assistant / thinking / message：产生该条目的模型
};

type InboundAttachment = {
  path: string;
  name: string;
  type: string; // MIME 类型
  size: number; // 字节数
  sha256: string;
  source: string;
};
type DownloadAttachment = Omit<InboundAttachment, "path"> & { url: string };

type NodeRunner = { node: string; harness: "claude-code" | "codex" | "opencode" | "dsh" | "pi"; session?: string; reason?: string };

type Task = {
  taskId: string;
  brief: string;
  context: "fork" | "fresh";
  heartbeatAt?: number; heartbeatId?: string;
  originSilent?: true;        // 主会话在静默回合派出的任务
  continuedFrom?: string;
  triggerSource?: "scheduled";   // v1.13：定时派单
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  permission: "restricted" | "auto" | "full";
  allow: string[];            // 兼容旧客户端，恒为空数组
  status: "queued" | "running" | "completed" | "failed" | "interrupted";
  runner?: NodeRunner; cwd?: string; nativeSessionId?: string;
  reportSource?: "finish" | "last_message" | "failure";
  failure?: string;           // 取消任务在此接口返回 status="failed"、failure="cancelled"
  conversationId: string;
  createdAt: number;
  pending: PermissionRequest[];
};

type PermissionRequest = {
  id: string;
  taskId: string;
  // 主会话审批使用 taskId = "main"，只出现在顶层 pending
  audience: "user";
  capability: string;
  tool: string;
  arguments: unknown;         // 解析后的参数
  reason: string;
  statement?: { tool: string; target: string; purpose: string; isNew: boolean }[];
  defaultAt?: number;         // 任务的默认决定时间
  deferred?: true;            // 调用已返回“暂未获批”，卡片仍可处理
  onceOnly?: true;            // 仅允许本次调用或拒绝
  choices?: ("once" | "window" | "always" | "deny")[];  // Shell 使用卡的决定列表
  title?: string;             // 卡片标题，如「主会话正在使用额外能力」或「browser click」
  commandLine?: string;       // Shell 使用卡的纯文本命令预览，最多 500 字符
  preview?: { kind: "settings"; path: "config/user.yaml"; diff: string; fromLastValid: boolean };
  expiresAt: number;          // v1.1 新增，截止时间（Unix 毫秒）
};

type PluginCheck = {
  id: string; label: string; ok: boolean; detail?: string;
  code?: { value: string; expiresAt: number }; // 保留前导零，Unix 毫秒
  action?: { label: string; confirm?: string } & ({ href: string } | { route: string });
};
type PluginGuide = { fields: { label: string; value: string }[]; steps: string[] };

// v1.3 新增，仅在加载了日历插件时提供
type AgendaEvent = { id: string; title: string; start: number; end: number; allDay: boolean; location?: string; notes?: string };
type Agenda = { timeZone: string; events: AgendaEvent[] }; // 今天起 7 个本地日内的日程，按开始时间排序；全天日程 end 不含

type Watch = {
  id: string; brief: string; where: { channel: string; chatId?: string; contact?: string };
  createdAt: number; until: number; keywords: string[]; thinking: NonNullable<Task["thinking"]>;
  status: "running" | "completed" | "cancelled" | "failed"; wakes: number; pollError?: string;
};

type Notification = {
  category?: string; // 外部事件类型（v1.20）
  id: string; at: number; kind: "reminder" | "event" | "digest" | "goal" | "notify" | "message"; channel?: string; level: "now" | "digest" | "silent";
  title: string; body?: string; source: string; ref?: string; filtered?: "duplicate" | "mute" | "marketing"; status: "unread" | "read";
  delivery?: { channel: string; status: "unconfirmed" }; // 远端投递未确认，仍保留在网页
  feedback?: "useful" | "useless"; pushedAt?: number; heartbeatAt?: number; heartbeatId?: string;
};

type Funnel = {
  timeZone: string;
  days: { date: string; triggered: number; passed: number; pushed: number; read: number;
    useful: number; useless: number; digests: number; reminders: number }[];
  precision: number | null;
};

type MemoryItem = {
  id: string;
  kind: "profile" | "goal" | "fact";
  text: string;
  due?: number;
  status: "active" | "done" | "pending";
  createdAt: number;
  updatedAt: number;
};

type ScheduleTrigger =
  | { kind: "at"; at: string }
  | { kind: "every"; minutes: number }
  | { kind: "daily"; time: string; weekdays?: number[] }
  | { kind: "event"; eventId: string; offsetMinutes: number; anchor: "start" | "end" };

type ScheduledTask = {
  id: string; brief: string; trigger: ScheduleTrigger; eventSource?: string;
  type?: "reminder" | "task" | "wake"; action: "reminder" | "task" | "wake"; // 兼容只含 action 的旧快照
  continue_from?: string; thinking?: "low" | "medium" | "high" | "max";
  createdAt: number; nextAt: number | null; paused: boolean;
  lastRun?: { dueAt: number; at: number; missed: boolean; skipped?: string; taskId?: string };
};

type LedgerEntry = { taskId: string; summary: string; refs: { kind: string; ref: string }[]; at: number };

type TranscriptItem =
  | { kind: "user" | "assistant" | "thinking" | "status"; text: string; at: number }
  | { kind: "tool_call"; tool: string; arguments: unknown; at: number }
  | { kind: "tool_result"; tool: string; text: string; isError: boolean; at: number };
```

## 接口

| 方法 | 路径 | 返回 |
|---|---|---|
| `GET` | `/api/watches` | `Watch[]`（v1.14） |
| `DELETE` | `/api/watches/:id` | 取消盯梢（v1.14） |
| `GET` | `/api/state` | `{ timeline: TimelineItem[], tasks: Task[], pending: PermissionRequest[], ledger: LedgerEntry[], schedules: ScheduledTask[], notifications: Notification[], watches: Watch[], leases: { capability: string; idleTurns: number; window: number }[], busy: boolean, more?: { timeline?: string; tasks?: string; ledger?: string; notifications?: string } }` |
| `GET` | `/api/history/:kind?before=<cursor>&limit=50` | `{ items, more?: string }`，按时间倒序读取实例保留的历史，见下文 |
| `POST` | `/api/messages` | 请求 `{ text, notificationId?: string }` → `202 { id }`。有效通知 ID 会记录回复行动，并将通知标题及正文作为不可信引用提供给主会话。未知 ID 会被忽略，消息仍正常提交。消息打断仍在处理的主会话回合，并优先于已排队的系统唤醒。已开始的工具调用最多有 10 秒完成。 |
| `POST` | `/api/permissions/:id` | 请求 `{ decision: "once" &#124; "capability" &#124; "window" &#124; "always" &#124; "deny", note?: string }` → `204`。决定不适用、已处理或已到期返回 `409`。`window` 仅用于 Shell 使用卡，从点击起 10 分钟内允许普通 Shell 使用。兼容旧决定 `task-full`（等同于 `capability`）和布尔字段 `allow`（`true` 等同于 `once`，`false` 等同于 `deny`） |
| `GET` | `/api/tasks/:taskId/transcript` | `{ items: TranscriptItem[] }` |
| `POST` | `/api/stop` | 停止主会话当前回合 → `204` |
| `GET` | `/api/funnel?days=7` | `Funnel`（v1.8）。需要登录，默认 7 个本地日，支持 1–366 天。非法或重复的 `days` 返回 `400` |
| `GET` / `PATCH` | `/api/settings` | `Settings`，可分别修改审批模式、巡检与上下文压缩阈值，见 v1.15 |
| `GET` / `PUT` | `/api/service` | 查询运行状态或修改 macOS 后台服务设置，见下文 |
| `POST` | `/api/service/restart` | 容器管理员用 `{}` 请求重启 Brain，成功返回 `204` |
| `GET` | `/api/approvals/stats` | `{ modelAllowed, askedUser, userApproved, userDenied }`。依次为模型直接放行、转问用户、用户批准和用户拒绝的次数 |
| `GET` | `/api/stats?range=7d` | `Stats`（v1.11）。需要登录，默认 `7d`。支持 `day`、`7d`、`30d`、`all`；非法、空值或重复参数返回 `400` |
| `GET` | `/api/heartbeat` | 返回巡检开关、下次时间、自适应间隔、采纳率、当前需求信号及最近 50 条巡检记录，见下文 |
| `POST` | `/api/heartbeat/run` | 立即尝试巡检。已启动返回 202 与巡检记录，跳过或时间窗外返回 200 与原因。主会话忙返回 409 及 `{ error, id }` |
| `POST` | `/api/heartbeat/:id/feedback` | 请求体 `{ feedback: "useful" 或 "useless" }`。成功 204，非法反馈 400，未知 ID 404，未运行的记录 409 |
| `GET` | `/api/heartbeat/stats` | `{ lastInspection?: number, adoptionRate: number, history: { at: number, intervalMs: number }[] }`。时间和间隔以毫秒计，保留最近 50 次间隔计算 |
| `GET` | `/api/usage` | `usageSummary()` 的结果数组 |
| `GET` | `/api/plugins/feishu/oauth/start` | 需要登录；`302` 跳转至飞书授权页 |
| `GET` | `/api/feishu/oauth/callback?code=…&state=…` | 成功 `302` 回到 `/app`。无效、过期、重复或拒绝授权返回 `400`，换令牌或保存失败返回 `502`，错误体为 JSON |
| `POST` | `/api/plugins/feishu/account/disconnect` | 需要登录；清除本地授权，重复调用均返回 `204` |
| `GET` | `/api/schedules` | `ScheduledTask[]`（v1.13），含已暂停和已完成的定时任务 |
| `PATCH` | `/api/schedules/:id` | 请求 `{ paused: boolean }` → `204`，重复设置相同状态也返回 `204`。参数错误返回 `400`，未知或已完成返回 `404` |
| `DELETE` | `/api/schedules/:id` | 删除后返回 `204`，未知或已删除返回 `404` |
| `GET` | `/api/calendar` | `Agenda`（v1.3）；未加载日历插件时 `404` |
| `POST` | `/api/notifications/:id` | 更新已读或反馈 → `204`。请求至少含 `status`（仅 `read`）或 `feedback`（`useful` 或 `useless`）之一。无效字段返回 `400`，未知或已淘汰的 ID 返回 `404` |
| `GET` | `/api/memory` | `MemoryView`，包含字符串索引 `index`、当前条目 `entries`（更新时间倒序）和 `needsConsolidation` |
| `GET` | `/api/memory/:id` | `MemoryEntry`，含已取代的历史条目。找不到返回 `404` |
| `PATCH` | `/api/memory/:id` | 编辑当前条目的 title、type、body、source、guess、dueAt 或 status，至少一项。确认推测传 `{"guess":false}`。目标期限为 Unix 毫秒，传 null 清除。成功 204，非法 400，缺失或已取代 404 |
| `DELETE` | `/api/memory/:id` | 删除当前条目 → 204，缺失或已取代 404 |
| `GET` | `/api/memory/changes` | `MemoryChange[]`，最新在前，含操作、受影响 ID 和逐条前后快照 |
| `POST` | `/api/memory/changes/:id/undo` | 原子恢复该次变更的快照 → 204。变更缺失 404，已撤销、撤销记录本身或所涉条目有后续冲突时 409 |
| `GET` | `/api/events` | SSE，见下 |

`read` 和内部控制动作直接放行。审批模型默认开启（`on`），对每次 `write` 核对权限说明和调用参数。任务使用 `declare_permissions` 的当前说明。主会话使用两小时内最近十条用户输入的完整原文，总长最多 8000 字符，最新一条就超长时交用户确认（ADR-0021）。模型关闭（`off`）、缺少说明或超出范围时询问用户。不可逆和未知效果直接问用户，全权限任务可直接执行。

`once` 从批准时起十分钟内对同一调用方的同一工具有效，允许改写参数。`capability` 批准当前任务或租约内该能力的所有调用（包括不可逆操作），`always` 持久批准该能力，`deny` 拒绝当前调用并阻止任务重试该工具。等待一分钟后调用返回“暂未获批”，审批卡片保留至 24 小时到期。补批的十分钟窗口从点击时起算。

漏斗按通知的 `at` 归到用户本地日期，从早到晚列出截至今天的每一天，空日补零。统计基于当前保留的最近 500 条通知，淘汰的记录无法计入。事件计入 `triggered`，通过预过滤的事件计入 `passed`。配置飞书时，`pushed` 只计已有 `pushedAt` 的 `now` 事件；未配置时计所有 `now` 事件。已读和两种反馈独立统计事件的当前状态。摘要和提醒仅计入 `digests`、`reminders`。窗口内的打扰精准率为有用数除以有反馈的事件数，无反馈返回 `null`。

v1.7 的通知列表按写入顺序从新到旧保留 500 条。`at` 为实际投递到通知中心的 Unix 毫秒时间。按用户本地时间，23:00（含）至次日 08:00（不含）触发的提醒记为 `digest`，其余记为 `now`。已配对的飞书私聊推送新的未读 `now` 通知。读状态和反馈可独立更新，重复提交同一值仍返回 `204`。

记忆接口使用登录会话。v1.19 保留旧 PATCH 字段 text、due 和 status。旧列表可以用 `?memory=legacy` 读取。现有浏览器页面发出的 `Sec-Fetch-Dest: empty`、`Accept: */*` 请求也使用旧列表。新客户端可显式请求 `?memory=entries`。读取时已过期的 active 目标转为 pending。条目 ID 为字符串，时间戳为 Unix 毫秒。后台整理允许通过 `ALTER_MEMORY_CONSOLIDATION_TURNS` 选择 200–300 轮，默认 250 轮，用户空闲满 30 分钟触发。

### 近期快照与历史分页

`GET /api/state` 和 SSE 的 `snapshot` 使用相同的近期窗口。

| `kind` | 快照窗口 | 分页排序时间 |
|---|---|---|
| `timeline` | 最近 200 条 | 条目的 `at` |
| `tasks` | 全部 `running`、`queued` 任务，加最近结束的 50 个任务 | `endedAt`，缺失时用 `createdAt` |
| `ledger` | 最近 50 条 | 账本记录的 `at` |
| `notifications` | 全部未读通知，加最近的 50 条已读通知 | 通知的 `at` |

快照中每个仍有历史的列表都在 `more` 中提供同名游标。四个列表都没有更早记录时省略 `more`。例如用 `snapshot.more.timeline` 发起 `GET /api/history/timeline?before=<cursor>`，再将响应中的 `more` 用于下一页，直至该字段省略。任务和通知从快照继续翻页时分别只返回已结束任务和已读通知。省略 `before` 则从该类全部保留记录的最新处开始分页。

游标是字符串，须原样传回同一种 `kind` 并由客户端进行 URL 编码。每页按时间倒序返回，游标边界不包含在下一页中。同一毫秒的记录也可以跨页。分页读取请求时的状态，任务结算、标记已读和通知淘汰等变化可能影响后续页。`limit` 默认 50，接受 1–100 的整数。非法、空值或重复的 `limit` 或 `before` 返回 `400`，未知 `kind` 返回 `404`。认证与其他 `/api` 接口相同。窗口之外的任务仍可通过 `/api/tasks/:taskId/transcript` 查看记录。

## 后台服务

- `GET /api/service` 返回 `{ supported, autostart, keepAlive, preventSleep, managed }`，字段均为布尔值。`supported` 表示当前实例可管理 macOS 后台服务。`managed` 表示当前进程由 launchd 以 `top.raymor.alter` 标签启动。
- `PUT /api/service` 接受 `autostart`（用户登录时启动）、`keepAlive`（异常退出后重启）、`preventSleep`（阻止系统因空闲而睡眠）的任意子集。三个开关默认关闭，保存在数据目录的 `service.json` 中。省略的字段保留原值。未知字段、非布尔字段或非对象请求体返回 `400`，在非 macOS 平台提交有效设置返回 `409`。
- 容器内 Brain 的 `GET /api/service` 增加 `runtime: "container"`，`supported` 表示监督进程可接收重启请求，`managed` 为 `true`。容器中的 `PUT` 返回 `409`。`POST /api/service/restart` 先返回 `204`，随后通知监督进程重启 Brain。
- 成功写入返回 `200`，响应结构与 GET 相同。`managed` 描述发出响应的进程。需要切换时，服务在响应发出后重启，客户端重连后可再次 GET 确认。关闭登录启动和异常重启两个开关会移除 LaunchAgent，切回普通进程。单独修改 `preventSleep` 会即时启停 `caffeinate`，无需重连。

## 定时任务

主会话通过 `schedule_create` 创建，网页可查看、暂停、恢复和删除。时间戳均为 Unix 毫秒。`at` 接受 ISO 时间，无偏移量时使用用户时区。`every` 按创建时刻对齐，间隔至少 5 分钟。`daily` 使用本地 `HH:mm`，可附非空的星期数组（0 为周日）。`event` 以插件提供的事件开始或结束时间加有符号的分钟数计算，改期后更新，删除事件会取消关联安排并在时间线留下通知。

创建 `event` 安排时，`eventId` 必须由一个在线来源唯一识别，安排用 `eventSource` 保存该插件的能力 ID。来源停用时保留绑定，恢复后重新计算时间。旧记录没有 `eventSource` 时，等待可唯一识别该事件的来源再绑定。其他来源返回相同的事件 ID 时，已绑定的安排不会改用该来源。

`nextAt` 为当前计划时间，已完成的一次性安排为 `null`。暂停期间停止执行。恢复周期任务时跳到下一个计划时刻，恢复已到点的一次性任务会执行一次。离线期间错过多次只补跑一次。`lastRun.dueAt` 是本次处理的原定时间，`at` 是实际处理时间。重启时已过期或运行中晚到至少一分钟记 `missed: true`。当日主动预算耗尽或接续目标仍在运行时，`skipped` 给出本次跳过原因。

新任务默认使用 `fresh` 上下文和 `restricted` 权限。`continue_from` 用于 `task`，继承原任务的会话、权限和约束。`wake` 将简报作为主会话自己的安排写入时间线，来源为 `schedule`。`/api/stats` 的定时调用计入 `byRole` 的 `schedule`，定时派单的任务明细含 `triggerSource: "scheduled"`。

## 调用、任务与唤醒统计

完整 TypeScript 返回类型见 [Stats](../../apps/web/src/types.ts)。`at` 是服务端采样时的 Unix 毫秒时间。窗口按用户配置时区的本地日期计算，包含今天，截至 `at`。`daily` 由早到晚补齐空日。`all` 从最早有记录的本地日期开始，空库返回今天一行。

| 字段 | 统计口径 |
|---|---|
| `total`、`byRole[]`、`byModel[]`、`daily[].usage` | 按调用开始时间累加模型尝试。角色为可扩展字符串，如 `main`、`task`、`triage`、`goal`、`judge`、`watch`、`schedule`、`heartbeat` |
| `tasks` | 按创建时间筛选任务，明细含截至采样时的用量、模型、思考强度、轮数、工具名与次数、耗时、审计条目、结果摘要、`continuedFrom` 和发起派单的 `wakeId`。成功率为完成数除以已结束数，失败和取消均计入分母，分母为零返回 `null` |
| `silent` | 所选时间范围内显式调用 `stay_silent` 的主会话回合数，按唤醒时间归档，每轮计一次。 |
| `mainSession` | `brainBash`、`commandCalls`、`dispatchTask` 分别统计所选时段内进入 Broker 的主会话 Shell、能力命令和派任务调用。按首次进入时间计，包含拒绝和暂缓。帮助和 CLI 参数校验在进入 Broker 前完成。上线前的记录不回填。 |
| `wakes` | 按实际开始的主会话回合筛选。来源示例为 `user-web`、`user-feishu`、`user-cli`、`report`、`approval`、`schedule`、`watch`、`brain-update`。同一次唤醒内的工具循环和回退共用 ID。多条输入同时启动一个回合时取第一条来源。用量只合计该主会话回合；派单数由任务创建记录关联。单纯投递通知不产生唤醒 |
| `approvals` | `decisions` 按窗口内的 Audit 时间分别计数，`park` 表示曾等待审批，`allow` 和 `deny` 包含自动策略决定。`pending` 为采样时待处理的请求。三种用户决定、模型放行、转问用户和最终过期分别计数，详见下文 |
| `latency` | `firstToken` 与 `total` 各返回 `samples / p50Ms / p95Ms`。用毫秒最近秩计算，只纳入相应延迟已上报的尝试，无样本时分位数为 `null` |
| `funnel`、`watchWakeAccuracy` | 漏斗复用 `/api/funnel` 的通知保留与投递规则。准确率为所选时段内调用 finish 的盯梢批次 / 唤醒批次，含到期收尾。无唤醒时为 `null` |
| `topTasks`、`daily` | 费用可确定的任务按美元降序取前十，金额相同按任务 ID 排序。日序列还给出当日创建的任务数、其中已完成数、当日唤醒数 |

**审批统计。** `userDecisions` 按 `once / capability / always / deny / window` 统计，历史的按说明批准计入单次批准。`judgments` 按 `inScope / outOfScope` 统计模型判断。`modelAllowed / askedUser / userApproved / userDenied` 与审批统计接口口径一致，各事件按自己的时间归入窗口。无时间戳的旧用户决定仅计入 `all`。

`byApprover` 的 `user` 计用户实际决定，`judge` 计模型直接放行，`timeout` 和 `timeouts` 统计软超时。软超时后用户补批会再产生一次用户决定；最终过期单独计入 `expired`。旧记录无法区分软超时与直接放行的部分不追溯归类。任务的 `reviews` 按请求 ID 关联用户选择、模型结论、暂缓或过期及时间；任务用量含关联的 judge 调用，任务工具和轮数只计执行任务的模型。

每个用量对象含 `calls / input / cacheRead / cacheWrite / output / tokens / cacheHitRate / costUsd / errors / aborted / fallbacks / retries`。`tokens` 是四类 token 之和，命中率用累计的 `cacheRead / (input + cacheRead + cacheWrite)`。只汇总已报告 token。旧行的合并输入计入 `input`；分组包含无法拆分的正输入或分母为零时，命中率为 `null`。主动中止计入 `aborted`，供应商失败计入 `errors`。切换模型的后续尝试计入 `fallbacks`，显式重试同一模型计入 `retries`。网关关闭了 SDK 内部自动重试。

费用在写入时用数据目录下可选的 `prices.json` 估算。文件格式为 `Record<模型 ID, { input: number, cacheRead: number, cacheWrite: number, output: number }>`，单位为美元／百万 token。默认价格表为空。缺少价格、缺少用量或分组内任一尝试无法估价时，`costUsd` 为 `null`。修改价格影响后续调用，历史估价保留。

任务 `rounds` 按逻辑模型调用计数，同轮的备用尝试单独计入 `usage.calls`。工具计数按模型发出的工具调用计，包括被拒绝的调用。任务无可关联用量行时，按该任务简报到结束条目之间的持久化对话恢复模型、轮数、工具和已报告 token，标为 `usageSource: "transcript"`。对话只保留终态回答，无法还原中间回退；这些恢复值仅用于任务明细。缺少历史唤醒 ID 的调用仅计入调用汇总。

<details>
<summary>离线网关的一次 Web 唤醒：GET /api/stats?range=day 完整响应</summary>

```json
{
  "range": "day",
  "silent": 1,
  "mainSession": {"brainBash": 0, "commandCalls": 0, "dispatchTask": 0},
  "timeZone": "Asia/Taipei",
  "at": 1795399200000,
  "total": {"calls": 1, "input": 6, "output": 3, "cacheRead": 2, "cacheWrite": 0, "tokens": 11, "costUsd": null, "cacheHitRate": 0.25, "errors": 0, "aborted": 0, "fallbacks": 0, "retries": 0},
  "byRole": [{"role": "main", "calls": 1, "input": 6, "output": 3, "cacheRead": 2, "cacheWrite": 0, "tokens": 11, "costUsd": null, "cacheHitRate": 0.25, "errors": 0, "aborted": 0, "fallbacks": 0, "retries": 0}],
  "byModel": [{"model": "offline/main", "calls": 1, "input": 6, "output": 3, "cacheRead": 2, "cacheWrite": 0, "tokens": 11, "costUsd": null, "cacheHitRate": 0.25, "errors": 0, "aborted": 0, "fallbacks": 0, "retries": 0}],
  "tasks": {"count": 0, "completed": 0, "terminal": 0, "successRate": null, "items": []},
  "wakes": {"count": 1, "bySource": {"user-web": 1}, "items": [{"wakeId": "wake-19", "wakeSource": "user-web", "wakeAt": 1795399200000, "usage": {"calls": 1, "input": 6, "output": 3, "cacheRead": 2, "cacheWrite": 0, "tokens": 11, "costUsd": null, "cacheHitRate": 0.25, "errors": 0, "aborted": 0, "fallbacks": 0, "retries": 0}, "dispatchedTasks": 0}]},
  "approvals": {"decisions": {"park": 0, "allow": 0, "deny": 0}, "pending": [], "userDecisions": {"once": 0, "capability": 0, "always": 0, "deny": 0, "window": 0}, "judgments": {"inScope": 0, "outOfScope": 0}, "byApprover": [{"approver": "user", "count": 0}, {"approver": "judge", "count": 0}, {"approver": "timeout", "count": 0}], "timeouts": 0, "expired": 0, "modelAllowed": 0, "askedUser": 0, "userApproved": 0, "userDenied": 0},
  "funnel": {"timeZone": "Asia/Taipei", "days": [{"date": "2026-11-23", "triggered": 0, "passed": 0, "pushed": 0, "read": 0, "useful": 0, "useless": 0, "digests": 0, "reminders": 0}], "precision": null},
  "watchWakeAccuracy": null,
  "latency": {"firstToken": {"samples": 1, "p50Ms": 115, "p95Ms": 115}, "total": {"samples": 1, "p50Ms": 118, "p95Ms": 118}},
  "topTasks": [],
  "daily": [{"date": "2026-11-23", "usage": {"calls": 1, "input": 6, "output": 3, "cacheRead": 2, "cacheWrite": 0, "tokens": 11, "costUsd": null, "cacheHitRate": 0.25, "errors": 0, "aborted": 0, "fallbacks": 0, "retries": 0}, "tasks": 0, "succeeded": 0, "wakes": 1}]
}
```

</details>

## 原生通知与实时流

登录后订阅 `GET /api/events?native=1`。每个 `native` 事件给出完整快照，消失的通知应撤销。节点的 `notifications.sync.items` 使用同一结构。通知的 `id` 是不透明标识，`state` 携带插件状态。持续通知设 `ongoing: true`，未指定 `expiresAt` 时等待显式撤销。

动作共有 `id`、`label` 和可选的 `style`、`disabled`、`keepOpen`。按 [通知类型定义](../../packages/node-protocol/src/notifications.ts) 的 `type` 分派。

- `invoke` 的 `invoke` 字段提供 `nodeId`、`pluginId`、`tool` 和可选 `args`。用 JSON 请求体调用 `POST /api/nodes/:id/plugins/:plugin/tools/:tool`，成功得到 `{output: string, attachmentIds: string[]}`。服务端按注册的适配器和工具声明校验来源、参数与附件归属，客户端不能选择调用身份。
- `stream` 的 `stream` 字段提供 `nodeId`、`pluginId`、`streamId`（声明的流名）。以登录会话连接同源 WebSocket `/api/nodes/:id/streams/:plugin/:stream`，发送 `{type:"stream.start", iceServers}` 后立即用 `{type:"rtc.signal", signal}` 发送 offer 和候选。节点启动成功后客户端收到 `{type:"stream.ready", streamId}`，随后收到 answer 和候选。音频走 WebRTC。此处返回的 `streamId` 是会话 UUID。结束消息为 `{type:"stream.ended", reason}`，占用时关闭码为 4409。

## SSE 事件（`/api/events`）

连接建立后先发一次 `snapshot`（内容同 `/api/state`），之后增量推送：

| event | data | 说明 |
|---|---|---|
| `watches` | `Watch[]` | 盯梢记录变化（v1.14） |
| `ext-plugins` | `ExtPluginView[]` | 首连、重连、审批、运行状态、版本或来源轮询状态变化时整体替换（v1.17） |
| `sources` | `(SourceView \| NodeSourceView)[]` | 首次连接、重连、来源设置或状态变化时整体替换，含节点在线状态 |
| `snapshot` | 同 `/api/state` | 首次连接与重连时 |
| `timeline` | `TimelineItem` | 按 id 新增或更新条目，含用户消息回显与工具结果状态 |
| `delta` | `{ id: string; text: string }` | 主会话正在生成的回答，`text` 为**累计全文**，结束时由同 `id` 的 `timeline` 条目取代 |
| `tasks` | `Task[]` | 任务列表整体替换 |
| `pending` | `PermissionRequest[]` | 待审批列表整体替换 |
| `ledger` | `LedgerEntry[]` | 账本整体替换 |
| `busy` | `{ busy: boolean }` | 主会话是否在生成 |
| `schedules` | `ScheduledTask[]` | v1.13：创建、暂停、恢复、改期、触发或删除后整体替换。首次连接与重连由 snapshot 提供 |
| `notifications` | `Notification[]` | v1.7 新增。提醒触发、已读或反馈更新时整体替换，首次连接与重连由 snapshot 提供 |
| `heartbeat` | `{ type: "start" 或 "end", id }`、`{ type: "feedback", id, feedback }` 或 `{ type: "schedule", nextAt }` | 巡检开始、结束（含跳过或顺延）、反馈或下次时间变化。收到事件及重连后读取 `GET /api/heartbeat` |
| `memory` | `MemoryItem[]` 或 `MemoryView` | 工具、网页、整理、撤销或目标过期后推送全量列表。`/api/events?memory=entries` 的同名事件返回 `MemoryView`。连接或重连后 GET 同格式列表初始化 |
| `calendar` | `Agenda` | v1.3：日程变化时整体替换。不包含在 `snapshot` 中，重连后前端重新请求 `/api/calendar` |
| `nodes` | 同 `GET /api/nodes` | 节点连接或上报设置等变化时整体替换。前端通过 GET 初始化，并在重连时刷新 |

每 20 秒发一次注释行 `: ping` 保活。前端断线后用 `EventSource` 自动重连，并以收到的 `snapshot` 为准重建状态。

## 错误

除飞书 OAuth 回调的 HTML 错误页外，API 错误响应体为 `{ error: string }`。

## 主会话巡检

从 v1.12 起，飞书发送成功或 Web SSE 投递的未读立即通知可随下一次唤醒进入模型上下文。同一通知跨渠道只附带一次，优先保留最近的 20 条，整个附带段最多 1500 字。明细只含通知 ID、来源和标题。

`GET /api/heartbeat` 返回 `{ enabled, nextAt, intervalMs, adoption, signals, runs, report, decision, reason }`。时间戳使用 Unix 毫秒，`intervalMs` 以毫秒计。停用时 `nextAt` 为 `null`。`signals` 包含未来 48 小时到期的活跃目标数 `dueGoals`、上次巡检以来的摘要通知数 `backlog`、过去 24 小时主会话用户消息数 `userMessages24h`。`decision.mode` 为 `adaptive` 或 `fixed`，其中 `intervalHours` 和 `frequency` 表示用户覆盖值。`decision.clamped` 为 `min`、`max` 或 `null`。`reason` 解释间隔和适用的暂停、顺延或跳过规则。

初始间隔为 8 小时，按采纳率、到期目标数和摘要积压数调整，范围为 4–48 小时。需求项最多将间隔减半，`userMessages24h` 仅用于展示。默认只在本地 08:00（含）到 23:00（不含）开始，落在窗外的触发时间顺延至下一次开放。自动巡检遇忙每分钟重试，超过一小时跳过。最近半小时主会话活跃也跳过。六类线索均无变化且距上次实际巡检不足 24 小时才因内容未变跳过。首次巡检和满 24 小时的复查可以在线索为空时运行。

手动触发忽略近期活跃和内容未变，沿用开关、时间窗与每日主动预算，保留自动巡检的下次时间。遇忙返回 409，记录为 `skipped / busy`，由调用方决定是否重试。飞书引用回复计入原巡检的采纳。通知投递后 30 分钟内的主会话用户消息，以及巡检派出的任务完成且没有被拒绝的审批，也可形成采纳信号。每次实际巡检产生一个 EWMA 样本（初始 0.5，α 为 0.3）。修改反馈按原回合权重修正。显式“有用”或“没用”反馈优先。

`runs` 按最近发生的顺序返回，每次尝试均有独立 ID。

| 字段 | 含义 |
|---|---|
| `id, at, finishedAt` | 巡检 ID、开始时间、结束时间。正在运行时 `finishedAt` 为 `null` |
| `status, skipReason` | `ran / skipped / deferred`。运行时原因为 `null`，其他取值为 `disabled / outside-hours / busy / busy-timeout / recent-activity / unchanged / budget` |
| `counts` | 六类线索限长展示前的条数，字段为 `goals, memories, agenda, chat, tasks, digests`。聊天取最近八轮用户输入，记忆包含用户偏好和最近八条事实 |
| `actions` | 按执行顺序列出本轮主会话成功调用的工具，每项含 `tool`。派单、盯梢、通知、创建或取消调度附返回的 `id`。通知的 `level` 是安静时段处理后的实际级别 |
| `notified, finalReply` | 是否成功写入了面向用户的消息（立即投递），以及主会话本轮最后回复。网页时间线展示最终回复或静默草稿，巡检工具调用显示为简短提示 |
| `tokens, feedback` | 本轮主会话对话中模型报告的 token 总数（含缓存），以及对本轮的直接反馈 `useful / useless / null` |

主会话自行决定是否告知用户、派任务、开盯梢、另寻线索或什么都不做。主会话的最终正文写入立即通知。调用 `stay_silent` 后，本轮正文在网页上显示为静默草稿。巡检及其派单的请求按 `role: "heartbeat"` 计入每日主动预算，主会话的唤醒来源为 `heartbeat`。

## 盯梢

`GET /api/watches` 返回全部盯梢记录的数组。`GET /api/state` 和 SSE 首帧包含同一形状的 `watches` 字段。记录变化时 SSE 发送 `watches` 事件，数据为完整数组。

每条记录包含 `id`（也是 taskId）、`brief`、`where`、`keywords`、`thinking`、`createdAt` 和 `until`（Unix 毫秒）、`wakes`（任务唤醒批数）、`status`（running / completed / cancelled / failed）。上次拉取失败时附带 `pollError`，成功后清除。

`DELETE /api/watches/:id` 与 `task_cancel` 共用取消流程。请求使用 JSON Content-Type。取消和重复取消返回 204，未知 ID 返回 404，其他已结束的任务返回 409。

主会话以 `watch({ brief, where: { channel, chatId?, contact? }, until, keywords?, thinking? })` 创建。`channel` 是提供 `watchSource` 的已启用插件的能力 ID，为非空字符串，不限于内置的 `feishu` 和 `mail`。创建时调用对应来源的 `authorize(where)`，找不到来源时列出当前可用的盯梢渠道。`chatId` 按会话 ID 精确匹配，`contact` 忽略大小写，按来源提供的联系人 ID 或名称精确匹配。飞书建议填发送者 `open_id`，如 `ou_…`，也可以用 `chatId` 限定会话。邮件建议填发件地址，如 `sender@example.org`，不支持 `chatId`。

`until` 接受未来 ISO 时间（无偏移时按用户时区）或从现在起的分钟数。`thinking` 默认 `low`。观察时段含起点、不含终点。关键词忽略大小写，任意一个子串命中即可。

飞书长连接和收件箱新邮件可直接触发，宿主每 60 秒调用当前来源的 `poll(where, since, until)` 补拉，例如用户身份的飞书消息历史或 IMAP 收件箱。首次命中开启固定合并窗，`ALTER_WATCH_BATCH_MS` 默认为 30000。到期收尾包含尚未交付的批次。重启时已到期的记录直接收尾。主动预算用完时暂存待处理批次，到期仍无余额则失败并记账。统计按 `watch` 记录任务用量，每日主动预算计入实际 token 和每个唤醒批次一次。报告唤醒主会话时 `wakeSource` 为 `watch`。

## 模型池

模型池使用实例登录或网关会话，与 `/api/models` 使用相同的权限。自托管 Brain 可以连接本地和私网供应商。受管用户实例新增的供应商须通过公网地址校验。

| 方法 | 路径 | 请求与响应 |
|---|---|---|
| GET | `/api/model-pool` | `200` · `{ providers: ModelPoolProvider[], chains: ModelPoolChains }` |
| POST | `/api/model-pool/providers` | `{ name, baseUrl, apiKey }` → `201 ModelPoolProvider`。自动拉取 `/models`，连接失败时仍保存配置并在响应中给出 `error` |
| PATCH | `/api/model-pool/providers/:id` | `{ name?, baseUrl?, apiKey? }` → `200 ModelPoolProvider`。省略密钥时保留原值，空字符串清除密钥 |
| DELETE | `/api/model-pool/providers/:id` | `204` · 删除供应商及两条链中的对应引用 |
| POST | `/api/model-pool/providers/:id/refresh` | `200 ModelPoolProvider` · 重新拉取列表，保留已启用模型、手动添加的模型和能力覆盖。拉取失败时保留上次结果并返回 `error` |
| POST | `/api/model-pool/providers/:id/models` | `{ id }` → `201 ModelPoolProvider`。手动添加的模型默认启用 |
| PATCH | `/api/model-pool/providers/:id/models/:model` | `{ enabled?, overrides? }` → `200 ModelPoolProvider`。`overrides` 整体替换，`{}` 清除覆盖 |
| DELETE | `/api/model-pool/providers/:id/models/:model` | `200 ModelPoolProvider` · 删除模型及链中的对应引用 |
| PUT | `/api/model-pool/chains` | `ModelPoolChains` → `200 ModelPoolChains`。只能引用已启用模型，允许空链和显式的同模型重试，每个条目可选填 `thinking` |
| POST | `/api/model-pool/providers/:id/test` | `{ model? }` → `200 { ok: true }`。省略模型时优先选第一个已启用模型，请求最多生成一个 token |

```ts
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ModelPoolRef = { provider: string; model: string; thinking?: ThinkingLevel };
type ModelPoolChains = { main: ModelPoolRef[]; task: ModelPoolRef[] };
type ModelOverrides = {
  contextWindow?: number;
  maxTokens?: number;
  input?: ("text" | "image")[];
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
};
type CapabilitySource = "manual" | "provider" | "catalog" | "modelsdev" | "default";
type ModelCapabilities = Omit<Required<ModelOverrides>, "thinkingLevelMap"> & {
  id: string;
  thinkingLevelMap: NonNullable<ModelOverrides["thinkingLevelMap"]> | null;
  sources: Record<Exclude<keyof ModelOverrides, "input">, CapabilitySource> & {
    input: CapabilitySource | "learned";
  };
};
type ModelPoolProvider = {
  id: string;
  name: string;
  baseUrl: string;
  readonly: boolean;
  opaque?: true;
  key: { set: boolean; last4?: string };
  models: { id: string; enabled: boolean; thinkingLocked?: true; capabilities: ModelCapabilities }[];
  fetchedAt?: number;
  error?: string;
};
```

普通账号的 Hub 供应商带有 `id: "env"`、`readonly: true`、`opaque: true`、`baseUrl: ""`，不返回 `key.last4`。只在该供应商下将 `hub/main`、`hub/task` 显示为「服务端主模型」「服务端任务模型」。账号托管的自有模型在同一目录中按原 ID 显示。每条链中每个该供应商的模型只能出现一次。普通自有供应商继续支持显式重试。

别名的 `models[].thinkingLocked === true` 表示隐藏思考下拉，PUT 会移除该引用的 `thinking`，Hub 忽略请求中的思考覆盖。不要仅按 `provider.opaque` 隐藏，同目录的自有模型仍可调。`capabilities.reasoning` 只表示推理能力，别名的 `thinkingLevelMap` 为 null。

GET 和 Brain 调用别名前刷新 Hub 目录，失败沿用最近快照。`capabilities.input` 包含 `"image"` 表示当前首选收图，和 `contextWindow`、`maxTokens`、`reasoning` 一起随冷却变化。带图请求只在可收图成员间回退，无可用成员时返回脱敏错误。

例如，向 `PUT /api/model-pool/chains` 提交以下结构可分别设置两个方向的回退。

```json
{
  "main": [{"provider":"my-provider","model":"my-model"},{"provider":"env","model":"hub/main"}],
  "task": [{"provider":"env","model":"hub/task","thinking":"low"},{"provider":"my-provider","model":"my-model"}]
}
```

`fetchedAt` 是上次成功拉取的 Unix 毫秒。供应商发现的模型默认未启用。禁用模型时会同时移除链中的引用。路径中的模型 ID 使用 URL 编码，例如 `vendor%2Fmodel`。拉取和连通性测试的超时为 15 秒。写入参数无效返回 `400`，编辑或删除 `env` 返回 `403`，未知供应商或模型返回 `404`，重复添加模型返回 `409`。

未锁定的模型每次尝试使用当前条目的 `thinking`，再按该模型支持的档位调整。省略时沿用主会话的 `ALTER_MAIN_THINKING`（默认 `medium`）或任务的 `ALTER_TASK_THINKING`（默认 `high`）。调用方显式指定的档位优先，包括定时任务和审批判断。GET 和 PUT 响应保留条目原来的 `thinking` 字段，非法档位返回 `400`。

系统供应商 `env` 从当前进程环境读取，名称为「默认」。没有保存链时，从 `ALTER_MAIN_MODEL` 和 `ALTER_TASK_MODEL` 读取默认链，生成的条目省略 `thinking`。可刷新 `env` 的内存能力快照。密钥长度不超过四位时，响应只提供 `key.set`。配置原子保存到 Brain 数据目录的 `models.json`，供应商密钥单独加密保存到 `model-secrets.json`。旧的 `/api/models` 继续提供链上模型的能力和手动覆盖接口。

## 插件宿主能力授权（ADR-0046）

以下接口沿用登录会话。节点令牌不能管理授权。授权按 Brain 上的插件 ID 共用，节点使用原始插件 ID，外部插件使用 `ext-<id>`。各设备的启用开关仍独立生效。

- `GET /api/plugin-grants` 返回有宿主能力声明的注册插件数组，含离线节点最后的声明。同一插件合并，`enabled` 表示至少一处启用，不表示在线。能力名为 `notify | notify.live | stream | speech.asr | speech.tts | model | sync | records | schedule`，sync 默认关闭，撤权停止订阅并保留数据。
- `POST /api/plugin-grants` 使用 JSON，提交 `{"pluginId":"phone","capability":"notify.live","granted":false}`。设为 true 授予，false 收回，成功返回 200 和相同对象。重复设置幂等。参数格式错误返回 400，跨源写入返回 403，插件不存在或未声明返回 404。收回实时通知会收起该插件持续通知，收回流会停止已有连接。被拒的来源发布返回 `source.ack`，错误码 `capability_denied`；流授权失败关闭码 1008。
- `GET /api/plugin-grants/ledger?limit=50&before=42` 按序号从大到小返回最近 2000 条内的记录。thread 可选，只看同一次通话或对话的记录。首屏省略 before，后续使用上一页的 nextBefore（不含该序号），null 表示没有下一页。limit 默认 50，范围 1–100，非法参数返回 400。

列表响应示例

```json
[{"pluginId":"phone","name":"电话短信","enabled":true,"hostCapabilities":[
  {"capability":"notify","purpose":"推送短信、验证码和未接来电","granted":true},
  {"capability":"notify.live","purpose":"显示来电和接听、静音、挂断操作","granted":false},
  {"capability":"stream","purpose":"远程接听时双向传输通话音频","granted":true},
  {"capability":"speech.asr","purpose":"在线转写录音及 AI 代接来电语音","granted":true},
  {"capability":"model","purpose":"生成代接回答和通话总结，提取待办","granted":true},
  {"capability":"speech.tts","purpose":"合成 AI 代接开场白及逐轮回答","granted":true},
  {"capability":"sync","purpose":"同步最近一条录音的记录 ID 和处理状态，不含号码、音频、转写或总结","granted":false}
]}]
```

账本响应示例（limit=1）

```json
{"items":[{"id":41,"at":1797206400000,"pluginId":"phone","capability":"notify.live","nodeId":"node-1","result":"deny","reason":"not_granted"}],"nextBefore":41}
```

`at` 为 Brain 的 Unix 毫秒，`nodeId` 为插件所在节点，Brain 插件和手动更改为 null。`result` 为 grant / revoke（原因 manual、default、migration 或 uninstall）、allow（原因 null）、deny（原因 not_granted、undeclared、plugin_disabled、busy、unavailable、storage_exceeded 或 quota_exceeded）。记录文档同步、通知发布、流连接、语音调用和模型生成的授权判定，不记录消息正文、信令和后续投递结果。前端调用见 `api.pluginGrants()`、`api.setPluginGrant(body)`、`api.pluginGrantLedger(before?, limit?)`。

### 插件 AI 额度

沿用上述鉴权和同源写入规则。设置页按 pluginId 与授权列表合并。转写、合成、模型和同步分别授权，修改额度不会授予能力。

- `GET /api/plugin-grants/usage`（`api.pluginAIUsage()`）返回声明过 sync、speech.asr、speech.tts、model 的插件及额度。
- `POST /api/plugin-grants/usage`（`api.setPluginAIPolicy(body)`）完整替换 `{"pluginId":"ext-example","dailyTokenLimit":2000000,"dailyCallLimit":2000}`，200 回显。两项为非负安全整数，0 停用，默认值如上。格式错误 400，跨源 403，未声明四项中的任意一项或未知插件 404。调额不清零，下一次扣额生效。

```json
{"plugins":[{"pluginId":"ext-example","date":"2026-12-14","dailyTokenLimit":2000000,"dailyCallLimit":2000,"usedCalls":3,"usedTokens":300,"inputTokens":240,"outputTokens":60}]}
```

date 是 Brain 时区的自然日。准入检查两项已用量，结束后结算 token，不预留，并发请求可能超限。usedCalls 合计已准入的同步请求（含订阅，推送免费）、转写分段数、合成请求数以及 model 的生成轮数，每轮最多扣一次，失败不退。token 汇总当日模型报告的用量（输入含缓存）和 Hub 回传的语音结算量。语音流中断或中间代理丢弃尾部字段时，插件统计可能缺少本次 token。账本的调用记录可带 `usage: {date, usedCalls, usedTokens, dailyCallLimit, dailyTokenLimit}`，数值为本次判定后的快照。撤销 model 中止在途模型调用。

### 插件侧调用

同步和模型输出见 [ADR-0053](../adr/0053-host-sync-model.md)。只有显式订阅的连接会收到同步快照。

内置插件用 start 收到的 host，外部 worker 用 ctx。两者均提供 `await ctx.model({chain:"task", prompt})` 返回文本。chain 只接受 main 或 task，prompt 非空且最多 128000 个 UTF-16 码元。model 可另传非空 instructions（上限 4096），作为独立系统指令，调用超时 120 秒。模型调用不接受密钥、模型 ID、工具。prompt 与 messages 二选一，messages 接受 user 和 assistant 的文本，thread 用于关联账本及用量。worker 仍受清单 timeoutMs 限制，模型与同步返回宿主错误码，隐藏上游详情。

- `ctx.model(input, signal, onChunk)` 逐块回调文本并返回全文。传入 AbortSignal 取消。结构化调用 `ctx.model({...input, schema}, signal)` 直接返回 JSON 值，不能同时流式输出。schema 使用 Ajv 严格模式的 JSON Schema draft-07 对象，上限 16 KiB。错误码为 invalid_schema、structured_invalid_json、structured_schema_mismatch。已准入失败也扣额。
- `ctx.sync({op:"set",key,value})`、`ctx.sync({op:"delete",key})`、`ctx.sync({op:"read"})` 返回 `{version,documents}`。键为 1 至 128 个英数字、点、下划线或短横线。值可为 null。每插件最多 64 个键，documents 的 JSON 最多 32 KiB。Brain 按提交顺序覆盖。
- `ctx.sync({op:"subscribe"}, signal, onSnapshot)` 先回调当前完整快照，变更时整份替换。订阅保持到取消或撤权，Promise 以 cancelled 拒绝。worker 返回后订阅结束。电话插件 latestRecording 为 `{id,status}`，status 为 ready、asr_failed 或 summary_failed。

节点仅通过插件路由、来源与流连接 Brain 半边，宿主能力由 Brain 调用。模型和语音的授权记录、用量行共享 callId、nodeId、可选的 thread，失败时带 errorCode。授权被拒不会产生上游用量。

### 插件声明路由

- 节点使用 `POST /api/node/plugins/<运行时 ID>/<相对路径>`，带节点 bearer 与 JSON 对象。未认证返回 401，节点未启用对应插件返回 403。nodeId 由认证结果注入，忽略正文里的身份。GET 网页路由不能作为节点入口。
- 网页使用 `/api/plugins/<运行时 ID>/<相对路径>`，走网页登录和已有请求保护。允许 GET、POST、DELETE，POST 的 /check 留给插件管理。两类接口均按清单匹配，未知路由返回 404。POST 默认上限 1 MiB。插件返回 JSON 或有界二进制流，不能访问认证信息或任意设置响应头。
- 仓库内插件运行时 ID 等于清单 id。已安装插件使用 ext- 前缀，节点上报、通知和 API 路径使用完整运行时 ID。

### 在线语音（ADR-0049）

- 处理器在 `hostCapabilities` 中声明 `{capability: "speech.asr", purpose: "…"}` 或 `speech.tts`，逐项申请。撤销会中止该能力的在途请求，已送出的数据无法撤回。设备开关独立生效。电话默认取得转写和总结所需的模型授权，录音开关默认关闭。录音上传、删除、转写失败后的手动重试见 [ADR-0044](../adr/0044-phone-plugin.md)。
- Brain 注册处用 `pluginSpeech(app.nodes, env, pluginId)` 绑定身份，只注入需要的方法。识别用 `transcribe(wav, signal, nodeId)`，合成用 `synthesize(nodeId, { text, style? }, signal)` 或 `streamPcm(nodeId, { text, style? }, signal, write)`。write 异步消费 24 kHz 单声道 PCM16 LE 字节，宿主等待消费完成再读取。来源节点使用认证后的设备 ID，Brain 本地插件传 null。外部 worker 暂无调用入口。
- [Hub 语音接口](hub.md#托管语音) 仅限 Brain 服务端凭据。网页会话和节点令牌不能直接合成或转写。

## 设置与插件

以下接口沿用会话鉴权和 JSON 写入规则。插件列表、检测响应和 plugins 推送中的 `PluginView.status` 支持 `hint?: string` 和 `checks?: PluginCheck[]`。未配置时也显示 hint。配对码到期后刷新检测，成功后以新快照替换，账号名在检查项 detail 中。移除单独获取飞书配对状态的请求。

动作路径相对 `/api/plugins/<id>`，包含开头斜杠。若有 confirm，先显示其文字并等待确认。href 用顶层 GET 导航，route 用登录态 POST 发送 JSON `{}`，成功后刷新检测。飞书分别使用 `/oauth/start` 和 `/account/disconnect`。OAuth 回调地址继续使用 `/api/feishu/oauth/callback`，由开放平台调用。通知有 delivery 时，按 channel 查插件名并显示「投递未确认」，不要据此设置已读或已推送。

| 方法 | 路径 | 响应 |
|---|---|---|
| GET | `/api/plugins` | `PluginView[]`，按 `id` 识别 |
| GET | `/api/catalog` | `CatalogItem[]`，统一插件目录 |
| GET | `/api/capabilities/tools` | `CapabilityTools[]`，目录条目的工具声明及 `core` 内置工具 |
| PATCH | `/api/plugins/:id` | 提交 `{ enabled?, settings? }`，等待该插件重新初始化后返回完整 `PluginView` |
| POST | `/api/plugins/:id/check` | 使用 JSON 请求头，重新检查并返回完整 `PluginView` |
| GET | `/api/plugins/:id/guide` | `PluginGuide`。仅当 `PluginView.guide === true` 时请求。每个字段按纯文本原样展示，提供复制按钮。 |
| GET / PATCH | `/api/settings` | 返回 `{ approvalModel, heartbeat: { enabled, start, end, intervalHours, frequency }, compactAtTokens, workspaceRoot, config: { systemPath, userPath }, configError }`。PATCH 至少提交一个字段，`heartbeat` 支持部分修改 |
| GET | `/api/settings/history` | `200 { entries: SettingsHistoryEntry[] }`，按记录顺序由新到旧，最多 50 笔 |
| POST | `/api/settings/history/:id/restore` | 可省略请求体或发送 JSON `{}`，恢复成功返回 `200 Settings`。未知 ID 返回 404，目标内容校验失败返回 400，写入冲突返回 409 |

`heartbeat.intervalHours` 接受有限数值。响应保留用户设置的原值，实际间隔限制为 1–72 小时。`heartbeat.frequency` 接受 `more`、`default`、`less`，分别将自适应间隔乘以 `0.5`、`1`、`2`。固定间隔优先。两项未设置时返回 `null`，PATCH 传 `null` 即清除相应覆盖。

`config` 中的相对路径以实例数据目录为基准。PATCH 保存到 `config/user.yaml`。手动保存 YAML 后，Brain 在读取时重新加载，也会主动检查并重新排程。`configError` 正常为 `null`，文件无效时为错误字符串，其余字段继续显示最后一次有效设置。文件错误未修复时，PATCH 返回 `409` 以保留用户正在编辑的内容。无效补丁返回 `400`。系统默认值和算法推荐值由 Brain 写入 `config/system.yaml`。见 [ADR-0036](../adr/0036-instance-configuration.md)。

设置历史记录中，`path` 是实例目录下上一份有效 YAML 的相对路径，`diff` 是当次变更从旧版到新版的 unified diff 摘要。单条摘要最多 8192 个 UTF-16 码元，超出时 `truncated` 为 true。恢复会新建记录。

```ts
type SettingsHistoryEntry = {
  id: string;
  at: number; // Unix 毫秒
  source: "api" | "bash" | "manual" | "restore" | "migration";
  path: string; // config/.history/<id>.yaml
  diff: string;
  truncated: boolean;
};
```

`brain_bash` 的设置写入和历史复制通过原有 `GET /api/state` 的 `pending` 与 `pending` SSE 事件发送审批请求。卡片渲染 `preview.diff` 为纯文本 unified diff；`preview.fromLastValid: true` 表示当前文件无效，diff 的旧侧使用上一份有效版本。`onceOnly: true` 时显示「仅本次允许」和「拒绝」，向 `POST /api/permissions/:id` 发送 `{"decision":"once"}` 或 `{"decision":"deny","note":"可选留言"}`。旧客户端提交的宽范围允许会按本次允许处理。网页设置和恢复按钮直接使用各自的写入 API。

Shell 使用卡的 `title` 为「主会话正在使用额外能力」，正文显示纯文本 `commandLine`。`choices` 依次为 `once`（仅这次）、`window`（10 分钟内同意）、`always`（始终同意）和 `deny`（拒绝）。`always` 为 `brain` 写入现有的始终允许列表，可通过设置撤销。窗口期间，配置 diff 和能力命令的写入仍使用各自的审批。能力命令的审批卡可显示 `title`（如 `browser click`）和 `arguments`（具体调用参数），`tool` 保留原生工具 ID。

配置工具调用等待用户决定或审批过期。`config.status` 为 `applied` 时，回执含 `approvedBy: "user"`、写入前有效快照的 `historyId`（无有效快照时为 `null`），以及以点分隔的生效变更键 `changed`。文件内容相同且无需写入时返回 `unchanged`。错误回执含 `reason` 和 `nextStep`，例如 `invalid` 表示提案校验失败，`conflict` 表示审批摘要缺失、文件或目标版本与预览不符，`denied` 表示用户拒绝，可带 `note`。`expired` 表示审批过期，`reverted` 表示通用 Bash 命令意外修改配置后已还原，`failed` 表示读写失败。审批拦截会把 JSON 回执附在工具错误文本里。

`workspaceRoot` 默认是 `~/AlterWorkspace` 对应的绝对路径，可设置为绝对路径或以 `~/` 开头的路径。本地新任务首次使用时创建根目录和独立任务目录，本地 CLI 转接器在任务目录中启动命令。派单可指定既有目录作为 `cwd`，续接沿用原任务的目录。任务报告和账本文件引用最多添加 50 条新增或修改的文件绝对路径，报告正文标明余下数量。

`compactAtTokens` 是正整数，默认 400,000 token。小窗口模型会按实际窗口预留回复空间。在 1,000,000 token 窗口下使用默认值时，估算上下文超过 395,904 token 可启动后台压缩，超过 400,000 token 时下一次生成等待压缩。盯梢任务关闭自动压缩。

插件视图含 `id, name, provides, settings, enabled, values, status`。`provides.channels/capabilities/sources/skills` 分别列出用户渠道、工具能力、消息来源和技能名称，均为字符串数组。停用插件仍返回其 `provides.skills` 声明。飞书、邮件、浏览器、日历、模板消息来源的标识符依次为 `feishu, mail, browser, calendar, sources`。每个表单字段含 `key, label, type, required, help`，可带 `default`，select 可附 `options`。以下请求保存飞书配置并启用插件。

```json
{"enabled":true,"settings":{"ALTER_FEISHU_APP_ID":"cli_example","ALTER_FEISHU_APP_SECRET":"example-only"}}
```

`values` 按字段 key 返回实际使用值。secret 只返回 `{"set":true}` 或 `{"set":false}`。App ID 等普通文本完整返回，未填且无默认值时为 `null`。PATCH 的 `null` 清除本地覆盖，回退到环境变量，再回退到字段默认值。内置插件开关和一般字段用 `plugins.<id>.enabled`、`plugins.<id>.<settings[].key>` 写入 `config/user.yaml`，同名旧值继续作为回退。密钥通过既有 PATCH 按值加密到实例的 `secrets.json`，并从 YAML 与其历史中排除。已审批的社区插件可在 `plugins.ext-<id>.enabled` 覆盖开关，社区 manifest 当前只声明密钥字段。未知插件返回 404，未知字段、非法类型及空补丁返回 400。连接失败时配置仍保存，响应为 200，原因见 `status.detail`。

`status.state` 为 `off | needs-config | connecting | ok | error`，可带 `detail` 和 `checks: { id, label, ok, detail? }[]`。缺少必填项时进入 `needs-config`。配置就绪后飞书报告凭证、WebSocket、机器人配对和用户授权，邮件分别验证 IMAP 登录与 SMTP。浏览器插件按在线节点汇总，每台电脑一项检查，标签包含电脑名和后端模式。至少一台启用的电脑通过检查时返回 `ok`，`detail` 列出可用电脑和浏览器。在线电脑全部关闭浏览器或启用的后端尚未就绪时返回 `needs-config`。浏览器管理接口仍可查看该节点的原始检查项。飞书引导优先使用配置的回调地址，否则从当前 HTTP(S) 请求的访问地址推导；OAuth 授权和换取令牌使用同一地址。

`plugins` SSE 事件携带与 GET 相同的完整数组，首次连接、重连或插件状态变化时发送。客户端整体替换。巡检保存后即时更新原有 `heartbeat` 视图和调度事件。时间使用服务配置的时区，格式为 `HH:MM`，支持跨午夜，起止必须不同；停用后 `nextAt` 为 null。审批模式支持 `on / off`，默认开启。

原生插件按声明接入宿主，见 [ADR-0027](../adr/0027-plugin-host-decoupling.md)。

- 用户渠道由 `surface` 声明稳定的 `id` 和可选的 `label`。宿主在启动 Surface 前注册，在启动失败或停止后注销。网页和命令行内置，飞书插件注册 `feishu`，邮件插件只提供能力和消息来源，不注册用户输入渠道。用户输入写入时保存渠道身份和标签，不随插件停用而改变。`Notification.channel` 存渠道 ID，不限于内置渠道。
- HTTP 由插件声明 `routes` 的方法、路径和处理器，`setupWeb` 可在缺少凭证或停用时提供配置入口。宿主统一执行网关、会话和 JSON 写入检查。精确路径 `GET` 回调可声明 `publicCallback` 免会话 Cookie，网关模式下仍需通过网关认证。飞书插件自行验证一次性 OAuth state。
- SSE 由插件声明 `sse` 的事件名、快照和订阅函数。首连默认发送快照，也可关闭首连推送，由客户端先走 HTTP（如日历）。替换或卸载时解除旧订阅，并向已连接的客户端发送新快照或清空值，默认清空值为 `null`。`externalDelivery` 声明外发能力，用于确定通知漏斗是否等待外发回执。
- `watchSource` 提供盯梢鉴权和补拉，`agenda(days)` 提供巡检日程（只读首个可用插件），`scheduleEvents.get/subscribe` 提供事件定时任务的查询和订阅。兼容旧的 `calendarEvents` 声明。
- `NativePluginDescription.skills` 可声明插件包内各技能目录的绝对路径。插件启用即注册这些目录，缺少连接配置时仍可读取设置技能。停用插件会移除这些目录。

活跃盯梢保留原任务 ID 和拉取进度。来源插件重新配置后，下次补拉使用当前实例。停用期间拉取失败会记录 `pollError`，在观察期内重新启用且授权可用时，从上次成功拉取的位置继续。

### 统一插件目录

`GET /api/catalog` 采用现有网页会话鉴权，返回当前账号可见的内置插件、模板和节点消息来源、Brain 转接器、节点的转接器和浏览器，以及社区插件。节点来源和原生插件在离线期间依然列出。前端使用 `api.catalog()` 读取。详情和管理操作仍使用各类原有接口。

```ts
type CatalogItem = {
  id: string; name: string; description?: string;
  kind: "builtin" | "source" | "mcp" | "cli" | "http" | "native" | "community";
  placement: { type: "brain" } | { type: "node"; nodeId: string; nodeName: string };
  registers: { mainTools: number; taskTools: number; sources: number; channels: number; skills: number };
  enabled: boolean; state: "ok" | "needs-config" | "error" | "off" | "pending"; detail?: string;
  online?: boolean; adapterId?: string;
};
```

Brain 内置插件、转接器和社区插件使用 `/api/plugins` 中的标识符，消息来源使用 `SourceView.id`，节点插件使用节点摘要中的 `capabilityId`，节点浏览器使用 `browser-<nodeId>`。尚未建立连接的转接器和待首次批准的社区插件显示为 `pending`。计数对应已注册的项目。模板来源分别计入各自条目，停用来源宿主时其条目随之显示为 `off`。目录响应省略配置和密钥。

`registers.skills` 统计已启用插件声明的技能名称。技能只计在 Brain 条目，即使浏览器工具全部由节点提供。停用插件时该计数为 `0`。单项技能停用或用户同名覆盖保留插件的注册计数。

### 能力工具清单

`GET /api/capabilities/tools` 是只读接口，鉴权和可见范围与 `/api/catalog` 相同。响应按目录顺序为每个条目返回一个相同的 `id`，末尾追加 `{ id: "core", tools: [...] }`。类型从 `packages/core/src/plugin-settings.ts` 导出。

```ts
type CapabilityTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  effect?: string;
  usedBy: ("main" | "task")[];
};
type CapabilityTools = { id: string; tools: CapabilityTool[] };
```

`name` 使用 Brain 注册工具时的完整名称。节点浏览器条目的 `id` 带节点后缀，任务工具名称为 `browser_*`，`usedBy` 为 `["task"]`。主会话通过 `brain_bash` 调用 `browser`；节点配置通过主会话工具 `browser_setup`。同名工具在不同节点可以有不同参数和审批效果，应以对应节点条目为准。`parameters` 保留完整的原始 JSON Schema，Playwright 工具会附加路由用的 `node` 参数。`effect` 是动作策略或工具声明中的效果，例如 `read`、`write`、`irreversible`。工具调用时仍按参数应用实际审批策略。

`core` 从当前实例为主会话、本地普通任务和盯梢任务注册的内置工具生成。其他目录条目已声明的同名工具保留在原条目。`usedBy` 标明注册在哪类会话。启用租用时才注册 `enable_tool`。有实例目录的独立、本地和云端管理员 Brain 在支持 Bash 的平台上为主会话默认注册 `brain_bash`。`sleep` 仅用于盯梢任务。清单中的 `finish` 展示普通任务的 `summary`、`refs` 和可选 `headline` 参数。盯梢任务使用同名工具的 `report` 和可选 `refs`。

停用、未就绪和待批准的条目保留可取得的工具声明。节点仅上报工具名称时，响应使用空字符串作为 `description`，使用 `{}` 作为 `parameters`，并省略未知的 `effect`。消息来源和没有工具声明的条目返回 `tools: []`。当前状态和注册计数见 `/api/catalog`。

## 技能

这些接口使用实例的 Web 登录或网关会话，JSON 错误统一为 `{ error: string }`。技能名称使用小写字母、数字及分隔用的连字符。文件路径相对于技能根目录，可含多级子目录。通用实例的列表、文件读取和复制遵守 frontmatter 的 `admin_files` 限制。

```ts
type SkillSummary = {
  name: string;
  description: string;
  source: "builtin" | "user";
  pluginId?: string;
  overrides: boolean;
  enabled: boolean;
  locked: boolean;
  files: string[];
  updatedAt: number | null;
  updatedBy: "user" | "alter" | null;
  error?: string;
};
type SkillVersion = { id: string; at: number; by: "user" | "alter" };
```

`files` 列出 `SKILL.md` 以外的相对路径。`updatedAt` 和 `at` 使用 Unix 毫秒。内置技能和直接在磁盘上编辑的技能没有已知作者，`updatedBy` 为 `null`。`enabled` 反映停用名单，格式无效的技能会显示 `error` 并从主会话和节点导出中跳过。`alter` 为锁定技能。

插件技能沿用 `source: "builtin"` 的只读和复制行为，并附带 `pluginId`，例如 `{"source":"builtin","pluginId":"browser"}`。停用插件后，其技能从列表、主会话目录和节点导出移除。用户复制后得到 `source: "user"` 的独立技能。同名用户技能优先，`overrides` 表示当前是否存在被覆盖的内置或插件技能。

| 方法 | 路径 | 请求与响应 |
| --- | --- | --- |
| GET | `/api/skills` | `200 { dir: "skills", skills: SkillSummary[] }` |
| GET | `/api/skills/:name` | `200 SkillSummary & { content: string }`，含完整 frontmatter |
| GET | `/api/skills/:name/files/*path` | `200 { path, content }`，仅限不超过 256 KB 的 UTF-8 文本 |
| PUT | `/api/skills/:name` | `{ content }`，创建或更新用户技能，返回 `200 SkillSummary` |
| PUT | `/api/skills/:name/files/*path` | `{ content }`，创建或更新用户技能文件，返回 `200 { path, content }` |
| DELETE | `/api/skills/:name/files/*path` | 删除用户技能附件，返回 `204` |
| DELETE | `/api/skills/:name` | 删除用户技能，返回 `204`。存在同名内置或已启用插件的技能时恢复显示该技能 |
| POST | `/api/skills/:name/copy` | 无请求体，复制内置或已启用插件的技能及可见附件，返回 `200 SkillSummary` |
| PATCH | `/api/skills/:name` | `{ enabled: boolean }`，更新 `config/user.yaml` 的 `skills.disabled`，返回 `200 SkillSummary` |
| GET | `/api/skills/:name/history` | `200 { entries: SkillVersion[] }`，由新到旧，保留最近 20 份 |
| GET | `/api/skills/:name/history/:id` | `200 SkillVersion & { content: string }`，读取该版本的完整 `SKILL.md` |
| POST | `/api/skills/:name/restore` | `{ id }`，恢复整个用户技能目录并保留替换前的版本，返回 `200 SkillSummary` |

写入 `SKILL.md` 时，frontmatter 的 `name` 必须与路由名称一致。无效请求体、名称或路径、删除 `SKILL.md`、修改锁定技能返回 `400`。查无技能、附件或版本返回 `404`。直接修改内置技能、重复复制或用户配置存在解析错误时返回 `409`。附件超过 256 KB 或读取到二进制内容时返回 `415`。没有 `SKILL.md` 的无效目录和历史版本以空字符串返回 `content`。删除用户技能后仍可按名称查看与恢复其历史。

## 模板消息来源

所有接口沿用 Web 会话鉴权。写请求使用 JSON Content-Type。

| 方法 | 路径 | 请求与响应 |
|---|---|---|
| GET | `/api/plugins/sources/templates` | 返回 `SourceTemplate[]`。每个模板含 `template, name, fields`，字段使用 `PluginField` |
| GET | `/api/sources` | 返回 `(SourceView \| NodeSourceView)[]`，包括已停用的实例 |
| POST | `/api/plugins/sources/preview` | 提交 `template, params`，返回 `200 { samples }`，最多三条。试拉期间不保存配置、进度或消息 |
| POST | `/api/plugins/sources/items` | 提交 `name, template, params, intervalMinutes?, enabled?`。试拉成功返回 `201 { source, samples }`，失败不创建实例 |
| PATCH | `/api/plugins/sources/items/:id` | 可修改名称、启用状态、间隔及部分参数。返回更新后的 `SourceView`。模板类型固定 |
| DELETE | `/api/plugins/sources/items/:id` | 删除实例、凭证和轮询进度，返回 204 |

`enabled` 默认 true，`intervalMinutes` 默认 30，最小 5。参数非法返回 400，实例不存在返回 404，试拉遇到网络、上游 HTTP 或内容格式错误返回 502。生产拉取只允许 HTTPS，拒绝 URL 内嵌凭证及 HTTP 重定向。每个响应最多 2 MiB，整个拉取限时 15 秒。

| 模板 | 参数 | 样例条目 |
|---|---|---|
| `rss` | `url` | RSS 2.0 和 Atom 提取 `id, title, url`，可附 `publishedAt, body`。日期保留来源格式，摘要去 HTML 后最多 500 字符 |
| `json` | `url, itemsPath?, idField, titleField, urlField, bodyField?, headers?, secrets?` | 列表与字段支持点路径。列表路径省略或为空时使用根数组。数字 ID 转为字符串，相对链接按接口地址解析 |
| `github` | `token` | 读取 GitHub 通知，条目含 `id, repo, type, title, url`。issue、PR 等链接指向网页版，缺少主题地址时回退到仓库 |

JSON 请求头可引用本实例的命名密钥。例如：

```json
{"template":"json","name":"项目公告","params":{"url":"https://example.org/news","itemsPath":"data.items","idField":"id","titleField":"title","urlField":"url","headers":{"Authorization":"Bearer ${secret:api}"},"secrets":{"api":"example-only"}}}
```

实例与进度使用数据目录中的插件加密存储。对外视图中，GitHub token 和 JSON 的每个请求头值、密钥值均以 `{"set":true}` 表示。PATCH 省略字段会保留旧值，提交 `headers` 或 `secrets` 会整体替换对应的映射，空对象可清除映射。

模板来源与自写插件来源复用 `@alter/plugin-sdk/poller`。每批按 ID 去重，最多保留 1000 个已确认的 ID。对本批已知但不在窗口内的条目，保存首个 ID、条数和按顺序计算的 SHA-256 指纹。下一批滤去窗口内的 ID 后，匹配同样的连续片段即可去重。上游重排窗口外的历史时，已淘汰的 ID 仍可能再次进入分诊。

启用状态下，新建实例的试拉同时建立基线，不推送已有条目。单独重新启用实例或修改拉取参数后，下一次成功拉取重建基线。重启服务或热重载整个插件会继续使用已保存的基线、去重记录和下次轮询时间。新条目逐条投递，携带 `source = "feed:<实例名>"`、`author = "external"` 和 `untrusted = true`。轮询结束时保存已确认进度，投递中途失败也保留本轮已确认的条目。模板来源不会合并大批次，也不会因连续返回无效数据而自动暂停。

`status.lastPollAt` 和 `status.nextPollAt` 为 Unix 毫秒。实例停用时 `nextPollAt` 为 null。全插件停用会暂停计时器。`todayCount` 是按服务时区计算的当日已送入分诊条数。`error` 在成功后为 null，失败时返回安全的错误原因。连续失败按实例间隔的 2、4、8 倍退避，最高 64 倍。GitHub 仅在整批成功后更新供下次条件请求使用的 `Last-Modified`，304 不投递新条目。调度间隔同时不得低于 `X-Poll-Interval`。

SSE 在连接、重连、实例配置或轮询状态变化时发送 `sources`，数据与 `GET /api/sources` 相同。增删或重命名实例也更新 `plugins` 事件，模板插件的 `provides.sources` 按创建顺序列出实例名称。

## 自写插件

| 方法 | 路径 | 输入与结果 |
|---|---|---|
| GET | `/api/ext-plugins` | 返回 `ExtPluginView[]`，含待审批、当前 SHA、历史版本、连续失败次数和来源进度摘要 |
| POST | `/api/ext-plugins/install` | `{"path":"/absolute/package"}`。201 返回 `{manifest,sha,directory,codeUrl,dependencies,summary,permissions,expanded,removed}`。首次安装与升级都需亲批 |
| POST | `/api/ext-plugins/:id/approve` | `{"sha":"…"}`。只批准当前待审批 SHA，重新校验目录内容，成功返回 204 |
| POST | `/api/ext-plugins/:id/reject` | `{}`。撤回待审包，204 |
| POST | `/api/ext-plugins/:id/rollback` | `{}` 回到上一版本，或用 `{"sha":"…"}` 指定历史版本。同步恢复该版本 KV 和来源进度，204 |
| POST | `/api/ext-plugins/:id/disable`、`…/enable` | `{}`。停用或启用已批准版本，204。隔离版本须更换代码 |
| DELETE | `/api/ext-plugins/:id` | 删除安装记录、版本、状态及密钥，204 |

以上沿用 Web 会话 Cookie 和 JSON 写接口。待审批记录无期限，独立于任务审批模型。
SSE 首连和变更发送 `ext-plugins`，数据与 GET 相同。已安装版本同时出现在 `plugins`，标识符为 `ext-<id>`。
借用能力的 broker 审计记录含 `borrower`，值为清单中的插件 ID。
密钥经已有的 `PATCH /api/plugins/ext-<id>` 写入 `settings`，读取只返回 `{set:boolean}`。

```ts
type ExtPluginView = {
  id: string; status: "pending" | "enabled" | "disabled" | "paused" | "quarantined"; active: string | null;
  manifest: ExtPluginManifest; failures: number;
  sources: { name: string; paused: boolean; invalid: number; next: number;
    lastPollAt: number; nextPollAt: number | null; todayCount: number; error: string | null }[];
  versions: { sha: string; version: string }[]; pending: ExtPluginProposal | null;
};
```

`sources` 列出当前安装版本的来源。轮询时间为 Unix 毫秒，尚无记录时 `lastPollAt` 为 0。`next` 是兼容旧客户端的原始时间值，初始值为 0。插件未启用或该来源已暂停时 `nextPollAt` 为 `null`，否则返回同 `next` 的值。`invalid` 是连续无效结果数，`error` 在成功后清为 `null`。

### 清单与安装

包入口是 `index.mjs`，从 `@alter/plugin-sdk` 导入 `definePlugin`，默认导出 `Plugin` 对象。`tools`、`sources`、`init?(ctx)` 和 `close?()` 都可省略，两个生命周期钩子可以同步或异步。工具签名为 `(args, ctx)`，来源为 `(ctx)`，返回含 `id`、`title` 和可选 `url`、`body`、`repo`、`type`、`publishedAt` 的条目数组。

安装响应、待审批列表和 SSE 的提案均通过 `manifest.tools[]` 提供工具的 `name`、`description` 和 `effect`。升级时核对 `pending.manifest` 中的新版本。清单 apiVersion 为 1，name 为显示名称，brain.entry 为包内相对入口，工具效果只接受 `read / write / irreversible`。输入输出使用显式类型 JSON Schema 子集，支持 properties、required、additionalProperties、items、enum 和 description。未知关键字在安装时拒绝。
清单可省略 `network` 和 `requires`。`network` 的每项包含主机、HTTP 方法和字面路径前缀，仅作展示和版本差异比较。`requires` 为字符串数组，每项写明所需的外部程序或设备及用途，例如 `["adb（查询设备）", "已连接的安卓手机"]`。

`summary` 为多行文本。首行固定为「此插件以你的权限运行，可以读写文件、联网、执行命令」。其余列出插件说明、直接 npm 依赖、外部程序或设备、声明的网络用途、密钥用途、工具及其副作用、消息来源、借用能力和代码目录。`codeUrl` 是源目录的本地文件 URL。`dependencies` 将直接依赖名映射到 package.json 声明的版本或来源。

安装先将包复制到 Alter 数据目录内的待审批副本。有 npm 依赖必须提供 `package.json` 和 `package-lock.json`。有锁文件即在副本中执行 `npm ci --ignore-scripts`，失败则安装接口返回 400。审批绑定规范化文件路径和内容的 SHA-256，覆盖代码、包元数据和锁文件。源目录已有的 `node_modules` 不参与复制或哈希。批准时复核代码，启用 npm 在待审批副本中安装的依赖。每次运行前校验代码哈希，依赖目录沿用安装结果。旧沙箱版本需在新权限说明下重新亲批。

### 常驻进程与调用

每个运行时中，每个已启用插件的当前版本在首次调用时按需启动一个 Node 子进程，工具与来源复用同一模块实例。并发首调等待同一个 `init(ctx)`。宿主和 worker 通过 stdio JSON-RPC 以 `callId` 复用连接，工具和不同来源可以并发执行，同名来源不可重入。`AsyncLocalStorage` 将 SDK 调用关联到当前调用的 broker 和权限，即使使用 `init` 时保存的 `ctx` 也是如此。每次调用有独立的超时、取消信号和最多 512 次宿主 RPC，单帧上限为 4 MiB。同步阻塞仍会占住同一进程的事件循环。

停用、重载（含升级与回滚）、设置或密钥变更、熔断及关闭运行时都会停止旧 worker。宿主发关闭帧，让 worker 调用 `close()` 释放连接，最多等 500 ms，之后用 `SIGKILL` 兜底。取消单次调用会立即结束等待并撤销本次宿主 RPC，未能在原期限内返回才会重置 worker。调用超时、进程崩溃或 RSS 超限会中止该进程中的在途调用，后续按需重启。`resources.memoryMB` 约束 V8 老生代和进程 RSS，独立线程每 100 ms 采样 RSS。插件自行启动的外部程序不计入该进程的资源限制。代码哈希不符时隔离该版本，计入工具连续失败的次数达到 5 次时暂停插件，来源失败单独计数。一次性 `run()` 入口仍保留，常规宿主调用使用常驻进程。见 [ADR-0028](../adr/0028-persistent-plugin-runtime.md)。

### 来源轮询

自写插件来源复用 `@alter/plugin-sdk/poller` 的基线、1000 个 ID 窗口及窗口外指纹去重。第一次成功拉取只建立基线，不投递。之后每批前 20 条新条目逐条投递，其余合成一条「另外 N 条更新」。事件标记为 `author = "external"`、`untrusted = true`，`source` 为 `feed:<来源名>`。每次确认投递后保存去重进度，再尝试下一次投递。正常停止或部分投递失败后，从未确认条目继续。事件写入与断点保存独立提交，两者之间崩溃时，最后一次投递可能以相同事件引用重试。

每个来源独立退避。失败后按 `minIntervalSeconds` 的 2、4、8 倍延后，最高 64 倍。连续 3 次返回无效结构只暂停该来源并通知用户。`todayCount` 按应用时区统计已确认的来源条目数，不是通知数，汇总投递成功后计入其包含的全部条目。独立运行时未指定时区时用系统时区，无法取得时用 UTC。

### 密钥与 HTTP 代发

`pluginEnvironment` 只继承 `PATH`、`HOME`、`LANG`、`TMPDIR`、`TEMP`、`TMP`、`SYSTEMROOT`、`USERPROFILE`，剔除与声明密钥同名（名称比较忽略大小写）或含已知非空密钥原文的变量。服务端在全部声明密钥配置后才注册工具和调度来源。

`ctx.secrets.list()` 返回当前清单中的密钥名。`ctx.secrets.get(name)` 仅可读取已声明的名称，未配置时返回 `undefined`。以字符串作为名称发起的读取（包括尝试读取未声明名称）记入 `audit.jsonl`，只记录插件 ID、密钥名和调用名。密钥名若含已配置密钥原文则脱敏。只有 `secrets.get` 的成功响应可以在宿主 RPC 中携带密钥明文。

`withholdCredentials` 查找已配置非空密钥的字面子串，检查 JSON 的键、未转义的字符串值和序列化结果。它在调用参数送入 worker 前、宿主执行普通 RPC（包括 KV、借用、日志和 HTTP 代发）前、返回普通 RPC 响应时，以及工具结果或来源数据交给调用方前拒绝含密钥的数据。插件抛出的错误和宿主 RPC 拒绝不回传原始异常，运行时若发现错误消息含密钥，也会替换为通用错误。该检查不识别任意编码或变形，不是沙箱。插件仍以用户权限运行，可以直接使用 `fetch`、`fs` 和 `child_process`，也能自行使用读到的密钥。

`ctx.http.request` 可通过 `secretHeaders` 中的 `${secret:名称}` 由宿主代填声明的密钥。代发拒绝请求参数中的密钥原文，并额外检查 URL、解码后的路径和查询及每次跳转的目标，不回传含密钥的响应正文。跨源跳转清除请求头，有请求体时不允许跨源跳转。代发限制公开 HTTPS 地址、超时、响应大小和频率，每插件每分钟最多 60 跳。只读调用限无请求体的 GET/HEAD。宿主记录代发决策，直连请求不经过这些检查。

## 反馈闭环

回访已暂停。历史题库中每次出题都有独立的 `id`，两个渠道使用同一个 ID 作答。`candidateId` 标识题库条目，`batch` 标识同组出题。时间戳单位为 Unix 毫秒。

| 方法 | 路径 | 请求与结果 |
|---|---|---|
| GET | `/api/feedback` | `FeedbackView` 含待答 `pending`、历史 `history` 和 `changes`。题目含选项、来源、原因、结构化效果、出口、出题时间。历史记录含作答时间、选项、补充文字与 `changeIds`。 |
| POST | `/api/feedback/:id/answer` | `{"options":["部分对"],"other":"只在周末"}`。成功返回 204。单选最多选一项，多选可选多项。允许其他时可以只提交文字。使用该题实际显示的选项。猜测选“部分对”须写下修正；选“不对”并补充文字会修正条目，只选“不对”会删除。 |
| POST | `/api/feedback/:id/skip` | `{}`，返回 204。 |
| POST | `/api/feedback/more` | `{}`，暂停期间返回空数组。 |
| POST | `/api/feedback/changes/:id/undo` | `{}`，返回 204。按变更 ID 回退，并在历史记录中追加逆向变更。 |
| GET | `/api/feedback/stats` | `FeedbackStats`，含全部历史统计、对应指标的变更前后样本及每周产品反馈。 |
| GET | `/api/feedback/export` | 下载 `alter-weekly-feedback.json`，内容是 `FeedbackWeek[]`，含周汇总和用户针对新功能提交的选项与补充文字。 |

以上接口沿用会话登录和 JSON 写请求。选项非法返回 400，ID 不存在返回 404，题目已失效、另一端已提交不同答案、撤销会覆盖较新改动时返回 409。重交同一答案、重复跳过或重复撤销返回 204。SSE 在首次连接、重连及变更时发送 `feedback`，载荷与 GET 一致。内存库和主事务分别落盘期间可见短暂的 `applying` 状态，启动时继续完成。

`effect.kind` 取 `memory`、`param` 或 `metric`。记忆变更通过 `memoryAction` 区分确认、修正、删除等操作，并引用 `memoryChangeId`，可在记忆历史中查看完整快照。参数变更给出键、前值、后值；分诊和权限说明另有来源或工具 `scope`。撤销记录含 `undoOf`，原记录含 `undoneBy`。部署目录的 `feedback.sqlite` 提供可直接查询的 `feedback_questions`、`feedback_issues`、`feedback_changes` 和 `feedback_param_changes`。这些表从主事务的已提交状态恢复。

暂停期间取消每周回访调度，手动取题和报告均停止出题。已有待答题仍可作答或跳过，历史记录、撤销和统计接口继续可用。旧的 `reportFrequency` 偏好保留在存储中。

改写题的 `optionMap` 将显示选项映射到原选项，参数效果的 `mapping` 直接以显示选项为键。某题映射验证失败时使用该题模板。带补充的猜测修正会合并为短标题和完整正文，模型不可用或输出无效时按用户原话保存，均可撤销。

回答率与跳过率的分母是实际出题次数，含待答和已失效题。按来源和单选、多选分别汇总。猜测确认率为回答“对”的次数除以猜测题的作答次数。“部分对”计入分母。满意度按不满意、一般、满意记为 1–3，有用率按有用、没用记为 1、0。“还没看”和单独填写的其他文字保留在历史中。撤销保留作答事实和原始变更数，已撤销的指标样本退出时间序列。变更前后各取七天，同时返回样本数，缺少样本时均值为 null。每周汇总按配置时区的周一分组。

事件通知可带原始事件类别 `category`。新分诊偏好用来源和类别的 JSON 二元组字符串作键，旧记录沿用来源名。无需主事务时也可通过 `await app.settings.feedback()` 读取回访参数。参数答案与当前值相同且没有新的记忆变更时，`changeIds` 为空。

飞书使用卡片 JSON 2.0 表单。提交按钮通过 `card.action.trigger` 回传整张表单，服务端核对已配对的用户和已发送卡片的消息 ID。[飞书表单容器](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/containers/form-container)

## 唤醒、定时安排与近况报告

- `GET /api/schedules`、`GET /api/state` 和 `schedules` SSE 中的每项都提供 `type: "reminder" | "task" | "wake"`。保留同值的旧字段 `action` 供现有客户端读取。旧安排保留 ID、暂停状态和到期时间。三个类型分别直接通知、直接派任务、唤醒主会话。
- 主会话通过 `schedule_create({ type, trigger, brief, thinking?, continue_from? })` 创建，`schedule_list({})` 查看，`schedule_set({ id, trigger?, brief?, thinking?, status? })` 修改。状态接受 `active | paused | deleted`。任务中断工具为 `task_stop`，可用 `dispatch_task` 的 `continue_from` 接续。
- `GET /api/heartbeat` 增加 `report: { intervalDays, activeDays, time, nextAt, paused }`。活跃天数按用户时区统计最近七个日历日，计入聊天、审批、通知读回执与反馈、Web 登录和显式写操作。SSE 重连和后台轮询不计入。每晚检查一次，`intervalDays` 固定为 1。首次检查在安装后的第一个报告时刻。时间采用 `ALTER_REPORT_TIME`（默认 21:00），落在巡检窗外时取窗内时刻。`nextAt` 为 Unix 毫秒，长期无互动或在下次报告前将进入暂停时为 null。连续 168 小时无互动时暂停巡检和报告。恢复互动后继续晚间检查。巡检跳过原因增加 `inactive`。
- `heartbeat` SSE 增加 `{ type: "report", report }`，报告设置变化时同步。重连时读取 `GET /api/heartbeat`。唤醒统计增加 `triage` 和 `report-due` 两种来源。主会话决定是否将分诊的 now 事件转告用户，投递规则见 v1.25。报告通知的 source 为 report。分诊事件保留在通知记录中，漏斗的 pushed 仅将有投递凭据的历史 now 事件算作已推送。
- 自上次发送报告以来，任务账本中至少有两个不同的已完成任务才生成报告。摘要消息不计入门槛。任务和摘要游标在主会话显式发送报告时一并推进，未发送的内容留到下次检查。
- 报告从通知中心取出游标之后仍保留的摘要，排除报告自身。任务模型低思考强度调用一次，忽略低价值通知、按主题合并为中文短句，每行末尾附经核对的来源 ID（优先用 `ref`）。模型失败、超时或格式无效时沿用原始摘要行。主会话可用只读工具 `digest_source({ ids: [...] })` 查看对应的来源、标题、完整正文、引用和时间。
- `ALTER_DIGEST_TIME` 已废弃。目标复查和固定每日摘要停止调度，审批最终过期通过任务报告反馈。历史统计仍可含 goal 角色。

## 主会话租用统计

`GET /api/state` 的 `leases[].capability` 在整组租用时为能力名（如 `mail`），单动作租用时为 `能力名/动作名`（如 `mail/read`）。

`GET /api/stats` 新增 `leases`。按成功取得租约的时间筛选，续租另计一次；拒绝、超时和常驻工具不计入。拒绝与超时仍可从审批记录查看。升级前的租用没有历史明细。

- `count` 是租约数。`byTool` 按实际注册的工具名计算被租次数，整组租用时组内每个工具各计一次。
- `items` 按取得时间倒序，含租约 ID、能力、工具列表、理由、时间、发起回合的 `wakeId` 和是否经用户批准（`approved`）。`calls` 是该租约下 Broker 已放行的调用数；`succeeded` 和 `failed` 是已收到结果的成功和失败数。审批挂起、拒绝和恢复重放不增加调用数。单动作与整组租约重叠时，调用归单动作租约。
- `dispatchAfterLeaseRate` 是有效期内主会话成功执行过 `dispatch_task` 的租约占比，分子按租约去重。并存租约可关联同一派单，指标不判定派单原因。两项比例的分母均为 `count`，零分母返回 `null`。
- 用 `wakeId` 和 `useWakeIds` 分别关联取得租约及实际使用工具的回合，按去重后的回合 ID 从 `wakes.items[].usage` 取主会话 token。派单次数、任务 token 和结果见 `tasks`。同一回合可能同时租用和派单。

## 工具转接器

网页使用现有会话 Cookie。所有写请求带 `Content-Type: application/json`。

| 方法与路径 | 请求体 | 成功响应 |
|---|---|---|
| `GET /api/adapters` | — | `200 AdapterView[]` |
| `POST /api/adapters` | `{ id, kind, name, config, secrets? }` | `201 AdapterView`，默认启用，已尝试发现工具 |
| `PATCH /api/adapters/:id` | `{ name?, enabled?, config?, effects?, secrets? }` | `200 AdapterView`，立即更新注册 |
| `POST /api/adapters/:id/refresh` | `{}` | `200 AdapterView`，启用时重新发现 |
| `DELETE /api/adapters/:id` | 可省略 | `204`，清理注册、连接、重连定时器和该项的密钥 |

`id` 为 1–48 个小写英文字母、数字或短横线，跨种类唯一。配置字段无效返回 `400`，未登录返回 `401`，未知 ID 返回 `404`，ID 冲突返回 `409`。连接或发现失败时，配置仍保存，响应的 `status.state` 为 `error`，原因见 `status.detail`。失败或停用期间保留最近一次成功发现的快照，停止提供对应工具。

```ts
type Effect = "read" | "write" | "irreversible";
type Strings = Record<string, string>;
type Definition =
  | { kind: "mcp"; config: { transport: "stdio"; command: string; args?: string[]; env?: Strings; readOnly?: boolean }
                         | { transport: "http"; url: string; headers?: Strings; readOnly?: boolean } }
  | { kind: "cli"; config: { command: string; args?: string[]; env?: Strings; cwd?: string; help?: string; timeoutMs?: number;
                            effects?: { read?: string[][]; irreversible?: string[][] }; readOnly?: boolean } }
  | { kind: "http"; config: { spec: string | Record<string, unknown>; baseUrl?: string; headers?: Strings } };
type AdapterView = Definition & {
  id: string; name: string; enabled: boolean; capabilityId: string;
  status: { state: "connecting" | "ok" | "error" | "off"; detail?: string };
  effects: Record<string, Effect>; secretNames: string[];
  tools: { name: string; description: string; inputSchema: Record<string, unknown>; defaultEffect: Effect; effect: Effect }[];
};
```

`config` 和 `effects` 按字段整体替换。覆写表用 `tools[].name` 作键，省略某个键即可恢复该工具的默认效果。完整调用名为 `${capabilityId}_${name}`，最长 64 个字符。`secrets` 按名字增量更新，空字符串删除，名字支持字母、数字、短横线和下划线。参数、环境变量、标头或 URL 可以包含 `{{secret:NAME}}`。视图只提供配置模板和已设置的密钥名。

`tools[].effect` 显示工具级覆写或默认值。配置了 CLI 参数规则的工具在具体调用时另行计算效果。

- **MCP** 使用 stdio 或 Streamable HTTP。旧服务在 HTTP 协议协商失败时可回退至 SSE。分页发现工具并保留原始输入 schema，显式 `readOnlyHint: true` 默认为 `read`，其余为 `write`。断线自动重连。文本按换行拼接，图片透传，`isError` 进入工具结果。
- **CLI** 提供 `run({args: string[], stdin?: string})`。固定参数位于调用参数之前。`config.effects` 对调用参数做前缀匹配，跳过全局选项，优先匹配 `read`，其次匹配 `irreversible`，其余按 `write`。显式保存的转接器级 `effects.run` 优先，清除此项恢复按调用参数判断。工具说明先列出效果规则，再附最多 4000 字符的帮助。缺少自定义帮助时在固定参数后追加 `--help` 获取。默认超时 120000 毫秒，可设为 1–600000 毫秒。返回 JSON 文本 `{code, signal, output}`，其中 `output` 是 stdout 与 stderr 的合并内容，最多 20000 字符。非零退出码标记为工具错误。
- **HTTP** 接受 OpenAPI 3 JSON 文档 URL、JSON 对象或内联 JSON 字符串。默认用首个 server URL，远程文档的相对 URL 按文档地址解析。配置的 headers 用于获取文档和执行调用。工具参数平铺 path、query、header 参数，JSON 请求体放在 `body`，同名参数用位置前缀区分。支持文档内引用。GET 和 HEAD 默认 `read`，其余默认 `write`。工具返回 JSON 文本 `{status, body}`，正文保留为字符串，最多 20000 字符；HTTP 错误保留状态码和正文。

通用插件列表 `GET /api/plugins` 同时展示转接器。连接状态和启停变化也更新现有 `plugins` SSE。转接器管理页可通过 `GET /api/adapters` 重新读取快照。

## 主会话默认回复与静默

主会话成功结束时，框架将最后一条 assistant 答案中的文本块合成全文。非空且未静默时，只写入一条 `kind: "message"`、`level: "now"` 的通知。`body` 为全文，`title` 为首行前 60 个字符。中间工具轮的文字保留为草稿。最终答案为空或仅含空白时跳过投递。

用户触发的回合使用原渠道（`web`、`feishu` 或 `cli`）。系统唤醒使用默认通知渠道，已配对的飞书账号可收到全文。网页时间线可查看所有渠道的消息。飞书沿用现有通知的去重与投递回执。

`GET /api/state` 和 `timeline` SSE 共用条目 ID。已发送的最终正文为 `kind: "message"`，客户端按 ID 替换先前的流式草稿。主会话调用 `stay_silent({ reason? })` 后，本轮各段正文显示为 `kind: "assistant", silent: true`，提供原因时带 `reason`。静默回合的派单带 `originSilent: true`，其报告仍由主会话决定是否发送。

`GET /api/stats` 的 `silent` 取代 `unreplied`。空正文不自动计为静默，重复调用按一轮统计，账本停止新增未回复记录。

## 调试模式

四个只读接口使用现有登录 Cookie，未登录返回 401，响应带有 `Cache-Control: no-store`。时间戳为 Unix 毫秒。读取调度说明不会触发模型调用或刷新用户活跃时间。

| GET 路径 | 返回值 |
|---|---|
| `/api/debug/traces?conversation=main&trigger=heartbeat&limit=50&before=<cursor>` | `{ items: DebugTraceSummary[], nextCursor: string 或 null }`。默认主会话，省略 trigger 包含全部来源。conversation 可取 main、task（所有任务）或具体 conversationId。按调用时间、ID 倒序，下一页原样传回游标并保留筛选条件。limit 范围 1–100，默认 50，非法游标或数量返回 400 |
| `/api/debug/traces/:id` | `DebugTrace`，包含摘要、完整有序的 messages、systemPrompt、tools、请求 options、output、toolResults、promptHash 和 toolsHash。不存在或已清理返回 404 |
| `/api/debug/prompts/:hash` | `{ hash, kind, content }`。system 的 content 是提示词字符串，tools 的 content 是工具定义数组，含 name、description、parameters。未知哈希返回 404 |
| `/api/debug/schedule` | `DebugSchedule`，字段有 timeZone、heartbeat、report、scheduledTasks、memory、watch 和 feedback，各机制提供中文 reason |

**调用与输入。** 每次尝试独占一个数字 ID。摘要含会话类别及 ID、可取得的任务 ID、wakeId、wakeAt、触发条目的 entryId 与 entryKind。trigger 沿用唤醒来源，包括 `user-web`、`user-feishu`、`user-cli`、`heartbeat`、`schedule`、`report-due`（近况报告）、`report`（任务回投）、`watch`、`triage` 和 `approval`。主会话整理上下文的调用标为 `compaction`。网关的 `format=gateway` 保存请求体里的消息顺序与工具参数 schema，包含提供方的格式转换。其他模型或尚未构造出请求体的失败尝试用 `format=transcript` 表示 SDK 的请求上下文。

**结果与用量。** outcome 为 pending、ok 或 error。pending 表示尚未记录终态，进程中断也可留下此状态。output 的 content 保留 SDK 返回的 thinking、text、toolCall 块。工具执行提交后，toolResults 以 toolCallId 关联输出，text 限 20,000 个 UTF-16 码元，超过时 truncated 为 true。模型失败或任一工具执行失败均使 isError 为 true。tokens.input 是未缓存输入，cacheRead 与 cacheWrite 分列，reasoning 是 output 的子集。缺失用量表示模型未报告。latencyMs、firstTokenMs 单位均为毫秒，后者取首次输出流事件。attempt 从 1 开始，切换模型时 fallback 为 true，同模型重试可通过 attempt 和 fallbackFrom 识别。

**调度。** heartbeat.configured 对应设置开关，enabled 表示实际已排程。start、end 使用 timeZone 的本地时间。lastAt 是上次实际巡检时间，nextAt 是调度器选定的下次时间。intervalMs 是当前采用的间隔。lastDecision 保存选定间隔时的输入、demand、factor、rawMs、上下限与 clamped，首次或旧版记录可为 null。current 用最新信号试算，摘要被消费、目标期限临近或更新反馈后，两者可能不同。两者的 userMessages 字段继续展示 24 小时内的用户消息数。report 返回间隔天数、检查时间、最近七天活跃天数、暂停状态、上次检查和下次时间。scheduledTasks 包含各项的触发规则，memory 给出累计轮数、阈值和空闲等待，watch 给出补拉与合批周期及活动盯梢的截止时间，feedback 给出回访状态。nextAt 为 null 表示当前没有下一次排程。

前端调用 `api.debugTraces(query?)`、`api.debugTrace(id)`、`api.debugPrompt(hash)` 和 `api.debugSchedule()`。调试数据随本机保留策略清理，默认保留 14 天。见 [ADR-0024](../adr/0024-debug-traces.md)。

## GitHub 转接器预设

| 方法与路径 | 请求体 | 成功响应 |
|---|---|---|
| `GET /api/adapters/presets` | — | `200 AdapterPreset[]`，每项包含 `id`、`name`、`description`、`authMethods` 和 `variants`，可附 `kind` |
| `POST /api/adapters/presets/:id` | `{ auth, token?, variant?, id?, name? }` | `201 AdapterView`，保存配置并立即尝试连接 |

路径中的 `id` 标识预设，目前为 `github`。请求体中的 `id` 和 `name` 标识新建的转接器，默认分别为 `github` 和 `GitHub`。网页通过 `api.adapterPresets()` 列出选项，通过 `api.createAdapterFromPreset("github", { auth: "gh" })` 使用本机登录。两个接口均需登录。创建沿用普通转接器的校验和冲突处理，预设不存在返回 404。

新建预设以 `kind: "cli"` 和 `command: "gh"` 在 Brain 或节点注册一个 `run` 工具。访问位置需要安装 GitHub CLI。`variant` 默认是 `full`，选用 `readonly` 时，执行由 `config.readOnly` 限制为配置中的只读调用。已保存的 GitHub MCP 转接器继续使用原配置和 `{{gh-token}}` 展开机制。

`auth: "gh"` 使用运行位置已登录的 GitHub CLI。`auth: "token"` 要求提供非空 token，由现有加密密钥存储保存为 `GITHUB_TOKEN`，通过 `env.GH_TOKEN: "{{secret:GITHUB_TOKEN}}"` 注入子进程。

`gh api` 支持显式指定 GET，省略方法且未提供请求数据时默认视为只读。指定其他方法，或省略方法但用 `--field`、`--raw-field` 或 `--input` 隐式发起 POST 时，按写入处理。一次授权的十分钟复用范围以该次批准的效果为上限。租约和长期能力授权仍覆盖该能力的所有效果档位。参见 [GitHub CLI 的 API 命令](https://cli.github.com/manual/gh_api)。

## 节点消息来源（ADR-0041）

`GET /api/sources` 和 `sources` SSE 快照包含以下视图。节点的最新声明也出现在 `GET /api/nodes` 的 `sources` 字段中，该处用 `name` 直接表示原始来源名，省略 `sourceName`。

```ts
type NodeSourceView = {
  id: string; sourceId: string; sourceName: string; name: string; adapterId: string;
  template: "node"; params: {}; intervalMinutes: null;
  placement: { type: "node"; nodeId: string; nodeName: string };
  online: boolean; lastSeen: number | null; enabled: boolean;
  status: { lastPollAt: number; nextPollAt: null; todayCount: number; error: string | null };
};
```

`id` 是 Brain 生成的稳定 ID，用于来源设置、目录和分诊。`sourceId` 是节点声明的来源 ID，`sourceName` 是原始名称，`name` 带节点名称以便在来源列表中区分。兼容字段 `status.lastPollAt` 是最近一条新消息的接收时间，尚无消息时为 0。`todayCount` 按 Brain 时区统计进入分诊的消息数。离线时 `status.error` 携带最近在线时间。目录条目使用 `kind: "source"`，包含 `placement`、`adapterId` 和 `online`。

`PATCH /api/sources/:id` 接受 `{"enabled":false}` 或 `{"enabled":true}`，返回 `200` 和更新后的视图。其他字段返回 `400`，未知来源返回 `404`，`DELETE` 返回 `405`。节点重发 `hello.sources` 负责新增、改名或撤下来源。

## 我的电脑

节点管理沿用网页鉴权，响应禁止缓存。时间戳为 Unix 毫秒。

| 方法 | 路径 | 请求与响应 |
|---|---|---|
| GET | `/api/nodes` | 配对记录数组，每项含 `id, name, createdAt, online, platform, harnesses, roots, lastSeen`，云端节点还包含 `cloud: true`。已上报设置的节点附加 `settings` 和 `settingsAt`，已上报原生插件的节点附加 `plugins`。首次连接前平台及最近在线时间为 `null`，两个列表为空。代理项沿用节点协议的 `Harness`，用 `available` 判断可用性。 |
| POST | `/api/nodes` | 提交 `{name}`，成功返回 201 和 `{id, token, installCommand, pairCommand, pairCommandPowerShell, rootCommand, runCommand}`。名称重复返回 409。token 只在这次响应中提供。 |
| DELETE | `/api/nodes/:id` | 204，立即吊销 token 并关闭连接，未结束的任务生成失败报告。未知 ID 返回 404。 |
| WS | `/api/node/connect` | 使用 `Authorization: Bearer <userId>.<secret>`，校验通过后通过 hello / welcome 建立会话。无效 token 收到 rejected 后断开。 |
| POST | `/api/node/attachments` | 使用同一个节点 Bearer 令牌。上传原始字节，返回 201 和附件 ID。 |

安装、配对和启动命令在含节点程序的 Alter 源码根目录执行，使用 Node 24 和仓库的 pnpm。POSIX shell 使用 `pairCommand`，PowerShell 使用 `pairCommandPowerShell`。首次配对后，将 `rootCommand` 的路径占位符替换为允许代理操作的项目目录，执行后再运行 `runCommand`。网页创建配对时使用浏览器的 Origin 生成服务地址。Brain 在实例的持久化数据库里保存 secret 的 SHA-256 哈希，首次 hello 绑定节点本地的设备 ID。节点管理接口和任务 runner 使用稳定的配对记录 ID，在首次上线前也可以排队。

离线派单在 `/api/state`、SSE tasks 和 `task_status` 中显示为 `queued`。节点任务的 transcript 包含正文、思考、工具调用、工具结果及状态。报告沿用 Ledger 和主会话的报告唤醒；`interrupted` 表示中断。节点审批能力名为 `node:<harness>`。断线期间仍可处理审批，节点重连后收到已有决定。

在线桌面节点在 `GET /api/nodes` 和 `nodes` SSE 中返回 `desktopPlugins: { version: number, required: number, upgradeRequired: boolean }`。版本号 0 表示节点没有声明桌面插件能力。仅当 `upgradeRequired` 为真时提示升级节点，节点仍在线，其他功能照常使用。离线、安卓和云端节点没有此字段，刷新时清除旧提示。

`runner.node` 保存配对记录 ID，`runner.harness` 保存实际选定的代理。新派发的节点任务在 `runner.reason` 写入选择理由。支持能力上报的在线电脑可在 `GET /api/nodes` 和 `nodes` SSE 事件的 `capabilities` 中标出，例如 `["browser"]`。

安卓节点报告 `platform: "android"` 和空 `harnesses`，不会收到任务。节点的 `nativeAdapters` 可在离线后读取，工具调用会返回上次在线时间。

### 节点设置（ADR-0042）

`GET /api/nodes` 和 `nodes` SSE 事件中的节点视图带可选字段 `settings?: NodeSettings` 和 `settingsAt?: number`。`settingsAt` 是 Brain 接收最新快照的 Unix 毫秒时间。离线时仍返回该快照。Brain 重启后，这两个字段会在收到新的上报时恢复。每个设置分组的 `scope` 为 `anywhere` 或 `device`，旧上报省略时返回 `anywhere`。形状及长度限制见[节点设置协议](node-protocol.md#节点设置adr-0042协议-1-扩展)。

`POST /api/nodes/:id/settings` 接受 JSON `{ "item": "设置项 ID", "value": false }` 或 `{ "item": "设置项 ID", "action": "动作 ID" }`。`value` 对开关使用布尔值，对文本框使用字符串，允许空字符串。只有节点所属用户可修改。成功响应为 `200` 和 `{ "ok": true }`。新的显示状态来自节点随后上报的快照，通过 `nodes` SSE 推送，也可用 `GET /api/nodes` 读取。

| 状态 | 响应 `{error: string}` 的情形 |
| --- | --- |
| `400` | 请求形状无效、设置项或动作 ID 未上报、值与控件类型不符，或动作标为 `local: true` |
| `401` | 网页会话未认证 |
| `404` | 当前用户的节点列表中没有该 ID |
| `409` | 节点离线、连接在等待期间断开或被替换，或节点尚未上报设置 |
| `422` | 节点返回 `ok: false`，响应携带节点给出的错误文案，省略时由 Brain 提供通用文案 |
| `504` | Brain 转发后 10 秒内未收到有效结果。请求可能已在节点上执行，使用最新快照确认状态 |

按节点提供的原文显示设置。带 `confirm` 的动作应先请求用户确认。`local: true` 的动作仅在 `window.AlterNode.nodeId` 等于当前卡片节点 ID 时可通过 `window.AlterNode.run(item, action)` 执行。桥返回 `null` 表示成功，返回字符串表示失败。

### 节点浏览器

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| GET | `/api/nodes/:id/browser` | `BrowserDetection`，与 `browser_setup` 的 `detect` 相同 |
| PUT | `/api/nodes/:id/browser` | 切换后端，可同时写入或清除扩展令牌。返回更新后的 `BrowserDetection` |
| POST | `/api/nodes/:id/browser/install` | 无需请求体。安装节点本地固定版本的 Playwright MCP，返回更新后的 `BrowserDetection` |
| POST | `/api/nodes/:id/browser/open-extension` | 在节点的所选浏览器打开 `extensionUrl`，返回 `BrowserDetection` 和用户提示 `message` |

PUT 请求接受 `{"backend":"ego"}`、`{"backend":"off"}`、`{"backend":"existing","browser":"brave"}` 和 `{"backend":"profile","browser":"msedge"}`。`existing` 和 `profile` 要求提供节点检测返回的浏览器 ID，最长 64 字符。可用 ID 包括 `chrome`、`msedge` 及各自的 `-beta`、`-dev`、`-canary`，以及 `brave`、`arc`、`vivaldi`、`opera`、`chromium`、`dia` 和用于兼容性测试的 `ego-lite`。这两个后端若缺少固定版本的 Playwright MCP 会先自动安装 MCP 包。安装失败返回中文详情，之前的后端与令牌保持原值。POST 可用于预先安装或重试安装。

打开扩展页可传 JSON `{"browser":"brave"}`，也可省略请求体来使用节点当前选择的浏览器。打开页面不会切换后端或安装 MCP。成功时可直接展示 `message`，例如「已在 Brave Browser 中打开扩展页，请点『添加至 Brave Browser』或商店显示的安装按钮」。节点未找到指定浏览器、该浏览器不支持扩展模式或启动失败时返回 502 和中文详情。

PUT 可附带 `extensionToken`。非空字符串写入节点的私有配置，传 `null` 清除，省略时保留原值。令牌接受 1 到 4096 个可打印 ASCII 字符，空格除外。响应只返回 `extensionTokenSet`。提交令牌时，网页到 Brain、Brain 到节点的连接均需走 HTTPS 或本机回环。令牌由 `existing` 使用。选择 `profile` 时应省略 `extensionToken`。

请求使用现有会话鉴权和同源规则。无效参数返回 400，节点浏览器功能停用或提交不符合同源或 HTTPS 要求时返回 403，节点不存在返回 404，离线、云节点、节点版本过旧或当前节点连接不支持写入令牌时返回 409，节点调用失败或超时分别返回 502、504。

`recommended` 在检测到任一可选浏览器时为 `existing`，其余为 `ego`。Firefox 和 Safari 若被检测到，返回 `supported: false` 及 `reason`。列表只包含检测到的浏览器，受支持的条目排在前面，组内保留检测顺序。推荐值独立于当前 `backend`，未配置的节点继续使用 `ego`。`backend:"off"` 时 `checks` 为空，仍返回浏览器检测清单；节点摘要的 `browser` 保留管理状态，`available:false`、`tools:[]`，`capabilities` 不含 `browser`。

`backend:"profile"` 时 `checks` 包含 `playwright`、`browser`。两项就绪后，节点摘要的 `browser.available` 为 `true`，并提供 MCP 工具。首次实际调用（例如 `browser_navigate`）会打开独立窗口，`detect` 只检查安装和工具清单。遇到配置目录被占用时，关闭 Alter 打开的浏览器窗口再重试。节点插件状态使用「MacBook-Air · Microsoft Edge 独立配置」这样的检查项标签。

以下是已选择 Chrome、尚未完成扩展连接的响应示例。

```json
{
  "backend": "existing",
  "browser": "chrome",
  "extensionTokenSet": false,
  "recommended": "existing",
  "browsers": [
    { "id": "chrome", "name": "Google Chrome", "path": "/Applications/Google Chrome.app", "supported": true },
    { "id": "brave", "name": "Brave Browser", "path": "/Applications/Brave Browser.app", "supported": true },
    { "id": "safari", "name": "Safari", "path": "/System/Applications/Safari.app", "supported": false, "reason": "Safari 使用 WebKit，无法连接 Chromium 版 Playwright Extension。" }
  ],
  "egoAvailable": true,
  "playwrightInstalled": true,
  "playwrightVersion": "0.0.86",
  "checks": [
    { "id": "playwright", "label": "@playwright/mcp 已安装", "ok": true },
    { "id": "browser", "label": "浏览器已安装", "ok": true },
    { "id": "extension", "label": "扩展已连接", "ok": false, "detail": "尚未确认扩展已连接。" }
  ],
  "extensionUrl": "https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm",
  "nextSteps": ["在所选浏览器的当前用户配置中打开商店链接，安装 Playwright Extension。"]
}
```

`browser_setup({ node, action, browser? })` 支持按节点 ID 或名称操作。`detect` 为只读，`install` 安装节点本地固定版本 MCP，`use_ego`、`use_existing`、`use_profile` 和 `use_off` 切换后端。`open_extension` 打开所选浏览器的扩展页，和安装、切换操作一样按写入审批。`use_existing` 和 `use_profile` 要求提供 `browser`，并与 PUT 一样自动补装 MCP。配置时先用 `detect` 让用户指认浏览器。首次用 `existing` 调用 Playwright 工具时，扩展可要求用户确认和选择标签页。`use_profile` 成功后，主会话可用 `browser navigate --node <名称或 ID> --url <网址>` 打开窗口，请用户在其中登录。完成后可再次 GET 刷新检查项。扩展令牌由用户通过 PUT 或在节点本地配置。

用户可在 YAML 用 `nodes.<节点 ID 或名称>.browser` 提供同形的后端选择，只接受 `backend` 与可选的 `browser`。节点 ID 匹配优先；支持设置覆盖的节点会上报 `browser.override: boolean`。Brain 在后台下发，离线节点重连后应用。移除覆盖会回到本机保存的后端。在线节点已有 YAML 覆盖时，PUT 切换也会更新该覆盖并记历史；有无覆盖都可通过原接口提交节点扩展令牌。已有覆盖时，AI 通过带 diff 审批的 YAML 修改来切换后端，`browser_setup` 仍可检测及完成扩展设置。覆盖的应用状态通过 `nodes` SSE 或 GET 节点列表观察。

前端可用 GET 填充当前后端和浏览器下拉框，按 `recommended` 提示用户。`existing` 和 `profile` 共用 `browsers` 中 `supported: true` 的选项，`profile` 显示为「独立配置」。切换后重新获取 `/api/catalog` 和 `/api/capabilities/tools`，以 `browser-<nodeId>` 查到该节点工具、参数和审批效果。MCP 进程就绪后会先注册工具，`existing` 的扩展连接检查可能仍为 `ok: false`。前端可用 POST 提供单独的 MCP 安装入口，并在 `existing` 显示扩展页入口及令牌设置。扩展由用户在浏览器商店确认安装。

#### Chromium 兼容性与扩展安装

节点在 macOS 扫描 `/Applications` 和 `~/Applications`，并在系统目录识别 Safari。`ego-lite` 对应 `ego lite.app`（bundle ID `com.citrolabs.ego.lite`）的 `Contents/MacOS/ego lite`。Windows 扫描 Program Files、用户安装目录，以及 Arc、Dia 的 WindowsApps 启动别名或可访问的 MSIX 目录。打开商店页时 macOS 使用 `open -a` 指定应用，Windows 启动对应的 exe。

`existing` 中，固定版 `@playwright/mcp@0.0.86` 将 `--executable-path` 传给扩展连接工厂。它通过本机 CDP relay 生成扩展的 `connect.html` URL，并用选定的 exe 打开。显式路径优先于 channel 自带的查找。非 Chrome／Edge 使用 `--browser chromium` 加显式路径。上游会把该参数解析为 `chrome-for-testing` channel，但有显式路径时会跳过该 channel 的可执行文件及默认用户目录查找。`existing` 使用浏览器的默认用户配置。实机能否连通仍取决于浏览器能否安装、启用该扩展，并提供它使用的 Chromium API。特别是 ego lite 的扩展兼容性尚未实机验证。[固定版扩展工厂](https://github.com/microsoft/playwright/blob/8124fc39233c4c349b9dbebd4abc4103738eae81/packages/playwright-core/src/tools/mcp/extensionContextFactory.ts) · [固定版 relay](https://github.com/microsoft/playwright/blob/8124fc39233c4c349b9dbebd4abc4103738eae81/packages/playwright-core/src/tools/mcp/cdpRelay.ts)

`profile` 传入 `--browser`、`--executable-path` 和 `--user-data-dir`，由固定版 MCP 调用 `launchPersistentContext`。显式路径存在时直接启动该程序，路径失效时报告错误。Alter 只安装 MCP 包，使用 `--ignore-scripts` 和 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`。用户数据目录按浏览器 ID 保存在节点数据目录的 `browser-profiles/<浏览器 ID>`，切换模式或重启节点后仍保留。[固定版 MCP 浏览器工厂](https://github.com/microsoft/playwright/blob/8124fc39233c4c349b9dbebd4abc4103738eae81/packages/playwright-core/src/tools/mcp/browserFactory.ts) · [固定版 Playwright 启动实现](https://github.com/microsoft/playwright/blob/8124fc39233c4c349b9dbebd4abc4103738eae81/packages/playwright-core/src/server/browserType.ts)

Chrome 的 macOS External Extensions JSON 和 Windows 外部注册可登记商店扩展，用户仍需确认启用。由管理员配置的 `ExtensionInstallForcelist` 或 `ExtensionSettings` 的 `force_installed` 模式能静默安装。可用性取决于目标浏览器、商店来源和设备管理状态。Edge 对来自 Chrome Web Store 等外部商店的强制安装另有设备管理要求。Alter 的配置流程由用户在商店确认，也单独处理扩展连接授权。[Chrome 外部安装](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions) · [Chrome 企业策略](https://support.google.com/chrome/a/answer/7517624) · [Edge 企业策略](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/extensioninstallforcelist)

WebSocket 消息结构以 `packages/node-protocol/src/index.ts` 为准。任务开始消息只携带 brief 和执行参数，需要节点读取的背景须写入 brief；接续任务使用上次的原生会话 ID。

## 节点代理已有会话

`GET /api/nodes/:id/sessions?harness=dsh` 查询在线节点的已有会话。必填的 `harness` 接受 `claude-code`、`codex`、`opencode`、`dsh`（DeepSeek Harness）。可选查询参数 `cwd` 按节点上的目录筛选。节点资料中代理的 `available` 和 `sessions` 均为 true 时可查询。

成功返回 200 和按更新时间从新到旧排列的数组，每项含 `sessionId`、`cwd`，以及可选的 `title`、`updatedAt`（Unix 毫秒）。空列表为 `[]`。harness 缺失或无效返回 400，节点未知返回 404，代理不支持查询返回 409，节点报告查询失败返回 502，电脑离线返回 503，等待节点回复超过 25 秒返回 504。

主会话用 `node_sessions` 查到的 `sessionId` 可作为 `dispatch_task` 的 `runner.session`。任务记录保留此次指定的会话，后续 `continue_from` 使用任务结束时返回的 `nativeSessionId`。

### 任务页会话接管

以下接口沿用网页会话鉴权。原生会话按配对节点 ID、代理类型和原生会话 ID 标识。服务端持久化用户选定的接管状态。默认接管 Alter 主会话、定时安排等由 Alter 派出的任务所在的会话。用户从任务页直接续聊的其他原生会话默认未接管。

| 方法与路径 | 请求与响应 |
|---|---|
| `GET /api/sessions` | `200 { computers }`，每个 `computers[].harnesses[].sessions[]` 都有 `managed: boolean`。可以加 `?refresh=1` 重新向在线节点查询。 |
| `POST /api/sessions/:key/managed` | JSON 请求体为 `{ "managed": true }` 或 `{ "managed": false }`。成功返回 200 和保存后的 `{ managed }`。 |
| `POST /api/sessions/:key/messages` | JSON 请求体为 `{ "text": "接着聊" }`。成功返回 `202 { taskId }`。 |
| `GET /api/sessions/:key/transcript` | `200 { items, running, taskId? }`。可传 `since`（Unix 毫秒，严格大于该时间），原生会话记录从节点读取。 |

`:key` 直接使用列表中的 `session.key`。例如，接管会话 ID 为 `abc` 的 Codex 会话可发送 `POST /api/sessions/native:node-id:codex:YWJj/managed`，请求体为 `{"managed":true}`，成功响应为 `{"managed":true}`。纯 Alter 任务使用 `task:<taskId>`，始终为已接管。取消接管纯 Alter 任务返回 409。

开启接管时，节点核实原生会话及其工作目录。会话目录须在 roots 内。状态从未接管变为已接管时，Alter 收到一条系统消息，附可取得的最近对话节选。主会话会了解进度，再询问用户需要做什么。重复开启不会再次发接管事件。取消接管保留历史和已授权的目录。已知会话可在节点离线时取消接管，正在运行的任务照常结束，从取消确认起结算结果不再写入报告、唤醒主会话或产生完成通知。

切换接管时，无效请求体返回 400，无效 key、未知任务或未知节点返回 404，节点离线时开启接管返回 409。目录超出 roots 时返回 409，请在该电脑的本机设置中添加目录。云端节点的 roots 固定为 `/work`。节点核查或写入失败返回 502，节点响应超时返回 504。错误正文为 `{ error: string }`。

前端用 `managed` 判断是否归入 Alter 任务分组，用存在的 `sessionId` 识别可切换接管的原生会话。已接管的原生会话可能还没有 `taskId`。未接管会话发送消息后会收到执行回执，继续按原 `session.key` 轮询 transcript 获取回覆和运行状态。发送消息仍需会话目录位于 roots 内。切换成功后按响应更新开关并刷新概览，显示最新的 `inRoots`。节点设置页可用 `GET /api/nodes` 获取更新后的 roots。

## 节点插件状态

`GET /api/nodes` 返回原生插件的 `plugins` 快照，每个条目含 [节点插件摘要](node-protocol.md#节点插件)和 Brain 派生的 `capabilityId`。断线时保留上次报告，可结合节点的 `online` 判断是否能调用工具。临时接入的 MCP、CLI 和 OpenAPI 仍使用 Brain 的 `/api/adapters`。

### 电话 AI 代接（ADR-0050）

通过 `GET /api/nodes` 或 nodes SSE 读取设备 settings 的 plugin.phone 组。逐项 `POST /api/nodes/:id/settings`，例如 `{"item":"phone.autoSeconds","value":"15"}`，以回报快照为准。关闭电话插件或更换配对会清空这些配置。

| item | value | 默认或约束 |
|---|---|---|
| phone.aiAnswer | boolean | false，先开 phone.enabled。开启前告知双方在线处理、文字留存和断线风险 |
| phone.greeting | string | 1–100，固定 AI 声明之后，默认「机主现在不方便接听，请问有什么事需要转达？」 |
| phone.instructions | string | 0–500，默认空。仅写必要信息及披露、承诺边界，模型无法保证保密 |
| phone.autoSeconds | string | "0" 关闭（默认），"5"–"60" 响铃到触发，另加开场合成时间 |

- 代接需要 notify、notify.live、speech.asr、speech.tts、model、records 和 schedule，远程接管另需 stream。准备首次成功扣四次，复用道歉语后扣三次，正常每轮三次，整理另计。
- 来电动作 phone_ai_answer 和持续通知的 phone_takeover 按声明用 POST /api/nodes/:id/plugins/phone/tools/:tool。参数 {ref} 原样取自 invoke.args，禁止自动重试。
- 仅节点使用 POST /api/node/plugins/phone/answer，完整请求响应与手机时序见 [ADR-0050 修订](../adr/0050-ai-answer.md)。录音仍向 POST /api/node/plugins/phone/upload 顺序上传 {id,start,callId?,index,last,pcm}，每块 6 秒 48 kHz 单声道 PCM16 LE 的 Base64，末块可更短。成功返回 {ok:true,next}。
- 网页按 pluginId=phone 和 nodeId 查询下述接口。kind 为 recording 或 answer，显示文字来自列表的 types。meta.callId 可迟到，meta.processed 为已完成的录音块数。raw.transcript 和 raw.summary 含转写和总结。无附件时隐藏播放器。失败时按 actions 提交 POST /api/plugins/phone/records/:id/retry，成功返回 202。

### 插件产出

以下接口使用网页会话认证。时间统一为 Unix 毫秒。列表和详情都返回 rawRetentionDays，值为 14、30（默认）或 "forever"。用 PATCH /api/settings 修改同名字段，缩短保留期会立即清理，延长不会恢复。网页入口在设置的审批与安全页。该策略只覆盖产出原始字段和附件，历史通知和调用记录按各自策略处理。

- GET /api/records 支持 pluginId、nodeId、kind、thread、status 精确过滤，from 含下界，before 不含上界，offset 默认 0。按 at 降序、pluginId 和 id 升序排序，返回 {rawRetentionDays, types, items}，每页最多 100 条。types 每项为 {pluginId, name, records}，来自插件清单的 records，给出每种 kind 的显示名、状态文字（failed 表示失败）和要显示的 raw 字段及顺序。每项含 pluginId、id、nodeId、kind、thread（可选）、at、status、meta、bytes、chunks、complete、format（可选）、expired 和 actions。列表不含 raw。
- GET /api/records/:pluginId/:id 返回 {rawRetentionDays, item}，item 另含 raw。expired 为 true 表示原始内容已过期，此时 raw 为空对象，附件不可用，bytes 仍为原大小。
- GET /api/records/:pluginId/:id/attachment 返回 PCM 原采样率 WAV 或二进制文件，无附件或已过期返回 404。
- DELETE /api/records/:pluginId/:id 带 application/json 和空对象，返回 {ok:true}。删除后同一 id 不可再创建。
- actions 中每个 {name,label,route} 对应一个按钮，显示 label，向 /api/plugins/:pluginId 拼接以斜线开头的 route 发 POST 空对象，成功后重新读取详情。宿主校验 route 属于该插件已声明的 POST 接口。
