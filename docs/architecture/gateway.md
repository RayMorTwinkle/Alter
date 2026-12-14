# 网关

网关负责账号、邀请码、设备配对、中转和模型代理。新部署默认单用户。初始管理员使用服务器上的正式 Brain，已有账号保留原有实例和数据。多账号模式下，新注册的普通账号处于「未设置」，在 Mac App 首次登录后启用本地 Brain。见 [ADR-0037](../adr/0037-open-source-shape.md)。

## 在 SM 部署

网关和管理员 Brain 在同一个容器中运行，仍通过回环及共享密钥通信。SM 的 nginx 只转发到容器网关映射的宿主回环端口。部署脚本分别请求网关和 Brain 的 `/healthz`，检查两个进程是否已经监听。容器内进入控制中心可重启管理员 Brain，进程重启由监督脚本负责。见 [SM 部署手册](../../deploy/sm/README.md)。

## 在管理员 Mac 部署

在仓库根目录使用 Node 24 和仓库指定的 pnpm 版本。安装 workspace 依赖，构建网页，再启动网关。

```sh
pnpm install --frozen-lockfile
pnpm --filter @alter/web build
node packages/gateway/src/main.ts
```

另开一个终端运行 `ALTER_AUTH=gateway node packages/server/src/main.ts` 启动正式 Brain，使用与网关相同的 `ALTER_GATEWAY_DATA`。网关和正式实例都从仓库根目录加载可选的 `.env`，已导出的环境变量优先。首次部署在网关日志读取设置码，打开 `http://127.0.0.1:4300/setup` 创建管理员，再从网页设置模型池。管理员创建后立即可以代理到已启动的 Brain，无需重启任一进程。保留旧 Web 密码环境变量的实例也可继续沿用原有 launchd 配置和会话。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `ALTER_GATEWAY_HOST` | `127.0.0.1` | 网关监听地址。受管实例通过 `127.0.0.1` 调用模型代理 |
| `ALTER_GATEWAY_PORT` | `4300` | 网关监听端口 |
| `ALTER_GATEWAY_DATA` | `<仓库>/data/gateway` | 账号库 `accounts.sqlite` 和共享密钥文件目录。相对路径从仓库根目录解析 |
| `ALTER_BRAIN_RUNTIME` | `<网关数据目录>/brain-runtime` | 本地 Brain 的清单与运行包目录。镜像默认指向 `/opt/alter/brain-runtime` |
| `ALTER_GATEWAY_PAGES` | `<网关数据目录>/pages` | 私密页面根目录。相对路径从仓库根目录解析 |
| `ALTER_DESKTOP_RELEASES` | `<网关数据目录>/desktop` | Mac App 发布目录。相对路径从仓库根目录解析 |
| `ALTER_ADMIN_INSTANCE` | `http://127.0.0.1:4317` | 本机已有管理员实例的 HTTP 地址 |
| `ALTER_ADMIN_USERNAME` | `admin` | 初始管理员用户名，使用与注册相同的用户名格式 |
| `ALTER_WEB_PASSWORD` | 空 | 可选。首次启动时可用它创建管理员，空值启用设置码流程。直接用密码登录 Brain 时由 Brain 读取此环境变量 |
| `ALTER_OFFICIAL_HUB` | 空 | 值为 `1` 时 `GET /gateway/info` 标记为官方 hub |
| `ALTER_OFFICIAL_TRIAL` | 空 | 与 `ALTER_OFFICIAL_HUB` 同时设为 `1` 时，将官方试用设为新建或首次升级到套餐的账号库默认套餐 |
| `ALTER_GATEWAY_SECRET` | 自动生成 | 网关与正式实例共享的密钥。显式配置时，两进程须使用相同值 |
| `ALTER_INSTANCE_BASE_PORT` | `4400` | 晋升未设置 Brain 的账号时，从此处为该管理员分配受管实例端口，跳过网关和正式实例的端口。普通用户注册不占用端口 |
| `ALTER_DEFAULT_TOKEN_QUOTA` | 10,000,000 token | 新建或首次升级到套餐的账号库采用的默认月额度，接受非负整数。空字符串或 `unlimited` 表示不限。默认套餐持久化后通过管理 API 修改 |
| `ALTER_FAKE_IP_RANGES` | 空 | 本机代理的 fake-ip 网段（逗号分隔的 CIDR，如 `198.18.0.0/15,fdfe:dcba:9876::/64`）。用户托管的模型地址解析到这些网段时仍视为公网；直接写这些 IP 仍会被拒绝 |
| `ALTER_TZ` | `Asia/Shanghai` | hub 套餐自然日、自然月窗口与模型月度用量使用的 IANA 时区 |

已有受管实例的数据目录为网关数据目录的同级目录 `users/<userId>/`，默认是 `data/users/<userId>/`。备份时同时保存账号库、密钥文件和各实例的数据目录，以保持账号、会话、端口与业务数据的对应关系。

