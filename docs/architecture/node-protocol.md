# 节点协议（v1）

类型定义由 `packages/node-protocol/src/index.ts` 导出。决策背景见 [ADR-0026](../adr/0026-gateway-and-nodes.md)、[ADR-0041](../adr/0041-android-node.md) 和 [ADR-0042](../adr/0042-node-settings.md)。

## 角色

- **hub**：某个用户自己的 Alter 实例（大脑）。管理员的 hub 是正式实例。普通账号可使用网关拉起的受管实例，或迁移到自己的电脑。
- **节点（node）**：运行 `packages/node` 的电脑或云端容器，或运行原生 Alter 节点 App 的安卓设备。
- **网关**：对外入口。节点连接经网关按 token 中的 `userId` 转发到该用户的 hub。

## 配对与连接

首次配对可选以下方式，三种方式都使用 hub 签发的节点令牌 `<userId>.<secret>`，hub 只存 secret 的哈希。

- **使用账号密码。** 运行 `alter-node login --server https://<域名> --username <用户名>`。终端提示输入密码且不回显，也可从标准输入读取第一行。
- **使用配对码。** 先在已登录的网关网页生成配对码，再运行 `alter-node pair --server https://<域名> --code ABCD-EFGH`。配对码有效期 10 分钟，只能兑换一次。
- **使用节点令牌。** 从网页「设置 → 我的电脑」创建节点并取得令牌，执行 `alter-node pair --server https://<域名> --token <token>`，或使用页面提供的安装命令。`--token` 与 `--code` 互斥。

