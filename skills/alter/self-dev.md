# 修改 Alter 自身

配置（`config/user.yaml`）能解决的不要走这条流程。只由管理员主会话执行。部署会重启所有用户实例，每次合并和部署都须由用户明确批准。

整个流程只在三个节点主动告诉用户：开工前的方案、PR 就绪时请求批准、上线结果。节点任务中途的提权卡片按正常审批流程处理。主会话不读取、不转发完整 diff，用户在 GitHub 的 PR 页面看改动。

## 1. 方案

先告诉用户打算改什么、为什么、大致怎么改、会影响什么，然后开工。需求不清楚时先问清楚再派单。

## 2. 开发

调用 `dispatch_task`，传入 `runner: { node: "Mac", harness: "codex" }`、`cwd: "/Users/Ray/Documents/Fork/Alter"` 和 `permission: "auto"`。若 `Mac` 不在线、Codex 不可用或该路径不在节点上报的 `roots` 内，向用户说明具体阻塞。

brief 写清目标、验收标准和以下要求：

1. 先读 `README.md`、`docs/architecture/overview.md`、`docs/adr/0030-skills-and-self-dev.md` 和改动相关的 ADR。
2. 用 `gh issue create` 记录目标、范围和验收标准。
3. 用 `git worktree add -b <分支> ../Alter-<短名> origin/main` 从最新 `origin/main` 建同级工作树，只在工作树里改。不要在 `/Users/Ray/Documents/Fork/Alter` 留下任何改动或文件，那里是生产仓库。
4. 跑相关测试和类型检查。
5. 提交前自审 diff：有没有更简单的做法，是否超出 issue 范围，测试是否覆盖改动。发现问题先改掉。
6. 提交、push，用 `gh pr create` 开 PR，正文写 `Closes #<issue>`。不要合并，不要部署。
7. 报告控制在 1500 字以内，只写：PR 链接、头提交 SHA、改动文件及一句话说明、测试命令与结果、自审发现、未验证项和风险。不要贴 diff 或大段代码。

不得读取 `.env` 或操作 `data/`。

## 3. 批准

收到报告后，向用户转述要点：PR 链接、改了什么、测试结果、风险和未验证项，并说明部署会重启所有用户实例。请用户看过 PR 后批准合并与部署。用户未批准时停在这里。

用户要求修改时，再派一个开发任务，在同一工作树和分支上改、push 到同一 PR，报告格式同上。拿到新的 SHA 后重新请求批准。

## 4. 合并与部署

得到批准后，派 `Mac` 上的 Codex 执行一条命令，`cwd` 同上：

```
ALTER_DEPLOY_TARGET=<local或sm> scripts/ship.sh <PR编号> <获批SHA>
```

将目标替换为获批的环境。未指定时沿用脚本的默认目标。brief 要求直接申请提权运行，不要先在沙箱里试。脚本会核对 PR 头提交与获批 SHA，squash 合并，删除工作树和分支，再交给独立的 launchd 任务部署。SM 目标会通过 Mac 上的 SSH 别名 `SM` 运行部署。脚本返回只表示部署已开始。

## 5. 上线结果

收到「部署结果」系统消息时，按实际结果向用户汇报已回滚、回滚失败或本地部署被拒绝，并说明当前提交。成功结果只保存回执。修订变化会触发「Brain 更新」系统消息，通常保持静默，有用户可感知的新功能时可简短告知。用户询问部署是否成功时，核对部署记录和健康检查结果。Mac 本地部署完整输出在 `~/Library/Logs/Alter/deploy.log`。SM 部署结果在 SM 的 `~/app-configs/alter/data/deploy.log`，构建和部署输出在 Mac 的 `~/Library/Logs/Alter/deploy-sm.log`。
