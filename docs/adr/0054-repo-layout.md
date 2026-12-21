# ADR-0054 仓库目录按应用、基础库、插件分层

- 状态：已接受
- 日期：2026-12-20

## 背景

README 改为「通往未来的个人智能体中心」后，外部读者第一眼看的是仓库目录。现状有三个问题：

1. 18 个包平铺在 `packages/` 下：能运行的应用、基础库和 6 个插件混在一起，看不出主次。
2. 包名和架构概念对不上。文档里讲 Hub 和 Brain，代码里是 `packages/gateway` 和 `packages/server`。
3. Hub 反向依赖 Brain。`gateway` 从 `@alter/server` 引用 `http`、`static`、`gateway-trust`。多用户的服务端本体依赖单用户的 Brain 包，和 AGENTS.md 里的部署形态相反。

## 决策

目录按「能运行的应用 / 基础库 / 插件」分三层：

```
apps/      hub · brain · web · desktop · android · node
packages/  core · node-protocol · adapters · task-workspace · plugin-sdk · plugin-runtime
plugins/   browser · calendar · feishu · mail · phone · sources
evals/
```

- `packages/gateway` 改为 `apps/hub`，包名 `@alter/hub`；`packages/server` 改为 `apps/brain`，包名 `@alter/brain`。
- 插件目录去掉 `plugin-` 前缀（`plugins/mail`），npm 包名保持 `@alter/plugin-mail` 不变，代码里的导入不用改。
- Hub 和 Brain 共用的 HTTP 工具、静态文件服务和 Hub↔Brain 信任校验移到基础库，Hub 不再依赖 `@alter/brain`。
- 只有最新版：不保留旧路径、旧包名或软链接。
- 技能跟着拥有它的代码放：插件自带的技能在 `plugins/<id>/skills/`，内置的 `alter` 技能属于 `@alter/core`（锁定与读取都在 core），放在 `packages/core/skills/alter`。仓库根目录不再有 `skills/`（2026-12-21 补充）。用户自建的技能和外部安装的插件只在实例数据目录里（`<数据目录>/skills/`、`<数据目录>/plugins/`），不进仓库。

## 备选方案

- **只改包名，不分层。** 改动小，但目录仍然平铺，外人还是看不出哪些是应用。
- **顺带把 `packages/core` 拆成多个包。** core 约 1.5 万行，基本是 Brain 的领域逻辑，确实该拆，但拆分边界需要单独设计。本次不做，留给后续 ADR。

## 后果

- 好处：目录直接对应架构图，Hub 与 Brain 的依赖方向和部署形态一致。
- 代价：一次性改动所有路径，Dockerfile、部署脚本、桌面打包、安卓构建和文档里的链接都要跟着改；进行中的分支需要变基。
- 历史 ADR 和评测报告里的旧路径不改，它们记录的是当时的状态。

## 如何验证

- `pnpm install`、`pnpm typecheck` 退出码为 0，核心测试通过。
- `@alter/hub` 的依赖和源码中不再出现 `@alter/brain`。
- Docker 镜像构建成功，部署到 SM 后 Hub 和 Brain 健康检查通过；Mac App 本地打包成功并能连上 Brain。
