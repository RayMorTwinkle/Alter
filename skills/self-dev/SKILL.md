---
name: self-dev
description: 处理 Alter 自身的代码、功能和配置变更。在用户要求修改 Alter 本身时使用。
---

# 修改 Alter 自身

只由管理员主会话执行。部署会重启所有用户实例。每次部署都须由用户明确批准。

## 准备与开发

1. 使用已配对的 `Mac` 节点上的 `codex`。仓库位于 `/Users/Ray/Documents/Fork/Alter`，派单的绝对 `cwd` 必须在 `Mac` 上报的 `roots` 内。如果缺少合适的 root 或 Codex 不可用，说明具体阻塞。
2. 先在该节点读 `README.md`、`docs/architecture/overview.md`、[ADR-0002](../../docs/adr/0002-main-session-control-plane-and-leases.md)、[ADR-0026](../../docs/adr/0026-gateway-and-nodes.md)、[ADR-0030](../../docs/adr/0030-skills-and-self-dev.md) 和改动相关的 ADR。用 `gh issue create` 记录目标、范围和验收标准，拿到 issue 编号后再派开发任务。这一步可交给节点短任务，等待报告后再继续。
3. 调用 `dispatch_task`，传入 `runner: { node: "Mac", harness: "codex" }`、`cwd: "/Users/Ray/Documents/Fork/Alter"` 和 `permission: "auto"`。brief 写明 issue 编号、验收标准和禁区。明确要求 Codex 自己从最新 `origin/main` 以 `git worktree add -b <分支> ../Alter-<短名> origin/main` 创建分支和同级工作树，在新工作树开发，只跑相关测试和类型检查，提交改动但不 push。任务报告须给出工作树、分支、提交 SHA、改动和测试实测结果。节点若为同级目录请求权限，沿用正常审批流程。

## 审查、批准与部署

4. 收到任务报告后，审查工作树相对基准的完整 diff 和测试结果。需要时再用 `dispatch_task` 派给 `Mac` 一个只读审查任务，禁止改文件或发起部署。根据审查结果修复问题，再以最终提交为准。
5. 向用户说明改动、提交、已跑的测试、失败或未验证项，以及部署会重启所有用户实例。请求批准这一版的推送、开 PR、squash merge 和生产部署。用户未批准时停在这里。若提交有变化，重新审查并请求批准。
6. 得到批准后，派 `Mac` 上的 Codex 核对分支 HEAD 与获批 SHA，推送分支，用 `gh pr create` 开 PR 并关联 issue，用 `gh pr merge --squash --match-head-commit <获批SHA>` 合并。确认 PR 已合并、工作树干净后，移除该工作树及其仍存在的本地、远程分支。
7. 在生产仓库 `/Users/Ray/Documents/Fork/Alter` 用 `scripts/deploy-detached.sh` 启动部署。脚本返回只表示 launchd 已接受任务。等待 Brain 的「部署结果」系统消息，再告诉用户成功、已回滚或回滚失败，并附当前提交。始终根据实际收到的结果汇报。

所有阶段与派单都不得读取 `.env` 或操作 `data/`。部署结果由脚本和 Brain 自动处理。
