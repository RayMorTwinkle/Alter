# 在 SM 部署 Alter

## 镜像和服务

仓库根目录的 Dockerfile 用 Node 24 slim 构建同一个 `alter:<提交短 SHA>` 镜像。镜像包含 Web 产物、可下载的节点单文件、Brain 和网关的 TS 入口、pi、Git、Python 3 和 curl。

| 服务 | 进程 | SM 挂载目录 | 端口 |
| --- | --- | --- | --- |
| `brain` | 监督脚本启动网关和管理员 Brain。普通用户实例仍由网关按需启动 | `./data:/data`，账号库和网关密钥在 `/data/gateway` | 容器 4300 为网关，映射到宿主回环。管理员 Brain 在容器内监听回环 4317 |
| `cloud-node` | `node /app/packages/node/src/cli.ts run`，执行环境包含 pi 和 shell | `./node:/node` 保存配置和任务状态，`./work:/work` 是唯一授权的任务根目录，`./data/node-skills:/skills:ro` 提供生效技能 | 无宿主端口，通过 Compose 网络主动连接网关 |

`docker-compose.example.yml` 是 ServerX `alter/docker-compose.yml` 的参考。部署脚本使用 `~/app-configs/alter/docker-compose.yml`、服务名 `brain`、上述数据绑定路径和容器内端口。SM 上由 nginx 转发至网关的宿主回环端口，需转发 WebSocket upgrade 并保留 SSE。端口和域名由 ServerX 登记。

两个服务用镜像内的 `node` 用户（UID/GID 1000）运行。SM 要让该用户可写三个绑定目录，并让 SSH 部署用户可写 `./data/deploy.log`。每个账号的云端节点应有单独的容器和两份独立目录。云端节点可联网，只向网关提交自己的节点令牌来使用模型代理。

Brain 启动后创建 `./data/node-skills`，同一实例的云端节点通过 `ALTER_NODE_SKILLS_DIR=/skills` 供 pi 只读加载。已有云端节点的部署请先让 Brain 创建该目录，再启用新挂载。普通账号的节点应挂载对应实例的导出目录，Mac 节点保持默认配置。

## 环境变量

生产凭据由 ServerX 的私有配置注入，镜像和 git 均不包含凭据文件。

| 用途 | 变量名 |
| --- | --- |
| 可选旧模型配置 | `ALTER_LLM_BASE_URL`、`ALTER_LLM_API_KEY`、`ALTER_MAIN_MODEL`、`ALTER_TASK_MODEL`。已有部署可继续使用；新部署在网页模型池配置 |
| 账号 | `ALTER_WEB_PASSWORD`、`ALTER_ADMIN_USERNAME`（可选的环境变量初始化方式）、`ALTER_DEFAULT_TOKEN_QUOTA` |
| 官方身份 | `ALTER_OFFICIAL_HUB=1` 标记官方 hub，自行部署默认关闭 |
| 可选飞书配置 | `ALTER_FEISHU_APP_ID`、`ALTER_FEISHU_APP_SECRET`、`ALTER_FEISHU_REDIRECT_URI`、`ALTER_FEISHU_DOMAIN` |
| Compose 部署 | `ALTER_TAG`（部署脚本传入）、`ALTER_SM_PORT`、`COMPOSE_PROFILES`（配对后启用 `cloud`） |
| 镜像中的运行配置 | `ALTER_RUNTIME`、`ALTER_AUTH`、`ALTER_ROLE`、`ALTER_BROWSER`、`ALTER_DATA_DIR`、`ALTER_GATEWAY_DATA`、`ALTER_DEPLOY_LOG`、`ALTER_GATEWAY_HOST`、`ALTER_WEB_HOST` |
| 容器内回环网关目标 | `ALTER_ADMIN_INSTANCE` |
| 云端节点配置 | `ALTER_NODE_HOME`、`ALTER_NODE_CLOUD`、`ALTER_NODE_SERVER`、`ALTER_NODE_TOKEN`、`ALTER_NODE_SKILLS_DIR` |

