# ADR-0030 技能渐进式加载与 Alter 自我修改

- 状态：已接受
- 日期：2026-12-03
- 关联：#189、[ADR-0002](0002-main-session-control-plane-and-leases.md)、[ADR-0016](0016-self-written-plugins.md)、[ADR-0026](0026-gateway-and-nodes.md)

## 决策

Brain 从 `packages/core/skills/<name>/SKILL.md` 读取内置技能（2026-12-21 前在仓库根目录 `skills/`，见 ADR-0054），可用 `ALTER_SKILLS_DIR` 指定内置目录。文件使用 YAML frontmatter 声明名称与适用场景。主会话指令只追加一行目录，正文由常驻的只读工具 `read_skill` 按名加载。无技能时省略目录。`read_skill({ name, file })` 按需读取技能内的 Markdown 附件，frontmatter 的 `admin_files` 列出只有管理员实例可读的附件相对路径。2026-12-08 起 `self-dev` 并入 `alter` 技能，作为它的管理员附属文件 `self-dev.md`。`alter` 负责解释 Alter 的运作机制和修改配置。见 [ADR-0036](0036-instance-configuration.md)。

修改本体的流程（`packages/core/skills/alter/self-dev.md`）委托管理员的 Mac 节点在独立 worktree 中开发、自审并开 PR。节点只回精简报告，主会话不读取完整 diff，用户在 PR 页面审阅后逐次批准。获批后 `scripts/ship.sh` 按获批 SHA 合并、清理并启动部署（#201）。主会话只在方案、批准和上线结果三处主动与用户沟通。第一版不设代码保护区，沿用节点配对、工作目录范围和用户审批。技能是仓库维护的操作说明，不是权限授予机制。

生产部署由 Mac 上的一次性 launchd 任务执行，可跨 Brain 和网关重启继续运行。`ship.sh` 通过 `ALTER_DEPLOY_TARGET=local|sm` 选择目标，2026-12-05 迁到 SM 后默认是 `sm`。健康检查失败时，本地恢复旧提交并重建，SM 恢复上一镜像 tag。管理员 Brain 检查启动时已有的结果，也接收健康检查完成后才写入的结果。SM 的日志路径由 `ALTER_DEPLOY_LOG` 指定。见 [SM 部署手册](../../deploy/sm/README.md)。

成功结果只在 SQLite 中保存部署 ID 回执。仅在运行修订变化时触发 [Brain 更新唤醒](0012-main-wakeups-watch-and-notify.md#修订brain-更新唤醒)，由主会话判断是否告知用户。已回滚、回滚失败和本地部署被拒绝的结果继续通过「部署结果」立即唤醒主会话并要求汇报，回执与唤醒在同一事务提交，避免重启后重复回报。回滚目标若早于回报功能，结果仍写入部署文件。

## 我的技能

实例的 `skills/<name>/SKILL.md` 和同目录下的附件、脚本属于用户。内置目录随部署更新。用户技能会覆盖同名内置技能，删除覆盖即恢复内置。内置 `alter` 始终启用，实例目录中的同名技能会被忽略，管理接口拒绝创建、复制、编辑或停用它。配置 `config/user.yaml` 的 `skills.disabled` 保存停用名单。主会话每次渲染目录时刷新文件，`read_skill` 只提供启用且有效的技能。格式无效的目录仍可在管理接口查看，错误显示在 `error` 中。无效的用户覆盖会占用该名称，修复或删除后可重新使用。

内置插件可在 `NativePluginDescription.skills` 声明包内各个 `skills/<name>` 目录的绝对路径，例如用 `fileURLToPath(new URL("../skills/browser-setup", import.meta.url))` 从插件源码定位。目录采用相同的 `SKILL.md` 格式，也可附带文件。插件启用时加载技能，即使连接尚未配置。插件技能只读，可复制到用户目录后编辑。用户技能优先于随部署提供的技能。内置目录优先于插件目录，插件之间按插件 ID 排序取第一个同名技能。`alter` 保留给内置目录。包发布时将 `skills` 纳入 `package.json` 的 `files`，Brain runtime 封包也收录各工作区包的 `skills/` 及仓库内置目录。

写入前保留原目录副本，成功修改后将其存入 `skills/.history/<name>/<ISO 时间>-<by>/`。历史只保留最近 20 份，作者为 `user` 或 `alter`。首次建立目录时没有旧版本。管理实例的 `brain_bash` 在命令执行前暂存技能，结束后用文件名、mtime、大小及其他文件状态比较变化，只保存变更技能的旧版本。结果含 `changedSkills` 与按名称索引的 `skillErrors`。相对实例目录的已识别纯读命令直接执行。单条技能 heredoc、`mkdir -p`、`rm`、`rm -r` 走审批模型。写入 `config/user.yaml` 按 [ADR-0036](0036-instance-configuration.md) 逐次提交 diff 由用户批准。技能历史和 `alter` 路径不开放写入，通用命令仍走已有用户审批流程。

Brain 启动、发现文件变更或通过接口管理技能时，将启用且有效的技能与附件复制到实例的 `node-skills/`。通用实例会省略 `admin_files`。导出以整份目录生成，通过同目录下的 `current` 链接原子切换，挂载根目录保持稳定。同位置的云端节点只读挂载这个目录，pi 启动时显式加载当前导出。Mac 节点默认没有此挂载。技能管理接口见 [Web API](../architecture/web-api.md#技能)。

## 变更说明（2026-12-21）

实例目录的 `skills/` 现在是技能运行时目录，内置与插件技能在启动或插件启停时复制到这里，并由 `skills/.readonly.json` 记录来源与只读状态。用户技能与只读技能使用全局唯一名称，写入任何只读技能都会拒绝并提示复制为新名称。旧版本中发现用户技能与只读技能同名时，启动迁移为 `<name>-mine`（必要时追加序号）并记录日志。插件停用会移除仍由清单管理的插件副本，用户技能历史继续只记录可写技能。任务会话仍使用 `node-skills/current` 的只读导出，主会话技能目录提示保持不变。技能 API 返回 `source: builtin | plugin | mine` 与 `readonly`，删除 `overrides` 字段。

## 修订（2026-12-21）

生产发布统一部署到 SM，移除本机部署和目标切换。Mac 仍通过一次性 launchd 任务发起 SSH 部署，见[脚本说明](../../scripts/README.md)。
