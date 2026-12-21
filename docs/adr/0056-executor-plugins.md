# ADR-0056 执行器插件：用户自己接入新的编程代理

- 状态：已接受（2026-12-21 质询讨论定稿）
- 日期：2026-12-21
- 关联：[ADR-0037](0037-open-source-shape.md)（A5 执行器做成节点插件）、[ADR-0039](0039-harness-readiness.md)、[ADR-0055](0055-one-plugin-contract.md)

## 背景

执行器是在节点上替主会话干活的编程代理。现在内置 5 个：Claude Code、Codex、opencode、dsh、pi。`apps/node/src/executor-plugin.ts` 已经有一份 apiVersion 1 的契约（探测、启动、可选的原生会话历史、模型和路径设置），但只能在 `executors.ts` 的静态数组里注册。用户想接入新的 CLI（Grok build、Kimi Code、zcode、Antigravity CLI……），只能改仓库、重新打包。

这类 CLI 更新很快，Alter 不可能逐个内置适配，所以这是一个必须交给用户（或 Alter 自己）适配的扩展点。

外部现状（2026-12）：编程代理正在收敛到 ACP（Agent Client Protocol，编辑器与代理之间的标准协议）。

- Gemini CLI、Kimi CLI、Qwen Code、opencode、Codex、Claude Code 都能通过 ACP 接入，Antigravity CLI 有官方的 `agy acp`。
- 官方的 ACP Registry 列出了各家代理的启动方式。
- 仓库里 opencode 和 dsh 已经共用 `adapters/acp.ts`，每个只需 120–170 行。

同一个概念目前有 harness、executor、adapter、代理四种叫法。

## 决策

### 一、执行器是插件的一种，只有节点半边

- 执行器用 ADR-0055 的同一个 `alter-plugin.json`，声明 `provides.executor`。安装、批准、版本号、启停和其他插件走同一套。
- 界面和文档里统一叫「执行器」；代码里统一用 `executor`，删除 `harness` / `HarnessAdapter` 等旧叫法。协议字段改名随版本升级一次完成。

### 二、三档适配

| 档 | 适用 | 用户要做什么 | 能力 |
|---|---|---|---|
| ① 声明式 ACP | 支持 ACP 的 CLI | 零代码：在节点设置里「添加执行器」，填启动命令（如 `agy acp`），或从 ACP Registry 选一个 | 审批、流式输出、会话续接；协议支持时还有历史会话列表 |
| ② 代码适配插件 | 不支持 ACP 的 CLI | 写一个实现 `ExecutorPlugin` 的插件包，装到节点上，批准后生效 | 取决于实现 |
| ③ 由 Alter 编写 | 用户不想动手 | 告诉主会话「帮我接上 X」 | Alter 先判断是否支持 ACP：支持就生成①的配置，不支持就按 self-dev 技能写②，再走批准 |

- **不支持「一次性输出」模式**（只能 `cli -p "…"`、中途无法请求审批的 CLI）：它会绕过权限模型。
- 声明式 ACP 的配置项：`id`、显示名、启动命令和参数、版本探测命令、可选的模型参数写法、权限档位到启动参数或环境变量的映射。
- 节点设置里展示 ACP Registry 的列表。读取失败时只能手填命令，不影响已经装好的执行器。

### 三、内置执行器

- Claude Code、Codex、pi 保留各自的原生协议适配：它们的原生协议比 ACP 更完整（例如 Codex 的命令级审批、原生会话记录），改走 ACP 会退化。
- opencode、dsh 改成①的声明式配置，作为样板，删除各自的专用代码。
- 核心里写死的执行器名单（`node-state.ts` 的优先级、`node-selection.ts` 的提示词、`broker` 里 Codex 的命令降级）改为由执行器自己声明：优先级、提示词里的一句介绍、是否需要命令级降级。

### 四、信任边界

- ②档插件安装前展示来源和内容摘要（SHA），用户批准后才装，换版本要重新批准。
- 运行时不隔离：执行器本身就要启动任意进程，隔离没有意义。审批仍由 Alter 的权限模型负责（执行器通过协议请求审批）。
- 新加的执行器默认只在用户自己的电脑节点启用；云端节点（与 Brain 在同一台服务器）需要手动打开。

### 五、原生会话历史是可选的

ACP 执行器通过协议的 `session/list`、`session/load` 提供历史。不提供的执行器，只是在「任务 → 节点会话」里看不到它的历史，派任务不受影响。

## 备选方案

- **执行器不算插件，继续静态内置**：用户无法自己接入新 CLI，每出一个新工具都要等 Alter 发版。不选。
- **把 Claude Code、Codex 也改走 ACP**：能删更多代码，但会丢失原生协议里的审批和会话细节。不选。
- **支持一次性输出模式**：覆盖面最大，但没有审批，只能靠「完全放行」运行，和权限模型冲突。不选。

## 后果

- 新 CLI 只要支持 ACP，用户几分钟就能接上，不需要 Alter 发版。
- ACP Registry 成为一个外部依赖。它只用于发现，读不到不影响运行。
- 代码适配插件拥有节点上的完整权限，审查只能靠安装前的批准和摘要。

## 如何验证

- 用声明式配置接入一个仓库未内置、支持 ACP 的 CLI（如 Gemini CLI 或 `agy acp`），不改代码，完成一次派任务、审批、续接。
- opencode、dsh 改成声明式后，现有执行器测试全部通过。
- `packages/core` 和节点协议里搜不到具体执行器的名字（内置插件清单本身除外）。
- 如果大多数目标 CLI 都不支持 ACP、②档成为主路径，就重新评估是否需要更通用的适配层。