### launchd

模板位于 [top.raymor.alter-gateway.plist](../../packages/gateway/launchd/top.raymor.alter-gateway.plist)。将模板中的 `__NODE__` 替换为稳定的 Node 24 可执行文件绝对路径，`__REPO__`、`__HOME__` 替换为仓库和用户主目录的绝对路径。launchd 不展开波浪号或 shell 变量。

准备 `~/Library/Logs/Alter/`，将填好的文件放到 `~/Library/LaunchAgents/top.raymor.alter-gateway.plist`。部署时可用下列命令检查并加载。服务以登录用户身份运行，输出和错误都写入 `~/Library/Logs/Alter/gateway.log`。

```sh
plutil -lint "$HOME/Library/LaunchAgents/top.raymor.alter-gateway.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/top.raymor.alter-gateway.plist"
launchctl print "gui/$(id -u)/top.raymor.alter-gateway"
```

## 认证、路由与实例生命周期

- 网关用随机盐和 scrypt 保存密码。会话令牌仅以 SHA-256 摘要写入 SQLite，有效期一年。Cookie 为 `alter_gw_<网关端口>`，属性为 `Path=/; HttpOnly; SameSite=Lax`。HTTPS 反代须覆盖 `X-Forwarded-Proto` 为 `https`，网关据此加上 `Secure`。
- 登录限速独立统计用户名和来源 IP，每个滚动分钟各允许十次失败。达到任一上限返回 `429`。本机反代可通过覆盖 `X-Real-IP` 传入真实来源；网关忽略非回环对端提供的该头。退出会话会关闭该会话已有的代理连接。管理员修改账号会撤销其所有会话并关闭已有连接，停用还会结束受管实例。
- 未登录访问网页时，网关提供 `packages/web/dist` 的静态文件和 SPA 回退，访问 `/api/*` 返回 JSON 错误。Brain 在线时，已登录的 HTTP、SSE 和 WebSocket 直接流式转发。网关剥离客户端携带的三个身份头，以及网关和实例的会话 Cookie，再向实例写入 `X-Alter-User`、`X-Alter-Username` 和 `X-Alter-Gateway-Secret`。
- 网关与正式实例优先使用环境密钥。未配置时，网关在数据目录生成权限为 `0600` 的 `secret`，正式实例按需读取同一路径，因此两者使用相同的 `ALTER_GATEWAY_DATA`。网关按用户 ID 从主密钥派生子实例密钥，各子实例只接收自己的值。
- `ALTER_AUTH=gateway` 的实例对静态文件、API 和升级请求均校验本机 IPv4 回环对端与密钥。通过认证后，内置的 `/api/login` 和 `/api/logout` 返回 `404`。密码模式的正式实例同时接受本机网关密钥和原有密码会话。
- 对已有云端账号，网关在首次登录或路由请求时拉起受管实例，继承模型链配置，设置 `ALTER_USER_ID`、独立的 `ALTER_DATA_DIR` 和 `ALTER_WEB_PORT`，监听 `127.0.0.1`。子进程完成插件启动后通过 IPC 报告就绪。短时间内连续退出会以 0.5、1、2 秒等间隔重试，上限 60 秒。运行超过一分钟后重置退避。空闲实例持续运行，网关退出会收回子进程。
- 受管实例始终使用 `ALTER_ROLE=user`，浏览器固定使用本账号配对的在线节点。网关配置 `ALTER_BROWSER=off` 或 `local` 时，受管实例关闭浏览器。宿主机的飞书、CLI/MCP/HTTP 转接器、自写插件和服务管理接口返回 `403`。用户仍可配置自己的邮件和消息来源。子进程会清除继承的管理员邮箱与飞书配置。
- 网关角色控制账号和邀请码管理。晋升已有云端账号时保留其个人实例和数据。晋升未设置 Brain 的账号时为其分配受管实例。本地 Brain 账号不能直接晋升。宿主机专属能力属于最初绑定的正式实例。初始管理员必须保持启用且保留 admin 角色。正式实例的生命周期仍由原服务管理。
- `/api/node/connect` 的 WebSocket 升级使用 `Authorization: Bearer <userId>.<secret>`。网关按令牌里的用户 ID 找到启用账号，转发原始 Authorization、握手和后续双向数据。`admin.` 是外部正式实例的默认前缀，若未匹配账号 ID，则路由到 `port` 为 `null` 的管理员账号。实例负责验证节点密钥。实际节点握手依赖实例侧 #149；同一路径的 HTTP 请求也按节点令牌路由，缺少令牌时返回 `401`。见[节点协议](node-protocol.md)。
- `POST /api/node/attachments` 采用相同的节点令牌路由。网关流式转发原始文件、`Authorization`、`X-Alter-Adapter-Id`、`X-Alter-Filename` 和 `Content-Type`。Brain 校验节点密钥、声明的插件和 25 MiB 上限，成功返回 `201`，超限返回 `413`。此路由只接受节点令牌。见[节点附件上传](node-protocol.md#节点附件上传adr-0041)。

### 网页入口

- 当尚无管理员时，网页入口（含 `/app` 和 `/gateway/desktop/app`）返回 `302 Location: /setup`，`/setup` 由网关直接提供 SPA。静态资源、私密页面和桌面下载仍可访问。普通应用 API 返回 `401 { "setup": true, "error": "请先完成首次设置" }`，包括 `GET /gateway/me` 和 `POST /gateway/login`。前端在启动时读取 `GET /gateway/info`，或识别 `401` 响应中的 `setup`，进入创建管理员表单。
- `GET` 或 `HEAD /` 在无有效网关会话时优先提供 `packages/web/dist/site/index.html`，缺少官网文件时回退到 SPA。Brain 在线时转发到用户实例。
- `GET` 或 `HEAD /app` 加载 SPA。无有效会话时由网关提供登录入口，Brain 在线时由用户实例提供应用入口。未设置或本地 Brain 离线时由网关返回对应的离线页。
- 网关和实例的静态目录请求优先读取该目录下的 `index.html`。例如 `/site/` 可直接加载官网目录索引。缺少索引时沿用 SPA 回退。
- `GET` 或 `HEAD /p/<slug>/…` 直接读取私密页面目录，无需登录。`slug` 仅允许 6 至 64 个小写英文字母、数字或连字符。目录请求读取本目录的 `index.html`，缺少文件或索引时返回纯文本 `404`。响应均带有 `X-Robots-Tag: noindex, nofollow` 和 `Cache-Control: no-store`。任何持有链接的人都可以访问。

## 网关接口

写请求使用 `Content-Type: application/json`，无参数时可发送 `{}`。错误体为 `{ "error": "..." }`。成功响应中时间为 Unix 毫秒，尚未发生的时间为 `null`。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /gateway/info` | 公开 | `200`，`{ mode, needsAdmin, protocolVersion, version, official, openRegistration }` |
| `GET /gateway/setup` | 公开 | `200`，`{ needsAdmin }` |
| `POST /gateway/setup` | 公开，`{ code, username, password }` | `201`，返回身份和 Brain 状态，设置登录 Cookie |
| `GET /gateway/admin/mode` | 管理员 | `200`，`{ mode }` |
| `PUT /gateway/admin/mode` | 管理员，`{ mode, acceptDisclaimer? }` | `200`，`{ mode }` |
| `POST /gateway/register` | `{ username, password, invite? }` | 多账号模式下 `201`，返回身份。注册后调用登录获得会话 |
| `POST /gateway/login` | `{ username, password }` | `200`，返回身份和 Brain 状态，设置 Cookie |
| `POST /gateway/device/login` | `{ username, password, name }` | `200`，返回设备凭证，设置 Cookie |
| `POST /gateway/pairing-codes` | 已登录，`{}` | `201`，返回 `{ code, expiresAt }` |
| `POST /gateway/device/pair` | `{ code, name }` | `200`，返回设备凭证，设置 Cookie |
| `POST /gateway/logout` | `{}` | `204`，清除 Cookie |
| `GET /gateway/me` | 已登录 | `200`，返回 `{ id, username, role, brain: { location, online } }`。云端位置的 `online` 为 `true` |
| `GET /gateway/admin/users` | 管理员 | 用户数组，含 `disabled, createdAt, lastLoginAt, port, planId, brain, instance` |
| `PATCH /gateway/admin/users/:id` | `{ disabled?, role?, password?, planId? }` | `200`，更新后的用户及实例状态。仅修改套餐时保留现有会话 |
| `POST /gateway/admin/users/:id/restart` | `{}` | `204`，受管实例已就绪。对正式实例、停用账号和没有云端实例的账号返回 `409` |
| `GET /gateway/admin/settings` | 管理员 | `200`，`{ registration, defaultPlanId }` |
| `PATCH /gateway/admin/settings` | `{ registration?, defaultPlanId? }` | `200`，更新后的设置 |
| `GET /gateway/admin/plans` | 管理员 | `200`，套餐数组 |
| `POST /gateway/admin/plans` | `{ name, stages }` | `201`，新套餐，ID 由网关生成 |
| `PATCH /gateway/admin/plans/:id` | `{ name?, stages? }` | `200`，更新后的套餐。提交 `stages` 时替换整个阶段数组 |
| `DELETE /gateway/admin/plans/:id` | 无请求体 | `204`。删除默认套餐或任何已分配的套餐返回 `409` |
| `GET /gateway/admin/invites` | 管理员 | 邀请码数组 |
| `POST /gateway/admin/invites` | `{ days?, code?, maxUses? }`，默认有效期 7 天、随机码、可用 1 次 | `201`，新邀请码记录 |
| `DELETE /gateway/admin/invites/:code` | 管理员 | `204`，撤销邀请码并保留记录 |

用户名区分大小写，限 3–20 位英文字母、数字或下划线。注册密码至少 8 位。首次设置完成且处于多账号模式时，`registration: "open"` 允许省略邀请码，`"invite"` 要求有效邀请码。`openRegistration` 为 `true` 表示此时可以无邀请码注册。两种方式都接受有效邀请码，注册与消费邀请码在同一 SQLite 事务内完成。重名返回 `409`，邀请码无效、过期、撤销或用完返回 `400`。每个 IP 一分钟内最多提交 10 次注册，超限返回 `429`。管理接口未登录返回 `401`，普通账号返回 `403`。

```ts
type GatewayMode = "single" | "multi";
type GatewayInfo = {
  mode: GatewayMode; needsAdmin: boolean; protocolVersion: number; version: string; official: boolean; openRegistration: boolean;
};
type GatewaySetup = { needsAdmin: boolean };
type GatewaySetupInput = { code: string; username: string; password: string };
type GatewayIdentity = { id: string; username: string; role: "admin" | "user" };
type GatewaySession = GatewayIdentity & { brain: { location: "none" | "cloud" | "local"; online: boolean } };
type GatewayModeInput = { mode: "single" } | { mode: "multi"; acceptDisclaimer: true };
type GatewayModeResponse = { mode: GatewayMode };
type GatewayError = { error: string; setup?: true };
```

- `version` 取自 Brain 服务端包的版本。登录页用 `openRegistration` 判断是否展示无邀请码注册入口，用 `needsAdmin` 判断是否展示首次设置。网关的 `official` 取自 `ALTER_OFFICIAL_HUB=1`。
- 首次设置码有 8 位，格式与配对码相同，可忽略大小写和中间连字符。网关只在启动日志输出明文，在库中存哈希，每次未初始化的启动都会换码。账号、会话和设置码消费在同一事务内提交。输入无效返回 `400`，设置码错误返回 `403`，管理员已存在或用户名已占用返回 `409`，同一 IP 一分钟尝试超过十次返回 `429`。
- 首次迁移 `accounts.sqlite` 时，超过一个用户或存在任意邀请码记录（含已撤销、已过期或已用完）则设为 `multi`，其余设为 `single`。管理员切换到 `multi` 时必须提交 `acceptDisclaimer: true`，确认「不推荐一台服务器给多人用」。无效模式或未确认返回 `400`。
- 首次设置完成后，单用户模式下注册返回 `403` 与「这台服务器只供管理员使用」，创建邀请码返回 `403` 与「请先开启多账号模式，再创建邀请码」。已有普通账号仍可登录，已有邀请码记录保留。

用户记录的 `brain` 为 `none`（未设置）、`local`（本地）或 `cloud`（云端）。`port` 是持久化的云端端口，正式实例和没有分配云端端口的账号为 `null`。展示端口请读 `instance.port`。`instance` 包含 `managed`、`port`、`rss`（字节，无法取得时为 `null`）和 `status`（`stopped | starting | running | backoff | stopping | unavailable`）。列表读取不会启动空闲实例。邀请码记录包含 `code, createdBy, createdAt, expiresAt, usedBy, usedAt, revoked, uses, maxUses`。

### 套餐与网关设置

```ts
type Stage = { hours: number | null; window: "stage" | "day" | "month"; limit: number | null };
type Plan = { id: string; name: string; stages: Stage[] };
type HubSettings = { registration: "open" | "invite"; defaultPlanId: string };
```

套餐名称去除首尾空白后须非空。阶段数组至少有一项。最后一项的 `hours` 必须为 `null`，表示无限期。前面的阶段按实际经过的小时累计，从账号的 `createdAt` 起算，时长须为正数并四舍五入到毫秒。阶段终点即下一阶段的起点。每个 `limit` 为非负安全整数或 `null`，其中 `0` 表示额度为零，`null` 表示不限量。无效字段、无效阶段或不存在的分配目标返回 `400`。编辑或删除不存在的套餐返回 `404`。

新建或升级到 H2 时，网关写入三个可编辑的预置套餐。

| ID | 套餐 | 阶段 |
| --- | --- | --- |
| `official-trial` | 官方试用 | 24 小时共 300 万 token，随后 360 小时每天 100 万 token，此后每天 30 万 token |
| `monthly-10m` | 每月 1000 万 | 每个自然月 1000 万 token |
| `unlimited` | 不限量 | 无期限、无限额 |

用户的 `planId: null` 表示继承 `defaultPlanId`，字符串表示指定套餐。修改默认套餐或编辑套餐后，使用该套餐的账号立即按原注册时间计算现行阶段。管理员始终不限量。默认套餐在初始化时按当前 `ALTER_DEFAULT_TOKEN_QUOTA` 匹配或创建。两个官方开关同时开启时，初始化默认使用官方试用。升级时，旧的显式月额度匹配到相同额度的套餐，旧的显式无上限匹配到「不限量」。早于覆盖标记的历史库中，保存过的月额度一律视为显式配置。其余账号继承网关默认套餐。重启沿用已保存的设置和套餐。

新库启用多账号模式后开放注册。升级前已处于多账号模式或存在邀请码记录的库保留邀请注册。

### 设备配对

节点和本地 Brain 的 WebSocket 升级请求发送 `X-Alter-Protocol-Version: 1`。网关对版本不匹配返回 HTTP `426`，响应为 `{ code: "PROTOCOL_VERSION_MISMATCH", error: string, serverProtocolVersion: number, clientProtocolVersion: number | null }`。无此请求头的旧 Brain 按 v1 处理。实例仍检查节点的 `hello.protocol`，不匹配时发送 `{ type: "rejected", reason, ...上面的版本错误字段 }` 后关闭连接。客户端较旧时提示「请升级 Alter 桌面端 / 节点」，服务器较旧时提示「请升级服务器」。

两种设备入口都返回 `{ user, nodeToken?, nodeId?, sessionToken, server }`。账号未设置 Brain 时只建立网关会话，省略节点令牌和 ID，Mac App 随后启用本地 Brain。`user` 为 `{ id, username, role }`，`nodeId` 是 Brain 的节点记录 ID。`nodeToken` 用于节点连接。`sessionToken` 是普通网关会话，App 可以根据响应的 `Set-Cookie` 为内嵌网页设置会话。Cookie 名中的端口是网关监听端口。网关根据请求的 `Host` 和反代设置的 `X-Forwarded-Proto` 返回外部 `server` origin。

配对码形如 `ABCD-EFGH`，有效期 10 分钟，输入时大小写和连字符均可忽略。网关只保存码的哈希，在同一 SQLite 事务中校验、消费并创建会话。过期、无效和已消费的码均返回 `400`。设备密码登录与网页登录共用限流，错误密码返回 `401`。兑换配对码独立按 IP 限流，每个滚动分钟允许十次失败，达到上限返回 `429`。

网关用当前用户的身份请求其 Brain 创建节点。名称重复时尝试追加 ` (2)`、` (3)` 等后缀。如果 Brain 注册失败，网关注销刚创建的会话，使用配对码的用户需要重新生成码。通过 `DELETE /api/nodes/:id` 可撤销节点令牌并断开节点连接。网页会话可通过 `POST /gateway/logout` 注销。

### 本地 Brain

新注册的普通账号没有 Brain 和受管实例。未配对的 Mac 登录后，App 领取 Brain 配对码、下载运行包并启动本地 Brain，再把这台 Mac 配对为节点。首次中转上线后，窗口加载应用页。设置失败时可在「电脑 → 这台 Mac」重试。账号已有本地 Brain 时，后续电脑作为普通节点配对。已有云端 Brain 的普通账号仍可将它搬到 Mac。

网关停止已有受管进程后签发 `brain.<userId>.<secret>`，账号库保存摘要和经 AES-256-GCM 加密的账号专用信任密钥。Mac 在回环端口运行 Brain，主动建立到网关的 WebSocket。网关通过中转代理 HTTP、SSE 和 WebSocket，本地 Brain 校验回环地址和信任头。

账号未设置 Brain 或本地中转离线时，网关对网页导航返回 `503` 离线页，分别提示下载 App 设置 Brain 或打开原来的 Mac，页面可下载 App、刷新和退出登录。对 `/api/*` 返回 `503 {"error":"Brain offline"}`，`/gateway/*` 的账号、配对和模型接口继续由网关处理。Mac App 可从 `/gateway/desktop/app` 打开本机设置。

| 接口 | 认证 | 请求与响应 |
| --- | --- | --- |
| `POST /gateway/pairing-codes` | 网页会话 | 可传 `{ purpose: "brain" }` 签发 Brain 配对码。省略时签发节点配对码。两种配对码只能由对应接口兑换 |
| `POST /gateway/brain/claim` | Brain 配对码 | 接收 `{ code, name, setupToken? }`，按设备配对规则限流。App 可预先生成本次设置令牌，以便响应丢失时仍可撤销。`201` 返回 `{ userId, token, trustSecret, env }`。账号已有本地 Brain 时返回 `409` |
| `GET /gateway/brain/export` | Brain Bearer 令牌 | 云端受管进程停止后，返回用户数据的 `application/gzip` 字节流。SQLite 文件使用一致快照，跳过日志边车文件、锁文件和符号链接 |
| `POST /gateway/brain/cloud` | Brain Bearer 令牌或网页会话 | 普通账号返回 `403`「云端 Brain 暂未开放」 |
| `POST /gateway/brain/cancel-setup` | Brain Bearer 令牌 | 首次中转上线前可撤销本次设置，恢复原账号状态并吊销本次 Brain 令牌。成功返回 `204` |
| `GET /gateway/brain/connect` | Brain Bearer 令牌 | WebSocket 升级。同账号的新连接替换旧连接 |
| `GET /gateway/brain/runtime.json` | Brain Bearer 令牌 | 返回 `{ version, sha256, size, entry }`，`size` 单位为字节 |
| `GET /gateway/brain/runtime.tgz` | Brain Bearer 令牌 | 返回 gzip 压缩的运行包。清单或运行包缺失时返回 `404` |

`env` 使用受管实例同源的模型等配置，筛除密钥、令牌、密码、飞书、邮件和管理员环境变量，并将 `ALTER_LLM_BASE_URL` 指向网关对外的 `/gateway/llm/v1`。节点启动时再注入 Brain 令牌、信任密钥、回环地址和数据目录。本地 Brain 和中转协议见 [ADR-0033](../adr/0033-local-brain-and-relay.md)。

容器镜像构建时生成包。手动部署在构建 Web 资源后，用 Node 24 在仓库根目录运行 `node scripts/build-brain-runtime.mjs`，也可传 `--web-dist <目录>` 读取已构建的静态资源。脚本按已安装的生产依赖关系打包工作区源码和静态资源。

### 模型代理

节点、受管 Brain 和本地 Brain 通过 `/gateway/llm/v1` 调用 OpenAI 兼容接口，使用 `Authorization: Bearer <token>`。节点沿用配对令牌。本地 Brain 使用 Brain 令牌，沿用同一账号的套餐、额度与托管密钥，用量来源记录为 `brain`。对本地账号，节点令牌校验请求也经过中转。网关根据令牌前缀找到 Brain，通过 `POST /api/internal/node-token` 校验，成功和失败结果均缓存 60 秒。删除节点后，已缓存的令牌最多继续通过 60 秒的新请求认证。内部接口只接收带网关信任密钥的回环请求，公网网关对该路径返回 `404`。

受管 Brain 启动时，网关把 `ALTER_LLM_BASE_URL` 设为本机代理地址，把 `ALTER_LLM_API_KEY` 设为按账号派生的实例令牌。实例令牌只在运行时派生和传递。管理员的外部 Brain 继续使用自己的模型配置，其直连调用不进入网关账本。

| 方法与路径 | 行为 |
| --- | --- |
| `GET /gateway/llm/v1/models` | 返回 `{ object: "list", data: [{ id, object: "model", contextWindow, maxTokens, input }] }`。普通账号依次列出已托管的自有模型和已配置的套餐别名 `hub/task`、`hub/main`。别名另含 `reasoning`。请求头 `X-Alter-Model-Source: plan` 只列套餐。管理员可查看完整套餐目录 |
| `POST /gateway/llm/v1/chat/completions` | 套餐模式使用网关环境里的 `ALTER_LLM_BASE_URL` 和 `ALTER_LLM_API_KEY`。普通账号只能请求已发布的别名或自己的托管模型 ID。别名始终走套餐，托管模型走自己的上游和密钥 |

普通账号的套餐请求由 Hub 按环境配置依次尝试，首段输出后停止回退。JSON 和 SSE 只输出标准聊天字段、别名和用量，隐藏上游元数据。客户端断开时取消上游请求。流式请求省略 `stream_options` 时，网关补上 `{ "include_usage": true }`。请求格式问题返回通用 400，套餐链不可用返回 502。管理员和自有模型请求保留上游响应。对话请求的 JSON 请求体上限为 32 MiB。

模型目录缺少能力时，默认上下文窗口为 1,000,000 token，最大输出为 131,072 token，输入支持文字和图片。Brain 的主会话和内置任务收到上游明确拒绝图片的 HTTP 400 或 422 时，若该模型的输入能力来自默认值，会用文字占位并重试一次，同时将识别结果写入 Brain 数据目录的 `model-capabilities.json`。模型页的手动设置优先。

`accounts.sqlite` 按账号、自然月、模型标识和调用来源（`node`、`instance` 或 `brain`）累计请求数与输入、输出 token。聊天取不到 `usage` 时只记请求数。有限套餐的流式请求会要求上游返回 `usage`。用量归到请求开始转发时的自然月及套餐窗口。达到额度时，网关返回 OpenAI 格式的 `429 quota_exceeded`，说明重置时间并提示「设置 → 模型」。没有自动重置时间的阶段会直接说明。已放行的请求仍可能把账面用量推过额度。

- `stage` 按账号和阶段起点累计该阶段的 hub 套餐调用。阶段切换时开始另一阶段的计量。
- `day` 按账号及 hub 本地日期累计每日窗口内的 hub 套餐调用，本地午夜重置。两段每日窗口在同一天交接时，当天已用量继续计入新上限。
- `month` 按账号统计自然月套餐用量。月中更换套餐或阶段后，使用当月已经入账的总量。

主模型和内置任务模型共用账号额度。Claude Code、Codex 等使用自有账号的执行器直接调用其供应商。使用自有模型密钥的代理请求可以在额度耗尽后继续调用，仍计入月度统计，新的自有请求标为 `hub/own`，不占用套餐额度。升级前的月度用量无法可靠区分来源，保留原计数。

官方试用从注册起计时。H1 在首 24 小时结束当天开启优惠期，并在第 16 个自然日零点结束。H2 从首 24 小时结束起持续 360 小时，因此可能在日中切换到每天 30 万。日界默认仍为上海时间，配置了 `ALTER_TZ` 的 hub 改用该时区。H1 已入账的首日和每日用量按原键保留。旧每日记录只有上海日期标签，更换时区时无法重新划分历史用量。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /gateway/quota` | 已登录 | `{ plan, planId, planName, stageLabel, limit, used, remaining, resetsAt, timeZone }` |
| `GET /gateway/me/model` | 已登录 | `{ mode, own, usage, quota, allowance }` |
| `PUT /gateway/me/model` | `{ baseUrl, apiKey, model }` | 验证成功后保存，返回与读取相同的结构 |
| `DELETE /gateway/me/model` | 已登录 | 删除托管模型，返回与读取相同的结构 |
| `GET /gateway/admin/usage` | 管理员 | `{ month, users: [{ id, username, role, mode, quota, inputTokens, outputTokens, requests, allowance }] }` |

`mode` 为 `plan` 或 `own`，表示是否配置了托管密钥。普通账号的请求由所选模型决定。套餐用量按 `hub/main`、`hub/task`、`hub/asr` 和 `hub/tts` 归集，未标明来源的旧记录合并为 `hub/other`。`own` 为 `{ baseUrl, model, keyHint }` 或 `null`，`keyHint` 显示密钥末四位，四位及以下完全遮盖。数据库使用由网关密钥派生的 AES-256-GCM 密钥加密供应商密钥。托管地址支持公网 HTTP(S)，保存时优先请求 `/models`，供应商不支持时用一次小型对话验证。`usage` 包含 `{ month, inputTokens, outputTokens, requests, byModel }`，其中 `month` 形如 `2026-12`，`byModel` 的每项包含 `model, inputTokens, outputTokens, requests`。外层 `quota` 等同于当前的 `allowance.limit`。

`allowance` 与 `/gateway/quota` 结构相同。`plan` 兼容 H1 的 `trial-first-day`、`trial-daily`、`daily`、`monthly` 和 `unlimited`，通用阶段窗口使用 `stage`。`planId` 和 `planName` 指向实际生效的套餐，管理员显示 `planId: null` 和 `planName: "不限量"`。`stageLabel` 是当前阶段的展示文案，例如「试用首日」「每月额度」「第 2 阶段」。

`limit`、`used`、`remaining` 的单位是 token，有限额度的 `remaining` 最小为 0。`resetsAt` 是下一次窗口重置或阶段切换的 Unix 毫秒时间戳，取先到者。`timeZone` 是显示该时间所用的 IANA 时区。有限且无限期的 `stage` 窗口返回 `resetsAt: null`。不限量时 `limit`、`remaining`、`resetsAt` 均为 `null`，`used` 显示当月用量。

恢复托管配置须同时恢复网关主密钥和账号库。部署决策见 [ADR-0032](../adr/0032-model-proxy-in-gateway.md)。

### 托管语音

[ADR-0049](../adr/0049-online-asr.md) 的两路配置独立生效。只给 Hub 注入，URL 是 HTTPS 基址，Hub 追加 `/chat/completions`，禁止重定向。容器监督进程和网关派生实例时移除语音变量。

| 变量 | 示例或用途 |
| --- | --- |
| ALTER_ASR_URL | https://dashscope.aliyuncs.com/compatible-mode/v1 |
| ALTER_ASR_API_KEY | 千问 Bearer 密钥 |
| ALTER_ASR_MODEL | qwen3-asr-flash |
| ALTER_TTS_URL | https://api.xiaomimimo.com/v1 |
| ALTER_TTS_API_KEY | MiMo api-key 请求头 |
| ALTER_TTS_MODEL | mimo-v2.5-tts |
| ALTER_TTS_VOICE | 默认冰糖 |

使用实例或已配对 Brain 的 Bearer 令牌。与 Hub 同机且直连文字模型的正式 Brain 用共享密钥派生只适用于回环语音请求的令牌，访问本机 ALTER_GATEWAY_PORT（默认 4300）。语音始终走套餐，无自有密钥回退。每个账号每种能力每分钟最多 10 次。仅输出业务结果，忽略上游注释及模型信息。

- `POST /gateway/llm/v1/audio/transcriptions` 接收 `audio/wav`，标准 44 字节头的 16 kHz 单声道 PCM16 LE，最长 180 秒。返回 `{"text":"…"}`。长录音由 Brain 分段，Hub 对每段的网络故障、408、429 或 5xx 最多重试两次，每次超时 30 秒。
- `POST /gateway/llm/v1/audio/speech` 接收 `application/json`，例如 `{"text":"明天见","style":"轻声","stream":true}`。text 必填，上限 2000 个 UTF-16 码元，style 可选，上限 256。默认返回 `audio/wav` 二进制。stream 为 true 时边接收边返回 `audio/pcm; rate=24000; channels=1`，PCM16 LE，无 WAV 头，HTTP 分块与音频帧无关。出声后失败断开连接，不重放。
- 输入无效返回 400、413 或 415，节点凭据返回 403，超频或套餐耗尽返回 429，未配置返回 503，上游失败返回 502。代理需允许至少 6 MB 上传和 100 秒读取超时，并关闭流式响应缓冲。
- Brain 请求附带 `TE: trailers`。Hub 在非流式响应头或 PCM 结束时的 HTTP 尾部字段 `x-alter-speech-usage` 返回两个逗号分隔的整数，依次为套餐输入和输出 token。代理须转发尾部字段。断流或代理移除尾部字段时，Brain 仍记调用次数，插件 token 可能少计，Hub 账本独立结算。
- 通过准入后记一次请求，内部重试不重复记账。成功或已输出部分音频时按上游 token 结算。缺失或用量为零时，转写按音频秒数向上取整，合成按正文与风格的 Unicode 码点数计输入 token。用量见 `GET /gateway/me/model`。在独立环境导出上表变量后，执行 `node packages/gateway/test/manual-speech.ts --live` 进行付费验证。脚本用临时内存账号、本机随机端口和固定测试语句，检查 WAV、PCM 首音、回转识别与计量，不连接部署中的 Hub。

### Mac App 分发

分发接口无需登录。网关从 `ALTER_DESKTOP_RELEASES` 指定的目录读取清单和安装包。发布方式见 [Mac App 自动更新](../../packages/desktop/README.md#自动更新)。

| 方法与路径 | 响应 |
| --- | --- |
| `GET /gateway/desktop/latest.json` | 原样返回清单，设置 `Cache-Control: no-store`。缺少清单时返回 `404` JSON |
| `GET` 或 `HEAD /gateway/desktop/files/<文件名>` | 按文件名流式提供安装包。文件名仅允许英文字母、数字、点、下划线和连字符。返回 `Content-Length` 与 `Accept-Ranges: bytes`，支持单段字节范围，返回 `206` 或 `416`。成功响应允许缓存一年 |
| `GET` 或 `HEAD /gateway/desktop/download/dmg` | `302` 跳转到清单中的 arm64 DMG URL |
| `GET` 或 `HEAD /gateway/desktop/download/pkg` | `302` 跳转到清单中的 arm64 PKG URL |

清单包含 `version`、`date`、可选的 `notes` 及 `files.arm64`。每种安装包记录 `url`、`sha256` 和 `size`（字节）。URL 可以相对于网关 origin，也可指向外部 HTTP(S) 下载地址。每个版本的安装包 URL 应始终对应同一份文件。

## nginx 与 frp

公网 nginx 终止 TLS。frp 使用 TCP 隧道，把公网机回环上的 14300 转发到 Mac 网关的 4300。让公网仅能通过 nginx 访问网关，避免直接访问隧道端口时伪造代理头。以下域名、认证令牌和证书路径为部署占位值。

公网机的 `frps.toml` 中指定代理监听地址（此设置作用于该 frps 的代理端口，已有共享部署也可通过防火墙限制 14300）。

```toml
bindPort = 7000
proxyBindAddr = "127.0.0.1"
auth.method = "token"
auth.token = "REPLACE_WITH_FRP_TOKEN"
```

Mac 的 `frpc.toml` 使用同一令牌。

```toml
serverAddr = "frp.example.org"
serverPort = 7000
auth.method = "token"
auth.token = "REPLACE_WITH_FRP_TOKEN"

[[proxies]]
name = "alter-gateway"
type = "tcp"
localIP = "127.0.0.1"
localPort = 4300
remotePort = 14300
```

nginx 的 `http` 块中加入下列配置。关闭代理缓冲和压缩使 SSE 帧及时送达，HTTP/1.1 和 Upgrade 头用于节点与网页 WebSocket。

```nginx
map $http_upgrade $alter_connection {
    default upgrade;
    ''      '';
}
server {
    listen 443 ssl;
    server_name alter.example.org;
    ssl_certificate     /etc/nginx/tls/alter.crt;
    ssl_certificate_key /etc/nginx/tls/alter.key;

    location / {
        proxy_pass http://127.0.0.1:14300;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $alter_connection;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_cache off;
        gzip off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```
