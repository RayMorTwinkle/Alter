# 开发 Alter 插件

先确认用户要接入什么、允许哪些操作。现有插件、转接器或 RSS / JSON / GitHub 模板能满足时，直接复用。需要自写时，在独立目录写包并用替身数据试跑。下文的源码路径以 Alter 仓库根目录为基准。

## 选运行位置

- **Brain 插件**在 Brain 所在机器运行，适合邮件、飞书、日历、RSS 等服务。私有工具和轮询来源优先用下文的自写包。要接入渠道，参考 `apps/brain/src/plugins.ts` 的原生注册。
- **节点插件**在配对设备运行，适合依赖本机浏览器、App、文件或编程代理的能力。桌面浏览器参考 `apps/node/src/browser.ts`，安卓原生工具参考 `apps/android/app/src/main/java/top/raymor/alter/node/hit/HitToolModels.kt`。

一个插件可注册多项能力。MCP、CLI、HTTP 都是实现方式。分类见 [ADR-0035](../../../../docs/adr/0035-plugins-by-placement-and-registration.md) 和 [ADR-0037 § 插件](../../../../docs/adr/0037-open-source-shape.md#插件)。

## 注册需要的能力

| 能力 | 当前入口 |
|---|---|
| 主会话工具 | 原生 `AlterPlugin` 的 `capability.actions` 与 `tools` 一一对应。主会话用 `enable_tool` 启用普通工具。节点工具通过 `hello.plugins` 上报，由 Brain 路由 `tool.call`。见 `packages/core/src/capabilities.ts`、`packages/core/src/node-plugins.ts`。 |
| 任务工具 | 已启用的同一组工具也可供 Alter 任务调用。原生动作设 `mainOnly: true` 时只供主会话。自写包的工具名是 `ext-<id>_<name>`。见 `packages/core/src/main.ts`、`apps/brain/src/ext-plugins.ts`。 |
| 消息来源 | Brain 自写包在清单 `sources` 声明名称和 `minIntervalSeconds`，同名处理函数返回带稳定 `id`、`title` 的条目数组。首轮成功拉取建立基线。节点来源走下文的 `source.event`。见 `packages/plugin-runtime/examples/rss/`、`packages/plugin-runtime/src/index.ts`。 |
| 对话渠道 | 清单声明 `channel: true`，通过 `ctx.channel` 承接主人消息和审批。来源条目另走分诊。 |
| 执行器（harness） | 节点实现 `ExecutorPlugin`，在 `apps/node/src/executors.ts` 注册，通过 `hello.harnesses` 上报。 |
| 能力命令 | 在清单顶层声明 `command`，宿主根据工具生成子命令。详见下文。 |
| 设置描述 | Brain 清单顶层 `settings` 声明表单，`secrets` 生成独立的密钥设置项。节点以 `settings.state` 上报 `NodeSettings.groups`，插件分组用插件本地 ID 填 `pluginId`，用 `scope` 指定放在节点详情（`anywhere`）或设备的「本机」设置（`device`）。节点处理 `settings.apply` 后回 `settings.result`，再上报状态。`local: true` 动作由设备本地执行。见 `packages/core/src/plugin-settings.ts`、`packages/node-protocol/src/settings.ts`、`apps/node/src/settings.ts` 和 [ADR-0042](../../../../docs/adr/0042-node-settings.md)。 |

## 对话渠道与设置

只有完全可信的插件才能作为渠道。收到消息先验证平台身份和配对主人，再调用 `ctx.channel.submit({id,text,attachments,reply})`。重投必须使用同一 id，reply 可含 taskId、notificationId、heartbeatId。非主人消息用 `ctx.emit`。只有已配对主人亲自点击匹配的审批卡片时才调用 `ctx.channel.answer(requestId,decision)`。不得由模型代点。

实现 `channel.notifications(items,ctx)` 和 `channel.approvals({pending,answered},ctx)`，两者均为可重放的完整快照。发送前落盘意图与平台幂等键，保存远端回执后用 `ctx.channel.delivery(id,"delivered",at)` 确认，无法确认时报告 `"unconfirmed"`。反馈用 `ctx.channel.feedback(id,"useful")` 或 `"useless"`。审批消失时用 answered[requestId] 对账。见 SDK 的 ChannelNotice、ApprovalSnapshot 和 [ADR-0055](../../../../docs/adr/0055-one-plugin-contract.md)。

设置页可声明 `statusHint` 和 `guide:true`，后者要求 setup GET /guide 返回 fields 和 steps。check 返回的检查项可含 code 和 action，见 [网页 API](../../../../docs/architecture/web-api.md)。公开回调仅允许静态 GET 路径，清单声明 publicCallback，处理函数负责验证平台或 OAuth state。

## 把 MCP / 命令行工具包成插件

在插件清单声明工具的输入 schema 和实际效果，处理函数把参数转成下游调用，并把结果或错误转成简明回执。包装 MCP 时用 SDK 连接 stdio 或 HTTP，选择要公开的工具并在处理函数中用 `callTool` 调用。包装 CLI 时用固定可执行文件和参数数组启动子进程，给它设定超时、处理退出码，并在返回前剔除凭据。原生 Brain 插件可参考 `apps/brain/src/adapters.ts` 的工具注册方式；依赖设备资源时可参考上面的节点工具入口。

临时接入 MCP 在 Brain 的「插件 → 全部 → 外部工具」添加，见 [ADR-0023](../../../../docs/adr/0023-adapters.md)。

## 安装与热重载 Brain 自写包

1. 复制 `plugins/_template` 到独立目录，修改清单的 id、name、version、description 和工具。用 `apiVersion: 1`，brain.entry 为包内相对 .mjs 路径。外部包须声明 resources。有 npm 依赖时附 package-lock.json，安装使用 npm ci --ignore-scripts。入口从 @alter/plugin-sdk 导入 definePlugin，默认导出 definePlugin(() => ({ tools: { async echo(args, ctx) { return args } } }))。轮询见 packages/plugin-runtime/examples/rss，sources 中的 name 对应实现同名函数 (ctx) => Item[]。每次启用创建新实例，init(ctx) 初始化，close() 释放资源。不要缓存某次请求的 ctx。
2. 用已登录的 Brain Web API 提交 `POST /api/ext-plugins/install`，请求体为 `{"path":"/absolute/package"}`，路径必须在 Brain 所在机器可读。请用户在网页核对权限和结果并批准待审 SHA-256。插件以宿主进程的用户权限运行，子进程提供崩溃隔离。声明所需密钥，由用户在设置里填写。见 [自写插件 Web API](../../../../docs/architecture/web-api.md#自写插件) 和 [ADR-0016 修订](../../../../docs/adr/0016-self-written-plugins.md)。
3. Brain 从实例数据目录（`ALTER_DATA_DIR`）下的 `plugins/registry.json` 恢复已批准版本，代码存于 `plugins/packages/<sha>/`。批准新版本、启停或回滚后，宿主停止旧 worker 并重新注册，无需重启 Brain。改源目录后重新提交安装提案。见 `packages/core/src/config.ts`、`packages/plugin-runtime/src/store.ts`、`apps/brain/src/ext-plugins.ts`。

清单和处理函数的例子见 `plugins/calendar` 和 `plugins/sources`。仓库内和安装包使用同一个 Context。安装包的入口为 .mjs，可直接导入 @alter/plugin-sdk，也可导入其 /calendar-time 和 /poller 子路径。

- settings 数组每项填写 key（大写英文和下划线）、label、help、required、type（text、secret、toggle、select）。select 另填 options，除 secret 外可填 default。ctx.settings 按 key 读取，保存后重开实例。check(ctx) 返回 {state, detail?}，state 可选 ok、needs-config、error。
- init(ctx) 在启动时运行一次，其 ctx 在 close 前有效。web 项可标 setup 为 true，停用后仍允许用户打开该配置接口。此时 ctx.setupOnly 为 true，一次请求一个临时实例，只允许发布来源、访问私有配置、写响应和日志，不启动轮询。
- command 填 name、description 和按工具短名索引的 examples。宿主按工具声明生成子命令。describe 为 true 时实现 describe({tool, arguments}, ctx)，只返回审批所需的字符串字段。skills 列出包内 skills/ 下的目录名。
- ctx.callId 在同一次工具调用重放时不变。ctx.dataDir 保存插件自己的数据库，ctx.kv 适合小状态。ctx.privateState.get(key) 和 patch({key: value}) 读写加密字符串，null 删除。键使用小写字母开头，可含数字、点、短横线、下划线。
- dynamicSources 为 true 时用 ctx.publishSources 发布整个列表，每项含 id、name、enabled、status。ctx.emit({source,ref,at,title,summary}) 只接受已声明或已发布的来源，宿主标记为不可信。agenda 为 true 时在 init 和每次修改后调用 ctx.publishAgenda，包含全部未删除项，每项有 id、title、start、end、allDay，时间用毫秒，可附 location、notes。快照最多 10000 项和 3 MiB。

消息来源用 `eventSources` 声明运行时 ID 或 `运行时ID:子名`。例如安装包 post 可声明 `["ext-post"]`。动态来源使用已经发布的 `feed:名称`。调用 `await ctx.emit({source,ref,at,summary,deliveryKey})` 后再推进游标。ref 给用户和工具定位消息，deliveryKey 可省略，默认使用 ref。多账号插件应在投递键中加入账号身份。宿主按来源保留最近 8192 次投递的去重记录。

清单按需设置 `watchSource`、`ownMessages`、`fileDelivery` 为 true 并实现同名处理函数。监听提供 authorize 和 poll，轮询结果与实时消息使用相同投递键。fileDelivery 收到文件内容和可选收件人，重放使用 ctx.callId。声明 `attachments: true` 后可调用 `ctx.attachments.read(path)` 读取工作区文件，或 `ctx.attachments.receive({name,source:ctx.pluginId,bytes,idempotencyKey})` 传入异步字节流，单文件上限 25 MiB。参见 plugins/mail。连接状态变化调用 ctx.statusChanged()，宿主用 check(ctx,false) 读取当前状态。

工具声明副作用和 inputSchema。network、secrets、borrows、hostCapabilities 逐项申请，安装后仍需授权宿主能力。开发测试从 @alter/plugin-sdk/testing 导入 mockContext(overrides)，用返回的 ctx 调用工具并检查 calls。未提供的能力会抛错。

### v1 节点半边与网页

仓库内插件使用工作区 package.json，将清单放在 plugins/<目录名>/alter-plugin.json，入口及运行时代码放 src。目录名应和 id 一致，以便清单损坏时保护来源。下划线开头目录不加载。外部安装包的运行时 ID 是 ext- 加清单 id，节点上报时使用这个完整 ID。节点只负责设备，模型、通知和语音调用放在 Brain 半边。参考 plugins/phone/alter-plugin.json 和 src/index.ts。

例如接收一类只供本插件处理的节点消息，在模板中保留 brain 和 resources，将 tools 换成以下声明。

```json
{
  "node": {
    "sources": [{ "name": "inbox", "sourceId": "inbox" }],
    "routes": [{ "name": "ping", "method": "POST", "path": "/ping" }]
  },
  "web": [{ "name": "last", "method": "GET", "path": "/last" }]
}
```

入口对应如下。节点的 hello.sources 需要将 inbox 的 adapterId 设为本插件运行时 ID。事件 ID 在来源内须稳定。示例仅保存不含正文的接收时间。

```js
import { definePlugin } from "@alter/plugin-sdk";

export default definePlugin(() => ({
  nodeSources: {
    async inbox({ receivedAt }, ctx) {
      await ctx.kv.set("last", receivedAt);
      return "consume";
    }
  },
  nodeRoutes: {
    async ping(request, ctx) {
      return { status: 200, body: { device: ctx.nodeId } };
    }
  },
  web: {
    async last(request, ctx) {
      return { status: 200, body: await ctx.kv.get("last") };
    }
  }
}));
```

- 来源应在 10 秒内返回 consume 或 triage，只有 triage 才转入分诊。进程中断可导致重放，通知使用固定 id。异常和超时不分诊。timeout、upstream、unavailable 会再尝试一次，最终失败按来源合并告警。bypassDisabled 仅允许来源关闭分诊后仍处理紧急事件。
- 节点 POST /api/node/plugins/<运行时 ID>/ping，网页 GET /api/plugins/<运行时 ID>/last。处理器收到 params、query、body。nodeId 来自认证。网页 ctx.nodeId 为 null。路由可返回 {status, contentType, body}，body 为异步字节迭代器。允许 application/octet-stream、application/x-ndjson 和 audio/wav。
- 节点半边只供自己的 Brain 半边使用时，用 node.service 代替 node.tools，逐项声明 {name, effect, management?, timeoutMs?}，两边声明必须一致。用 ctx.nodes.list() 取节点、revision 和 capabilities，用 ctx.nodes.call({node, operation, revision, args}) 调用，返回 {content, isError}。能力变化后旧 revision 会被拒绝，重新选择后再调用。management 操作在节点后端关闭时仍可用。只读工具不能调用写操作。错误提示「结果未确认」时先核实，不要自动重试。节点输出目录里的文件用 ctx.nodes.artifact({node, name}) 按需读取。节点入口见 `apps/node/src/node-plugin.ts`。等待时间超过 resources.timeoutMs 的工具，单独声明 tools[].timeoutMs。
- 工具随电脑或后端变化时，用 dynamicTools: {effect} 代替 tools，effect 是上限。listTools({nodes}, ctx) 返回 [{node, revision, tools}]，node 为 null 表示 Brain 本机，revision 照抄 nodes 里的值。每个工具写 {name, description, effect, inputSchema, readWhen?, replay?, timeoutMs?, management?}，inputSchema 可用完整 JSON Schema，不要自己加 node 参数。readWhen 如 {action:["list"]}，列出哪些参数取值只是读取。management 用于配置电脑，仅主会话可用。callTool({name, args, node, revision}, ctx) 执行，位置已由宿主选定并审批，ctx.nodes 只能访问这个节点。本机条件变化时调用 ctx.statusChanged() 让宿主重新询问。
- 按会话保存资源时用 ctx.conversationId 作键，声明 taskEnd: true 并在 taskEnd({conversationId}, ctx) 里释放。
- 节点工具策略填 node.tools，validator 引用 validators 下的同名函数，输入原始结果字符串，返回布尔值。通知动作只引用自己声明的工具和流。node.streams 列出流 ID，ctx.stream.target(id) 生成当前设备的媒体目标。
- 申请 hostCapabilities 时每项写 capability 和 purpose。ctx.model 的 prompt 和 messages 二选一，messages 只收 user / assistant 的文本。用 thread 关联同组调用。ctx.speech.asr({wav, thread}) 接收 16 kHz 单声道 PCM16 WAV。用 for await 消费 ctx.speech.tts({text, thread}) 返回的 24 kHz 单声道 PCM16 LE。worker 单个 JSON 帧上限 4 MiB，含 Base64，长音频需先切段。并发宿主调用最多八个，及时消费流。错误读取 code、retryable 和 message，业务提示使用错误码，日志不写原文或凭据。

## 接入节点执行器

以 `apps/node/src/executor-plugin.ts` 的草案契约为准。导入 `apiVersion`（当前为 `1`），提供 `id`、`name`、插件自身的 `version` 和 `settings`，可选填 `command`。`id` 用 1–48 个小写字母、数字或连字符，首字符须为字母或数字。注册表拒绝版本不符或重名的插件。节点通信另有 `packages/node-protocol/src/index.ts` 的 `protocolVersion = 1`。

- `detect(context)` 探测可执行文件、就绪状态和已安装版本。支持取消，诊断里省略凭证。
- `start(task, sink, { dir, config, env })` 返回带 `message(text)` 和 `stop(interrupt)` 的 `RunningTask`。用 `sink.event` / `assistant` 报输出，`session` 报原生会话 ID，`approve` 请求审批，`turn` 报回合结果。见 `apps/node/src/adapters/types.ts`。
- 需要系统 Node.js 的执行器可声明 `requiresSystemNode: true`。探测版本、启动任务和查询会话时，用节点提供的 `context.env` 启动子进程。节点会清除 `ELECTRON_RUN_AS_NODE`，并从 `PATH` 移除 Electron 的 `node` 启动脚本目录。在 macOS 和 Linux 上，`cliProbe` 会检查 CLI 安装包中形如 `>=x.y.z` 的 `engines.node`。若 `PATH` 中的 Node.js 缺失或版本不符，会从 fnm、nvm 和 Volta 的常见目录中选择最高的兼容版本，并把它的 `bin` 目录放到该执行器的子进程 `PATH` 首位。若仍无合适版本，依赖系统 Node.js 的 CLI 会报为 `needs_setup` 并说明原因。自带运行时的桌面候选仍可探测。
- `settings` 可声明 `modelSetting`、`pathSetting`，使用节点保存的覆盖值与路径编辑校验。需要原生会话历史时同时实现 `sessions.list` 和 `sessions.read`，用 `add` / `results` 收集列表，用 `onClose` 登记清理，`read` 返回 `{ cwd, inRoots, items }`。
- 可选的 `preserveFailureText` 让宿主保存完整失败报告时保留原始转义换行。见 `apps/node/src/tasks.ts`。

照 `apps/node/src/executor-plugins/codex.ts` 导出插件对象并加入 `executors.ts` 的注册表，随节点代码部署。

## 在 `brain_bash` 暴露能力命令

在清单 `command.name` 填可执行名。每个工具对应一个子命令，工具短名中的下划线换成短横线。参数、说明和副作用沿用工具声明。主会话需先获准使用 `brain_bash`。Brain 生成命令目录和 `--help`，每次执行都回调 Brain，经 Broker 校验实际效果并审批。

内置命令包括 `memory`、`schedule`，插件按启用情况提供 `browser`、`cal`、`mail` 和 `feishu`。清单示例见 `plugins/calendar/alter-plugin.json`。在 `brain_bash` 里用 `browser --help` 或 `browser <子命令> --help` 看实参示例。默认简短回执，`--full` 输出完整纯文本，`--receipt json` 返回完整 JSON 回执，含 `status`、`exitCode` 和可用的 `message`、`nextStep`、`output`、`files`。[ADR-0040](../../../../docs/adr/0040-capabilities-as-commands.md) 记录命令设计。

## 宿主能力

节点插件在 `hostCapabilities` 逐项声明 `capability` 和面向用户的 `purpose`。在 Brain 注册的来源处理器也可提供声明。执行前检查授权，未获授权时停用对应操作。见 [ADR-0046](../../../../docs/adr/0046-plugin-host-capabilities.md)。

- `notify` 发送普通通知，`notify.live` 发布可持续更新、带操作的通知。
- `records` 管理插件自己的产出，`schedule` 登记和执行后台任务。
- `stream` 传输实时媒体，`speech.asr` 转写语音，`speech.tts` 合成语音。
- `model` 请求模型推理，`sync` 同步插件声明的状态。同步内容应只包含必要字段。

完整示例见 [plugins/phone](../../../../plugins/phone/src/index.ts)。从 `alter-plugin.json` 的用途声明和默认授权开始，再看 `answer.ts` 如何处理来电、`recordings.ts` 如何处理录音。

## 接收外部推送

- **计划中 · 手机小程序 → 节点。** 节点插件声明带令牌保护的接收端点，小程序只往端点推消息，节点把消息转成来源事件。目前没有通用端点声明、接收路由或公开的 HTTP 请求契约。见 [ADR-0037 § 插件](../../../../docs/adr/0037-open-source-shape.md#插件)。
- **已实现 · 节点 → Brain。** 配对节点在 `hello.sources` 声明 `{ id, name, adapterId }`，再通过 WebSocket 发送 `{ type: "source.event", seq, sourceId, at, item }`。`at` 用 Unix 毫秒，`item` 至少含稳定 `id` 和非空 `title`。未被消费且允许分诊的事件作为不可信外部数据进入分诊，不能授予工具权限或直接触发执行。见 `packages/node-protocol/src/index.ts` 和 `packages/core/src/node-sources.ts`。
- **已实现 · 确认与重放。** 安卓 outbox 持久化帧和递增序号，按 `source.ack` 清理已确认帧，重连按 `welcome.sourceAckSeq` 补发，序号有缺口时从 `expectedSeq` 补发。Brain 按节点序号及来源内条目 ID 去重。见 `apps/android/app/src/main/java/top/raymor/alter/node/core/NodeProtocol.kt`、同目录 `NodeSocket.kt` 和 [节点协议](../../../../docs/architecture/node-protocol.md#节点消息来源adr-0041)。哈工大新消息使用此流程，Brain 在「插件 → 来源」控制是否进入分诊。见 [ADR-0041](../../../../docs/adr/0041-android-node.md) 与 [路线图 B1](../../../../docs/roadmap.md#第三批m5-渠道)。

## 效果、审批与回执

- 按实际副作用声明 `read`、`write` 或 `irreversible`。读取按 `read`，发消息、标已读、改外部状态按 `write`，不可撤销的操作按 `irreversible`。同一原生工具随参数改变效果时用 `effectFor(args)`。
- 审批刻意从宽，启用能力免审，实际调用过 Broker。只读通常放行，普通写入可由审批模型按用户近期原意放行，风险操作再问用户。用户拒绝后停手并如实报告。见 `packages/core/src/effect-policy.ts`、`packages/core/src/broker.ts` 和 [ADR-0021](../../../../docs/adr/0021-permission-loosening.md)。
- 回执首行先写状态，再给结果或具体原因和下一步。成功时给可用的结果、路径或后续动作，失败时指出该修什么，等待审批时说明卡片已发出。可照 `apps/android/app/src/main/java/top/raymor/alter/node/hit/HitTools.kt` 的文本回执和 `packages/core/src/commands.ts` 的 `status` / `nextStep`。

## 常见做法

- **借用浏览器只读。** 自写包在 `borrows` 列出工具名，用 `ctx.borrow(tool, args)`，例如读取已打开页面的 `browser_snapshot`。来源只能借用当前启用且本次调用实际为 `read` 的工具。小红书 #88 的方案是借用浏览器低频只读拉取，仍在计划中。见 `apps/brain/src/ext-plugins.ts` 和 [路线图 C2](../../../../docs/roadmap.md#以后)。
- **同名服务按机制拆开。** 例如一个插件走 QQ 官方接口做对话渠道，另一个用设备侧读取提供来源。分别声明设置、效果和工具。
- **让主会话验收。** 请主会话逐个试用插件的全部工具和已注册命令，命令先看 `--help`。写操作用测试数据并走正常审批。逐项报告调用结果、失败原因、下一步和审批表现。来源先建立基线，再加一条测试消息，检查分诊及重复投递。

### 产出和任务

清单 hostCapabilities 声明 records、schedule 及用途。ctx.records.create({id,kind,status,thread,meta,raw}) 创建产出，kind 须先在清单 records 声明：{kind,name,statuses:[{name,label,failed?}],fields:[{name,label}]}，网页「产出」据此显示名称、状态和 raw 里的文字字段。update(id,{status,meta,raw,actions}) 浅合并字段。号码、转写、总结等放 raw，meta 只保存允许长期保留的索引。get(id) 缺失返回 null，list({kind,status,before}) 最多返回 100 条，不含 raw。append(id,index,bytes,last,format) 连续追加同一个附件，格式 binary 或 pcm48，序号从 0 开始，相同重发幂等。pcm48 是 48 kHz 单声道 PCM16LE，每块最多 6 秒。speech.asr({recordId,from,thread}) 从块序号 from 开始，自动选取不超过 180 秒的片段，返回 {text,next}。保存 next 再继续。过期和删除后拒绝写入。

清单 tasks 例如 [{"name":"process"},{"name":"sweep","everyMs":3600000}]，入口 tasks 提供同名 async ({key},ctx) 函数。节点请求中 await ctx.schedule("process",id,Date.now()) 登记一次唤醒。同名同键覆盖，成功返回后确认，异常一分钟后重试。周期任务的 key 为空。任务或网页处理器用 await ctx.forRecord(id) 取得宿主绑定原节点的 Context，不能传入任意设备编号。记录 actions 为 [{name,label,route}]，route 必须匹配清单 web 声明的 POST 路径。

ctx.check(["model","speech.asr"]) 检查当前作用域的授权和额度，不预扣。每次真实调用仍可能失败。实时语音可用 ctx.speech.asr({pcm16,realtime:true,thread})，pcm16 为单声道 16 kHz 小端字节。宿主请求并发八个，路由最长 120 秒，同名任务逐个执行，每次最长 15 分钟。清单周期任务最短一秒。先保存检查点再返回。清单和 SDK 均不提供通用事件订阅或插件设置占位方法。