网关与 Brain 使用镜像中的容器默认配置。启用云端节点时，示例通过 Compose 内部服务名连接网关。使用公网网关地址时配置 HTTPS。其他可选应用变量见[网关说明](../../docs/architecture/gateway.md)和 [Web API 契约](../../docs/architecture/web-api.md#运行)。

## 首次部署和配对

1. 在 SM 的项目目录放置 Compose 和生产配置，准备上述三个绑定目录。Mac 必须能以批处理模式使用 `ssh SM`。迁移已有实例时，先执行下文的数据迁移。新安装可直接继续。
2. 暂不启用 `cloud` profile。在 Mac 上运行 `scripts/deploy-sm.sh [提交SHA]`。脚本会在 SM 检出并构建镜像，启动 Brain，检查网关和 Brain。
3. 新安装时运行 `docker compose logs --tail=100 brain`，在网页 `/setup` 输入当前「首次设置码」创建管理员。网关每次重启都会更新未使用的设置码。创建成功后可直接进入 Brain，在「设置 → 模型」添加供应商并配置主模型、任务模型。已有账号直接登录。
4. 如果要启用云端节点，在 SM 的项目目录运行下列命令创建管理员的配对。指定用户时追加 `--user <用户ID>`，用户 ID 可在网关管理页的 API `GET /gateway/admin/users` 中查看。命令只输出新 token，重复执行会创建另一条配对记录。

   ```sh
   docker compose exec -T brain node scripts/create-cloud-node.mjs
   ```

5. 在 ServerX 的私有 `.env` 中设置 `ALTER_NODE_TOKEN`，启用 `COMPOSE_PROFILES=cloud`，再运行同一条部署命令（使用相同的提交）。节点首次启动会把网关地址和 token 保存到 `/node/config.json`，默认名为「云端节点」。之后启动沿用已有配置。轮换令牌时，先从网页吊销旧节点，停云端节点，备份旧卷并移走旧配置，再用新 token 启动。
6. 网页「我的电脑」能看到节点在线，pi 可用，根目录为 `/work`。在 Mac 离线时用 `runner: {}` 派一条无需本机文件的任务，核对「落到云端节点（你的电脑都不在线）」回执。Mac 重新上线后，再核对编码任务和浏览器都可回到 Mac。

## 更新和回滚

从 Mac 执行 `scripts/deploy-sm.sh` 更新至 `origin/main`，也可传已推送的提交 SHA。脚本用 `~/alter-src` 构建镜像，更新 Compose，并在 Brain 容器内检查 `127.0.0.1:4300/healthz` 与 `127.0.0.1:4317/healthz`，共尝试 15 轮。失败会恢复部署前的镜像并重新检查。保留当前与回滚镜像，再按创建时间补足最近三份。

脚本用 `ALTER_COMMIT` 将目标提交写入镜像，并在旧镜像提交可查时记录该区间最近 20 条提交标题。容器内管理员 Brain 和普通用户 Brain 均可读取镜像构建修订。随镜像发布的本地 Brain 运行包也携带构建标识和可用的提交标题。每个 Brain 独立在自己的 `main.sqlite` 记住上次修订。首次启动和同修订重启保持安静；修订变化时，由主会话判断是否告知用户。仅当上次修订与摘要起点匹配时才附带标题，跳版或回滚时仍可据实报告两个修订号。

在 self-dev 中，经用户批准后由 Mac 节点运行 `scripts/ship.sh <PR编号> <获批SHA>`。合并后交给独立的 launchd 部署任务。`ALTER_DEPLOY_TARGET` 默认是 `sm`，设为 `local` 时走本地部署。Mac 上运行 self-dev 的生产 checkout 须已包含新版部署脚本。

部署结果写入 SM 的 `~/app-configs/alter/data/deploy.log`，管理员 Brain 从 `ALTER_DEPLOY_LOG` 指定的容器内路径读取。成功结果只保存回执，同修订部署成功时没有更新消息。已回滚或回滚失败时，Brain 立即唤醒主会话并要求汇报。检查第一个部署的回滚状态时，`none` 表示此前还没有镜像。失败时，手工运行的构建和 Compose 输出在 Mac 终端，self-dev 触发的输出在 `~/Library/Logs/Alter/deploy-sm.log`。

手动回滚可在 SM 项目目录执行下列命令，先把日志中的旧 tag 赋给 shell 变量 `old_tag`。镜像回滚使用同一份持久化数据。

```sh
ALTER_TAG="$old_tag" docker compose up -d
docker compose exec -T brain curl -qfsS http://127.0.0.1:4300/healthz
docker compose exec -T brain curl -qfsS http://127.0.0.1:4317/healthz
```

## 迁移 Mac 数据

1. 备份现有数据，确认 SM 项目已纳管且目标 Brain 停止。保持 Mac 网关的公网入口，等迁移验证通过后再切流量。若已用空库试跑过 SM，停服务后先将其数据目录备份到别处，再准备空目标目录。
2. 在 Mac 先运行 `scripts/migrate-to-sm.sh --dry-run` 预览。实际运行 `scripts/migrate-to-sm.sh` 时会用 launchctl 停止 Brain 和网关，保留本机节点。脚本用 SQLite `.backup` 生成主库、记忆库、网关账号库等快照，再 rsync 到 SM 的数据目录。Mac 需要能容纳一份临时中转副本。脚本跳过环境文件和 SQLite 临时文件。
3. 私下通过 ServerX 配置迁移原先由环境变量提供的凭据。网关密钥文件和账号库随数据一起迁移。若外部插件引用了 Mac 上的绝对路径，或 Brain 保存了 Mac 工作区目录，在 SM 启动后检查并更新这些配置。新建容器的默认工作区在 `/data/AlterWorkspace`，数据目录之外的旧工作区需单独迁移。
4. 启动 SM Brain，确认账号、记忆、对话和飞书配置可用，再走上面的云端节点配对步骤。切换 nginx 上游到新网关，验证公网 HTTPS、SSE 和节点 WebSocket。公网域名沿用时，已有的 Mac 节点可使用迁移后的配对记录重连；原先直连本机 Brain（`http://127.0.0.1:4317`）的节点要把节点配置里的 `server` 改成公网地址再重启节点。域名变化时更新节点地址及飞书回调。
5. 若迁移中断，Mac 源数据仍在原位置。处理失败原因后可重试，或先 `launchctl enable` 再重新加载 Mac 上的 Brain 与网关服务（迁移脚本会禁用它们，防止登录后自启和 SM 抢飞书机器人），再使用原公网入口。

### WebRTC 中继

仅在 Hub 服务（示例 Compose 的 `brain` 服务）配置 Cloudflare Realtime TURN 的 `ALTER_TURN_KEY_ID` 和 `ALTER_TURN_API_TOKEN`。两项齐全时，Hub 为登录用户和已配对节点签发有效期 24 小时的 ICE 凭据，缓存 12 小时，每账号每分钟最多请求 10 次。缺少任一项时只提供公共 STUN，无法直连的网络可能通话失败。不要把这两个变量传给独立 Brain 或节点。
