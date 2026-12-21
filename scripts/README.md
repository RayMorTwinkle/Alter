# 运行与发布

使用 Node.js 24 和 pnpm 11，在仓库根目录执行。生产目标为 SM，发布前取得用户对 PR、提交 SHA 和部署的明确批准。

| 脚本与常用命令 | 用途 | 前置条件 |
| --- | --- | --- |
| `scripts/ship.sh <PR编号> <获批SHA>` | 核对提交、合并、清理分支与工作树，再提交部署任务 | Mac 上干净的 main、gh 已登录、有合并权限、工作树无待保存改动 |
| `scripts/deploy-sm.sh [引用]` | 通过 SSH 在 SM 构建部署，默认 origin/main | SSH 别名 SM 支持非交互登录，远端已按 [SM 手册](../deploy/sm/README.md) 配置 |
| `scripts/deploy-detached.sh` | 交给独立 launchd 任务部署 SM，输出见 ~/Library/Logs/Alter/deploy-sm.log | macOS 图形登录会话及上述 SSH 条件，提交任务成功不代表部署成功 |
| `scripts/dev-desktop.sh up` / `status` / `down` | 启停或检查本地桌面开发环境 | Mac、已安装工作区依赖 |
| `node scripts/build-brain-runtime.mjs [--web-dist apps/web/dist]` | 打包 Brain 运行时 | 工作区依赖和已构建的 Web 资源，输出目录可写 |
| `node scripts/container-start.mjs` | 启动并监管容器子进程 | 在已配置挂载和环境变量的 Alter 镜像内执行 |
| `node scripts/create-cloud-node.mjs [--user 用户ID]` | 请求 Hub 创建云节点 | 在网关已初始化的 Brain 容器内执行 |

## 升级前检查

发布脚本仅面向 SM。清除旧自动化中的 `ALTER_DEPLOY_TARGET=local` 调用，确认只有获授权的发布机可使用 GitHub 合并权限和 SM 的 SSH 凭据。

- 停止旧进程并备份。每个邮箱的 mail-sends 中待归档的 accepted 回执必须已有 mimeHash。先用旧版完成缺少哈希的归档，勿重新发信。确认每个账户的 alter.mail-sent-checks 已完成旧版索引回填（migrated 为 true 或无旧记录），覆盖 sending、accepted 和近七天的 filed 回执。
- 按 `data/feishu-identity` 中的身份值核对 SHA-256(domain + "/" + appId) 的小写十六进制结果。将根目录的 feishu.json 和 feishu-user.json 移至对应的 `data/feishu-<身份值>/`，保留私有权限。目标已有文件时先核对归属，勿覆盖或混用不同应用的配对和授权。验证后移除标记文件。
- 核对 `calendar.sqlite`。日历按显式列名读写，旧 `external` 列若为 NOT NULL 且无默认值，须在升级前处理。已有默认值的列不影响写入。
- 核对 `sources.ids` 与各 `sources.instance.<id>` 对应，轮询状态包含 `invalid` 计数和 `paused` 标志。修复损坏记录后重启，勿在日志中输出含凭据的配置。
- 节点需升级到上报 `browser` 状态的版本。