三种方式都支持 `--name <电脑名>` 和一个或多个 `--root <目录>`。账号密码与配对码方式默认使用去掉 `.local` 后缀的主机名，并额外取得网页会话。App 可以直接导入 `@alter/node/pairing` 的 `loginDevice` 和 `pairDevice`，传入 `{ server, username, password, name?, roots?, dir? }` 或 `{ server, code, name?, roots?, dir? }`。函数保存本地配置，返回网关的设备凭证、`config` 和 `setCookie`，供 App 设置内嵌网页的会话。见[网关设备接口](gateway.md#设备配对)。

配置目录在 macOS 为 `~/Library/Application Support/alter-node/`，Windows 为 `%APPDATA%\alter-node\`，Linux 为 `~/.config/alter-node/`。`config.json` 保存节点令牌和稳定的本机 UUID，用作 `hello.nodeId`。网关返回的 `nodeId` 标识 Brain 的节点记录。网页会话令牌单独写入同目录的 `session`，POSIX 权限为 `0600`。

1. `alter-node run` 打开 `wss://<域名>/api/node/connect`，请求头 `Authorization: Bearer <token>`。网关按 `userId` 转发（含 WebSocket upgrade），hub 校验 secret，失败回 `rejected` 并关闭。
2. 节点发 `hello`（协议版本、名称、平台、可用代理、允许的工作目录、未对账的任务以及可选的 `capabilities`、`browser`、`adapters`、`sources`、`adapterCliEffects` 和 `ghVersion`），hub 回 `welcome`（含配对记录 `nodeId`、各任务已确认的 `ackSeq`，声明来源时另有 `sourceAckSeq`）。设置 `ALTER_NODE_CLOUD=1` 的节点上报 `cloud: true`，仅使用 `/work` 作为任务根目录，也不探测浏览器。
3. hub 每 20 秒发送 `ping`，节点回 `pong`。60 秒无消息视为离线。节点断线后指数退避重连（1 秒起，上限 60 秒）。

`welcome.nodeId` 对应 `GET /api/nodes` 中的 `id`，用于补全已有配对的 Brain 节点 ID。旧 Brain 可以省略此字段。`hello.nodeId` 是节点本机设备 ID。两个字段都使用 1–256 个 UTF-16 代码单元的字符串。

首次握手绑定本机设备 ID，沿用创建配对时分配的节点名。已绑定的节点重连时，Brain 用新的 `hello.name` 更新配对记录，并通过 `nodes` SSE 事件推送最新节点列表。独立 Brain 和经 Gateway 访问的 Brain 均使用各自的配对记录。

`hello.platform` 接受 `darwin`、`linux`、`win32` 和 `android`。安卓节点用 `nodeVersion` 上报 App 版本，发送 `harnesses: []`、`tasks: []`，没有工作目录时发送 `roots: []`。自动派发忽略没有代理的节点，在线安卓节点不会挡住云端回退或向其他节点离线排队。显式指派给安卓节点时，Brain 返回没有可用代理的错误。

macOS 节点在启动时读取并缓存登录 shell 的 PATH，供代理探测和子进程使用。Windows 和 Linux 沿用启动环境的 PATH。

通过环境启动节点时，`ALTER_NODE_SERVER` 和 `ALTER_NODE_TOKEN` 会在本地尚无配对配置时写入 `config.json`。云端节点默认名为「云端节点」，配对命令和卷配置见 [SM 部署手册](../../deploy/sm/README.md)。

## 本地 Brain 与中转（#216）

1. 网页生成 Brain 用途的配对码。在目标电脑运行 `alter-node unpair` 清空已有配对，保留 roots、代理路径和模型配置。
2. 运行 `alter-node brain enable --server https://<域名> --code ABCD-EFGH [--name <名称>]`。节点领取 Brain 凭据，下载并校验 SHA-256，导入云端数据，启动 Brain 完成健康检查和回环配对。
3. 运行 `alter-node run` 或启动后台服务。节点监督 Brain 子进程、建立到网关的中转，并连接自己的回环端口。启动时检查运行包清单并更新。Brain 崩溃或中转断线时独立按指数退避重试。Mac App 完成迁移后会重启后台服务。
4. `alter-node brain status` 可查看位置、进程、中转状态、运行包版本和端口。`alter-node brain disable` 停止本地 Brain 并将一致快照上传到云端。加 `--discard-local` 表示沿用此前的云端数据。完成后本机需要重新配对。

`brain.json` 存在节点配置目录，权限为 `0600`。运行包按版本存入 `brain/runtime/`，迁入数据存入 `brain/data/`。本地 Brain 子进程用 `ALTER_DATA_DIR`、`ALTER_WEB_HOST`、`ALTER_WEB_PORT`、`ALTER_GATEWAY_SECRET` 与 `ALTER_LLM_API_KEY` 接收运行路径和凭据，Mac App 使用 `ELECTRON_RUN_AS_NODE=1` 启动同一运行包。

网关分配非零流 ID，在一条 WebSocket 上复用多个 TCP 字节流。二进制帧是 `[type:u8][streamId:u32 BE][payload]`，类型值依次为 `1 OPEN`、`2 DATA`、`3 END`、`4 RESET`。网关发出 OPEN 后，节点连接本地回环端口。DATA 每帧最多 64 KiB。END 只关闭发送方向，RESET 结束整条流。WebSocket 缓冲超过 4 MiB 时各流暂停发送，低于阈值后恢复。WebSocket 断开时销毁其所有流。节点和网页沿用原有接口，见[网关接口](gateway.md#本地-brain)。

## 任务

- hub 发 `task.start`。节点检查代理可用，显式 `cwd` 必须解析为 `roots` 内的既有目录。新任务省略 `cwd` 时，在第一个授权目录下创建 `AlterWorkspace/YYYY-MM-DD-短名`，短名带随机后缀以区分同名任务。启动条件不满足时回 `task.end{status:"failed"}`。
- 节点启动时和代理版本探测一起执行 `gh --version`。探测成功后通过 `hello.ghVersion` 上报版本，并在发给本机代理的任务提示中说明可以直接调用 `gh`、可用 `gh <命令> --help` 查用法。
- 运行中节点发 `task.event`（文本、思考、工具调用、工具结果、状态）。每个任务内 `seq` 从 1 递增，覆盖该任务的所有节点消息（event、approval.request、task.end）。
- hub 对收到的消息回 `ack{taskId, seq}`。节点把未确认的消息存在本地（配置目录下 `outbox/<taskId>.jsonl`），重连后按 `welcome.ackSeq` 补发。hub 按 `seq` 去重，因此重发安全。
- `task.message`：任务运行中补充要求（Claude 用流式输入追加用户消息；Codex 用 `turn/steer` 或下一轮 `turn/start`；ACP 和 pi 在本轮结束后再发一次提示）。
- `task.stop`：中断（Claude `interrupt()`；Codex `turn/interrupt`；ACP `session/cancel`；pi RPC `abort`），之后必须发 `task.end{status:"interrupted"}`。
- `resume`：`continue_from` 时 hub 带上次 `task.end.nativeSessionId` 和任务实际 `cwd`，节点用代理的原生会话续接（Claude `resume`；Codex `thread/resume`；ACP `session/resume` 或 `session/load`；pi `--session`）。省略 `cwd` 时优先使用会话原有目录。

### 报告（一定产生）

1. 支持该集成的代理通过本地 stdio MCP 调用 `finish({summary, refs})`。节点记下报告，`reportSource: "finish"`。内置 pi 的报告取最后一条非空助手正文。
2. 代理一轮结束但没调用 `finish`：取本轮最后一条非空助手正文，`reportSource: "last_message"`。
3. 失败、中断、代理进程退出、超时：`status` 为 `failed` / `interrupted`，报告写明原因并附最后的输出，`reportSource: "failure"`。
4. 一个任务默认只跑一轮；`task.message` 触发的后续轮次结束后再发一次 `task.end` 不允许——节点只在任务真正结束时发一次 `task.end`。任务内多轮时，以最后一轮为准。
5. `task.end.cwd` 可携带任务实际目录。`report.artifacts` 最多携带 50 条新增或修改的文件绝对路径，`report.artifactOmitted` 记录余下数量。较长的路径清单可在 `task.end` 前分批放在 `task.event{kind:"status", artifacts}` 中发送。盘点只比较文件元数据，跳过符号链接和常见依赖、构建及缓存目录，并用 Git 忽略规则过滤变更。任何一次快照超过 20,000 个文件或读取失败时，`report.artifactScanFailed` 表示盘点未完成。这些字段可以省略，hub 仍接受旧节点报告。
6. 长报告全文保存在写入方（节点或 Brain）本机的 `~/AlterWorkspace/reports/`，写入失败时使用本机的私有临时目录。节点通过 `report.fullReportPath` 把绝对路径交给 hub，由 hub 在给主会话的报告节选中标注。

## 已有会话

用户在代理自己的界面（opencode TUI、dsh 网页、Claude Code、Codex）里已有的对话，Alter 可以列出并接着做，用户回到原界面能看到 Alter 续写的内容。

- `hello.harnesses[].sessions` 为 true 表示节点能列出并续接该代理的会话。
- hub 发 `sessions.list{requestId, harness, cwd?, limit?}`，节点回 `sessions.result`（新到旧，含标题、更新时间和 `inRoots`；失败给 `error`）。不进 seq/ack，断线由 hub 超时重问。
- 上报 `browser.files` 能力的本机节点把浏览器截图、快照等输出写到节点工作区的 `browser-output/`，回执给出绝对路径和节点 ID。hub 可用浏览器操作 `read_output{path}` 读回其中的文件，供 `view_image`、`send_file` 使用，大小上限见 `browserFileMaxBytes`。上传和拖放可读取节点 roots、工作区与输出目录里的文件，临时副本保留到浏览器关闭。云端节点不开放此能力。
- 已有会话被用户交给 Alter 时，若工作目录不在 roots 内，hub 可向上报 `roots.add` 能力的在线节点发 `roots.add{requestId,cwd}`。节点解析实际目录，在配置锁内原子更新 `config.json`，追加目录并保留其他 roots。随后回 `roots.add.result{requestId,roots}` 或 `roots.add.result{requestId,error}`。后续任务和会话查询直接读取更新后的配置。该请求按连接关联，等待上限为 25 秒。云端节点不开放此能力。
- 续接：`task.start.resume` 填该会话的 `sessionId`。ACP 代理用 `session/resume`（或 `session/load`），Claude 用 `resume`，Codex 用 `thread/resume`。会话正被原界面占用（如 dsh 的会话锁）时，任务以 `failed` 结束并写明原因。

## 审批

- 代理请求权限时，节点发 `approval.request`（原生工具名、参数、按工具推断的 `effect`、一句人话摘要），挂起代理等待。
- hub 交给 broker（审批模型、四档按钮、始终允许等，与内置任务一致），回 `approval.answer`。`deny` 时节点拒绝该操作并把 `note` 告诉代理。
- 节点断线期间挂起的审批：重连后重发；hub 端审批超时按现有规则处理。
- 权限档位映射（节点按此配置代理）：

| Alter | Claude Code | Codex | ACP（dsh、opencode） | 内置 pi |
|---|---|---|---|---|
| restricted | `permissionMode: "default"`，所有工具经 `canUseTool` | `approvalPolicy: "untrusted"`，sandbox `read-only` | 每个 `session/request_permission` 都问 | `read,grep,find,ls,edit,write`，无审批，禁用 `bash` |
| auto | `permissionMode: "acceptEdits"`，命令经 `canUseTool` | `approvalPolicy: "on-request"`，sandbox `workspace-write` | read/edit 类自动允许一次，其余问 | 只读工具加 `bash,edit,write`，无审批 |
| full | `permissionMode: "bypassPermissions"` | `approvalPolicy: "never"`，sandbox `workspace-write` | 全部自动允许一次 | 与 auto 相同 |

## 主会话视角

- 主会话能力列表里出现「我的电脑」：每个节点的名称、在线状态、可用代理。
- `dispatch_task` 接受 `runner: { node?: <节点名或 id>, harness?: "claude-code" | "codex" | "opencode" | "dsh" | "pi", session?: <已有会话 id> }` 和可选 `cwd`。省略 `runner` 时由 Brain 执行 Alter 任务。传 `runner: {}` 时，Brain 按最近 30 天任务数、最近使用时间、电脑名称排序选择在线节点。指定代理后仅考虑提供该代理的在线电脑。省略代理时优先使用该电脑近 30 天最常用且可用的代理，无历史则按上面的顺序选择。主会话用 `node_sessions` 列出指定代理已有的会话，续接时指定对应电脑。
- 自动派发在任一用户电脑在线时仅考虑用户电脑。全部离线时，优先使用带有可用代理的在线云端节点，回执和记录显示「落到云端节点（你的电脑都不在线）」。没有符合条件的云端节点时，仍可排到最常用的配对电脑。排队状态为 `queued`，回执提示「已排队，电脑上线后开始」。节点 `hello` 后 hub 按派发顺序发 `task.start`。没有可选节点或电脑时，自动派发返回错误。
- 节点事件写进运行记录。Alter 接管的会话收到 `task.end` 后生成任务报告并唤醒主会话。用户直接续聊的原生会话默认未接管，聊天记录仍可由网页查询。

## 内置 pi（#212）

- 节点在 PATH、`<节点配置目录>/tools/bin` 和 Mac App 的受管工具目录探测 `pi`，通过 `pi --version` 后上报可用。Brain 需要先升级到接受 `pi` 枚举的版本。启动 Mac App 时若已配对且 pi 不可用，App 用现有队列后台安装一次 `@earendil-works/pi-coding-agent`，成功后重启节点刷新能力。失败写日志，下次启动再尝试。
- 节点每次启动 pi 任务前，用配对令牌请求 `GET <server>/gateway/llm/v1/models`。返回列表的首项是默认模型，新会话也可通过 `alter-node harness model pi <模型 ID>` 选择列表内的模型。续接保留仍可用的原模型，否则使用网关默认模型。节点将网关给出的 `contextWindow`、`maxTokens` 和 `input` 写入 pi 模型配置。连接只提供模型 ID 的旧网关时，由 pi 填充这些参数。
- 节点设置 `PI_CODING_AGENT_DIR=<节点配置目录>/pi-agent`，在该目录原子更新 `models.json`。POSIX 下目录为 `0700`，配置文件为 `0600`。结构为 `{"providers":{"alter":{"baseUrl":"<server>/gateway/llm/v1","api":"openai-completions","apiKey":"$ALTER_PI_NODE_TOKEN","models":[{"id":"provider/model"}]}}}`。pi 支持 `$变量名` 取值，子进程用环境变量接收节点令牌，发出 `Authorization: Bearer <节点令牌>`。节点生成的 pi 配置不保存令牌，模型供应商密钥由网关持有。
- 已验证 npm 包 1.8.0 的无头模式。`-p` 输出最终正文，`--mode json` 单次运行并输出 JSONL，节点使用常驻的 `--mode rpc` 通过 stdin/stdout 交换 JSONL。用 `get_state` 取会话 ID，`prompt` 发任务，`message_update` 和 `tool_execution_*` 转发进度，`message_end` 取最终正文和错误。等 `agent_settled` 后结算或发下一轮。停任务发 `abort` 后回收进程树。任务关闭 pi 的模型自动重试，网关返回 429 时，报告保留响应的中文 `error.message`。
- `--session-dir` 将节点管理的 pi 会话保存为 `pi-agent/sessions/<时间戳>_<会话 ID>.jsonl`，使用 `--session <文件>` 原地续写。列表只包含节点管理目录中、工作目录仍在授权 roots 内的会话。用户其他 pi 配置目录下的会话保持独立。
- pi 以 `--tools` 限定工具，关闭扩展、MCP、技能与提示模板。`--no-approve` 忽略项目本地配置与资源。pi 1.8.0 的内置 `bash`、`edit`、`write` 直接执行，RPC 没有这些工具的审批请求。`extension_ui_request` 和 `extension_ui_response` 用于扩展对话框，例如同一 `id` 的 `confirmed: true` 或 `confirmed: false` 可答复扩展发起的确认。
- restricted 禁用 `bash`，允许直接读取、编辑和写入文件，派单工具描述与任务报告会提示该行为。节点检查任务的起始工作目录是否在授权根目录内。pi 文件工具可使用绝对路径，访问范围由节点进程的操作系统权限决定。auto 与 full 也允许 `bash`。

## 节点转接器（#172，协议 1 扩展）

支持此功能的节点在 `hello.adapters` 中发送完整摘要数组，空数组也表示支持。支持它的 hub 在 `welcome` 返回 `adapterRpc: true`。节点收到确认后补发当前快照，覆盖握手期间完成的发现。旧节点可省略该字段，旧 hub 仍能接收 hello 并继续派发代理任务。远程转接器要求 WSS，本地回环地址也可用 WS。

| 方向 | 消息 | 语义 |
|---|---|---|
| 节点 → hub | `adapters.state {adapters, adapterCliEffects?}` | 完整替换在线快照。工具发现异步进行，状态为 off、connecting、ok 或 error。 |
| hub → 节点 | `tool.call {callId, adapterId, toolName, args, expectedEffect?}` | 使用节点本地的转接器 ID 和工具名。Brain 携带 Broker 所见的效果，节点拒绝效果已变更的调用。 |
| 节点 → hub | `tool.result {callId, ok, content?, isError?, error?, attachmentIds?}` | content 为脱敏后的文本。成功完成传输的工具仍可返回 isError。可选的 `attachmentIds` 引用同一节点和插件已上传的附件。 |
| hub → 节点 | `tool.cancel {callId}` | 中止当前连接上的调用。节点也会在 WS 断开或本地截止时间到时中止。 |
| hub → 节点 | `adapters.manage {requestId, action, adapterId?, presetId?, payload?}` | action 支持 list、presets、create、preset.create、patch、refresh、remove。创建与补丁采用 Web API 的请求体。 |
| 节点 → hub | `adapters.manage.result {requestId, ok, data?, error?, status?}` | list 返回摘要数组，presets 返回目录，创建、修改、刷新返回摘要，删除返回 null。失败可附 HTTP 状态码。 |

转接器摘要含 `id, name, kind, capabilityId, enabled, state, detail?, tools, effects`。每个工具含 `name, description, effect, defaultEffect, inputSchema?`。配置、密钥和运行参数留在节点。hub 用配对记录 ID 派生实例内的 capabilityId；网页以 hub 返回的值为准。只有 enabled 且 state 为 ok 的工具才注册。注册沿用普通插件入口，主会话租约、任务工具、Broker 的只读放行、写操作审批和始终允许授权均沿用现有规则。

`kind` 支持 `mcp`、`cli`、`http` 和 `native`。原生插件由节点管理，Android 实现 `tool.call` / `tool.result` / `tool.cancel` 即可提供工具。原生插件的 `capabilityId` 可填本地插件 ID，Brain 会派生自己的标识符。Brain 保留上次声明的原生工具，离线调用返回「节点离线，上次在线时间：<ISO 8601>」。

命令行规则通过可选的 `adapterCliEffects` 以节点转接器 ID 为键随快照上报，包含已配置的效果前缀和可选的 `ghApi: true`。Brain 和节点对同一参数计算效果，显式的逐工具覆写优先。节点按本地配置核对 `expectedEffect`，审批与执行之间发生效果变化时拒绝调用。旧 Brain 忽略新增字段，按静态效果发出的调用若与节点计算的效果不同，会被节点拒绝。

以上 RPC 按当前认证连接关联，不进入任务日志、seq 或 ack。hub 等待最多 120 秒，断线、撤销或替换连接时立即结束等待。管理超时也可能已经保存配置，重连后先查询摘要。节点默认保存 `adapters.json`、AES-256-GCM 加密的 `adapter-secrets.json` 与随机本机密钥 `adapter.key`，POSIX 权限为 0600。

### 本机管理

`alter-node adapter presets` 列出预设。`adapter add` 从标准输入或 `--file FILE` 读取 JSON，适用于所有三种转接器和两种 MCP 传输。以下示例保存一个包装本机 Git 的 CLI 转接器。

```sh
echo '{"id":"git","name":"Git","kind":"cli","config":{"command":"git","help":"Run git with an argv array"}}' | alter-node adapter add
echo '{"auth":"gh"}' | alter-node adapter add --preset github
alter-node adapter list
alter-node adapter effect git run irreversible
alter-node adapter disable git
alter-node adapter enable git
alter-node adapter refresh git
alter-node adapter remove git
```

所有子命令接受 `--dir DIR`。运行中的守护进程通过私有本地套接字处理命令。守护进程停止时，CLI 获取同一写锁保存更改，下次启动自动加载。离线 list 展示已保存的工具，启用项的 connecting 状态表示尚未在当前进程建立连接。

## 节点设置（ADR-0042，协议 1 扩展）

| 方向 | 消息 | 语义 |
|---|---|---|
| 节点 → Brain | `settings.state {settings: NodeSettings}` | 握手完成后发送完整快照，内容变化时去抖 1 秒再发送。`{groups: []}` 也表示节点支持设置。 |
| Brain → 节点 | `settings.apply {seq, item, value}` 或 `settings.apply {seq, item, action}` | `item` 和 `action` 使用上报的 ID。`value` 随控件类型取布尔值或字符串。 |
| 节点 → Brain | `settings.result {seq, ok, error?}` | 原样返回请求的 `seq`，`ok` 为布尔值，失败时可附错误文案。随后发送新的 `settings.state`。 |

`NodeSettings` 由 `groups` 数组组成，最多 20 组。每个 `SettingGroup` 含 `id`、`title`、`hint?`、`pluginId?` 和最多 40 项的 `items`。`pluginId` 使用插件目录中的 ID。每个 `SettingItem` 含 `id`、`title`、`titleSmall?`、`detail?`、`state?`、`control?` 和 `actions?`。`state` 可取 `ok`、`warn`、`error` 或 `unknown`。`control` 为 `{type: "toggle", value: boolean}` 或 `{type: "text", value: string, placeholder?: string}`。

每个设置项最多有 4 个 `SettingAction`。动作含 `id`、`label`、`style?`、`confirm?` 和 `local?`。`style` 可取 `primary`、`plain` 或 `danger`。`confirm` 提供确认文案，`local: true` 的动作由设备上的原生桥执行，Brain 拒绝转发。分组 ID 和设置项 ID 各自在节点快照内唯一，动作 ID 在所属设置项内唯一。所有 ID 长 1–256 个 UTF-16 代码单元，所有文本长至多 500 个 UTF-16 代码单元。WebSocket 帧沿用 1 MiB 的传输上限。

Brain 在内存中保存最新快照及接收时间 `settingsAt`，断线期间可读，重启后由节点重新上报。`seq` 是 Brain 分配的正安全整数，只关联原连接上的请求和结果，独立于任务或来源序列。Brain 等待最多 10 秒，连接断开或被替换时结束等待。设置请求即发即用，过期的回执会被忽略。网页接口见[节点设置](web-api.md#节点设置adr-0042)。

## 节点消息来源（ADR-0041）

在 `hello` 中声明 `sources?: { id: string; name: string; adapterId: string }[]`。列表是完整快照，最多 128 项。来源 `id` 在同一配对节点内唯一且稳定，`name` 是显示名，`adapterId` 是所属插件的本地 ID（小写字母、数字或连字符，1–48 字符）。来源 ID 及显示名最多 256 个 UTF-16 代码单元。调整声明后重新连接并发送完整列表。Brain 在断线期间保留上次的声明和停用状态。

```json
{"type":"source.event","seq":1,"sourceId":"inbox","at":1796716800000,
 "item":{"id":"message-42","title":"课程更新","body":"课程通知正文","url":"https://example.org/message/42","ref":"conversation/7/message/42"}}
```

`at` 是事件的 Unix 毫秒时间。条目必须有稳定的外部 `id`（1–256）和非空白 `title`（最多 512），可选 `body`（16,000）、`url`、`ref`（各 2,048）、`publishedAt`（128）、`repo` 和 `type`（各 256）。这些可选字段均为字符串，长度按 UTF-16 代码单元计算。Brain 将标题、正文和引用作为不可信外部数据提交现有消息分诊。是否唤醒主会话由分诊决定。

所有来源共享一个按配对节点持久化的序列。首次从 1 开始，连续递增。节点将分配的序号和待发帧一起写入本地 outbox，经握手确认后按序发送。`hello.sources` 存在时，`welcome.sourceAckSeq` 给出 Brain 已提交的累计游标（初始为 0）。重连时清理游标及之前的帧，继续补发后续帧。重新安装且失去序列状态时，先从 `welcome.sourceAckSeq + 1` 恢复编号。任务序号与此游标独立。

| hub 回帧 | 处理 |
|---|---|
| `{"type":"source.ack","seq":1}` | 持久化接收成功，清理 `seq` 及之前的 outbox 帧。 |
| `{"type":"source.ack","seq":2,"error":{"code":"duplicate_item","message":"此来源的外部消息 ID 已接收"}}` | 已确认该游标，按同一方式清理 outbox。错误码还有 `duplicate_sequence`（重发已确认序号）、`unknown_source`（当前 hello 未声明该来源）、`source_disabled`（Brain 已停用该来源）。这些回执均不会再次分诊。 |
| `{"type":"source.error","seq":3,"expectedSeq":2,"code":"sequence_gap","message":"来源事件序号不连续"}` | 游标没有推进。从 `expectedSeq` 补发。 |

外部 ID 的去重范围是配对节点和来源 ID。Brain 将去重记录、事件和游标在同一事务中提交。停用或未知来源的下一条合法序号也会推进游标，避免阻塞其余来源。

## 节点附件上传（ADR-0041）

`POST /api/node/attachments` 使用与 WebSocket 相同的节点 Bearer 令牌。请求体是一个文件的原始字节。

```http
POST /api/node/attachments
Authorization: Bearer <userId>.<secret>
X-Alter-Adapter-Id: reader
X-Alter-Filename: %E6%88%AA%E5%9B%BE.png
Content-Type: image/png
```

`X-Alter-Adapter-Id` 是最近一次 `hello.adapters` 或 `adapters.state` 声明的本地插件 ID。`X-Alter-Filename` 是 UTF-8 百分号编码的文件名，解码后最多 512 个 UTF-16 代码单元。客户端可提供 `Content-Type` 或省略，让附件库根据内容及扩展名推断。每个文件上限为 25 MiB（26,214,400 字节），支持分块传输。成功返回 `201` 和 `{id, name, type, size, sha256, source}`。其中 `id` 是附件 UUID，`name` 是入库后的文件名，`size` 是字节数，`sha256` 为小写十六进制，`source` 为本地插件 ID。

错误响应为 `{error: string}`。令牌无效或已吊销返回 `401`，请求头无效返回 `400`，未声明的插件返回 `404`，超限返回 `413`，multipart 或非 identity 内容编码返回 `415`。

`tool.result` 在 `ok: true` 时可包含 `attachmentIds?: string[]`，最多 32 个 UUID。Brain 校验附件属于正在执行该调用的配对节点及插件，将入库路径及元数据以邮件附件相同的不可信格式交给主会话。模型可用 `view_image` 查看图片。未知或其他插件的 ID 会产生工具错误。上传本身不触发主会话。

## 节点浏览器（#214，协议 1 扩展）

节点通过 `ego-browser nodejs` 验证能列出任务空间，成功时在 `hello.capabilities` 上报 `browser`。旧节点可省略能力字段，仍然能接代理任务。支持配置的节点还在 `hello.browser` 上报后端、检查结果和可调用的工具。Brain 通过 `welcome.browserRpc` 确认支持配置，节点随后可用 `browser.state` 更新清单。扩展令牌保存在节点。支持通过安全连接写入令牌的节点在 `hello.browserTokenWrite` 上报 `true`。写入使用 `browser.call` 的管理请求 `configure`，响应只包含令牌是否已设置。管理请求 `open_extension` 在本机检测到的目标浏览器中打开固定的扩展商店链接，返回检测结果和提示。Brain 按当前连接计算可用位置，断开后立即移除对应位置。

协议版本仍为 1。支持 `profile` 的节点设置 `hello.browserProfile: true`，Brain 通过 `welcome.browserProfile: true` 确认。握手确认前，已选择 `profile` 的节点对 Brain 报告 `off`；确认后用 `browser.state` 报告实际模式。旧版 Brain 继续看到 `off`，节点仍保留本地选择。新版 Brain 对旧节点的独立配置切换请求返回 409，等节点升级再应用相应的 YAML 覆盖。

| 方向 | 消息 | 语义 |
|---|---|---|
| hub → 节点 | `browser.call {callId, timeoutMs, operation}` | 用本机 ego 执行。操作为 `{command: "nodejs" 或 "skill", script}`，截图使用 `{command: "screenshot", name, id, label, limit}`，由节点生成并清理临时 PNG。扩展模式发送 `{command:"mcp",name,args,revision,effect}`，由节点核对工具清单和效果。配置请求使用 `{command:"manage",request}`。 |
| 节点 → hub | `browser.result {callId, output, more?}` 或 `{callId, error}` | 输出可分帧。中间帧的 `more` 为 true，末帧省略。快照和脚本结果按原有规则处理，截图返回包含 Base64 PNG 的 JSON。节点截图上限为 6 MiB。 |
| hub → 节点 | `browser.cancel {callId}` | Brain 超时或调用被取消时中止。节点也在收到取消、连接断开或本地超时时结束 ego 子进程。 |

浏览器 RPC 只接受原认证连接的响应，不进入任务出站日志，也不排队或重放。连接断开或被替换时，Brain 结束等待并返回中文错误。Brain 在审批前固定位置。ego 工具使用原有效果分级，Playwright 工具将 `readOnlyHint: true` 映射为 read，其余映射为 write。节点核对后端和工具版本后执行。审批模型如需页面上下文，只读取同一位置的识别信息。

浏览器工具接受可选的 `node`（名称或 ID）。默认 `ALTER_BROWSER=auto`，优先选择近期最常用的在线浏览器节点，没有时尝试 Brain 本机。指定电脑时返回该电脑的状态或结果。`local` 只走 Brain，`node` 只走节点，`off` 禁用。每个会话在各位置单独保存 ego 空间，审批和执行均使用同一位置的空间。
