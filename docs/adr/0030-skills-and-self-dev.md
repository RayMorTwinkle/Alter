# ADR-0030 技能渐进式加载与 Alter 自我修改

- 状态：已接受
- 关联：#189、[ADR-0002](0002-main-session-control-plane-and-leases.md)、[ADR-0016](0016-self-written-plugins.md)、[ADR-0026](0026-gateway-and-nodes.md)

## 决策

Brain 启动时读取 `skills/<name>/SKILL.md`，可用 `ALTER_SKILLS_DIR` 覆盖目录。文件使用 YAML frontmatter 声明名称与适用场景。主会话指令只追加一行目录，正文由常驻的只读工具 `read_skill` 按名加载。无技能时省略目录。技能目录下的其他 `.md` 是附属文件，`read_skill({ name, file })` 按需读取，frontmatter 的 `admin_files` 列出只有管理员实例可读的文件。2026-12-08 起 `self-dev` 并入 `alter` 技能，作为它的管理员附属文件 `self-dev.md`；`alter` 本身负责解释 Alter 的运作机制和修改配置（见 [ADR-0036](0036-instance-configuration.md)）。正文和流程可以随仓库更新，重启后生效。

修改本体的流程（`skills/alter/self-dev.md`）委托管理员的 Mac 节点在独立 worktree 中开发、自审并开 PR。节点只回精简报告，主会话不读取完整 diff，用户在 PR 页面审阅后逐次批准。获批后 `scripts/ship.sh` 按获批 SHA 合并、清理并启动部署（#201）。主会话只在方案、批准和上线结果三处主动与用户沟通。第一版不设代码保护区，沿用节点配对、工作目录范围和用户审批。技能是仓库维护的操作说明，不是权限授予机制。

生产部署由 Mac 上的一次性 launchd 任务执行，可跨 Brain 和网关重启继续运行。`ship.sh` 通过 `ALTER_DEPLOY_TARGET=local|sm` 选择目标，2026-12-05 迁到 SM 后默认是 `sm`。健康检查失败时，本地恢复旧提交并重建，SM 恢复上一镜像 tag。管理员 Brain 检查启动时已有的结果，也接收健康检查完成后才写入的结果。SM 的日志路径由 `ALTER_DEPLOY_LOG` 指定。部署 ID 的通知回执与主会话唤醒在同一个 SQLite 事务提交，避免重启后重复回报。回滚目标若早于对应的回报功能，结果仍写入部署文件。见 [SM 部署手册](../../deploy/sm/README.md)。
