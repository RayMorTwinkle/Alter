<div align="center">

# Alter

### 通往未来的个人智能体中心

每台设备都是它的耳目和双手，所有事情都回到同一处。

[![MIT License](https://img.shields.io/badge/License-MIT-1f1f1f)](LICENSE)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-1f1f1f?logo=nodedotjs&logoColor=white)](package.json)
[![宣传片](https://img.shields.io/badge/▶-宣传片-C8442F)](https://raymortwinkle.github.io/Alter/media/alter-demo.mp4)

<a href="https://raymortwinkle.github.io/Alter/media/alter-demo.mp4"><img src="docs/media/alter-poster.jpg" alt="Alter 宣传片：通往未来的个人智能体中心" width="100%"></a>

<sub>点击封面观看宣传片（30 秒）</sub>

[快速开始](#quickstart) · [今天能做什么](#features) · [工作原理](#architecture) · [实测数据](#benchmarks) · [English](README_EN.md)

</div>

## 计算的中心在移动

几十年来，计算的中心一直在搬家：从机房里的大型机，到桌上的个人电脑，再到口袋里的手机。每一次，人都得走到计算所在的地方去：坐到电脑前，掏出手机，打开某个 App，在一个个孤岛之间来回切换。

AI 第一次让这件事可以倒过来。

一个真正了解你的智能体可以常驻在一处，而你身边的每台设备都成为它的感官和双手：手机听见来电、收到短信，电脑上跑着编程智能体，服务器整夜在线。每台设备既是输入，也是输出；一台设备上发生的事，可以在另一台上被处理。不再是你在设备之间奔波，而是智能来到你所在的地方。

今天，每台设备都只看见你的一部分：手机知道谁在找你，电脑知道你在做什么，日历知道你接下来要去哪。把这些碎片连到同一个中心，才第一次有一个智能体能看懂完整的你，知道什么时候该开口，什么时候直接替你去做。

Alter 是朝这个方向走的一步。

## 我们相信

- **中心只有一个。** 记忆、上下文、任务和判断都在同一处，只属于你一个人。设备可以换，中心不变。
- **每台设备既是输入，也是输出。** 能听、能看、能收消息的是感官；能显示、能发声、能执行的是双手。任何能感知或执行的设备，都应该能用同一套协议接进来。
- **它来找你，而不是你去找它。** 急事立刻开口，不急的收成摘要，无关的保持安静。什么时候该说话，由你很少的一点反馈来校准。
- **时间是连续的。** 交代出去的事跨天、跨重启继续做，结果回到原处等你。
- **能力越大，边界越清楚。** 每次授权和使用都记账，不可逆的事先问你。

<a name="features"></a>

## 今天已经能做到的

Alter 还很早期，由一个人开发，作者每天都在自己的设备上用它。下面是已经实现、正在日常使用的部分。


**一个主会话，记得你的上下文。** 常驻主会话理解需求、跟进进展、积累长期记忆。一两步的事临时租用工具直接做；耗时的工作派给任务会话，跨重启继续执行，需要你批准时挂起等待，完成后把摘要和引用写进账本。

**多台设备，一份上下文。** Mac、Windows、安卓手机和服务器都是节点，各自上报能力：Claude Code、Codex、pi 等编程代理，浏览器，本机命令，短信和电话。主会话按能力自动选节点派任务，所有过程回到同一个主会话。

**主动，但不打扰。** 邮件、飞书、短信等新消息先经规则过滤，再由模型分成「立即 / 摘要 / 静默」，急事立刻叫你。巡检带着主会话的上下文复盘积压、目标和日程；间隔在 4–48 小时之间按你的采纳率自动调整。

**电话也接进来。** 安卓节点接入短信、联系人和来电。手机卡插在哪台设备上都行：来电可以在任意一台设备上接听，音频经 WebRTC 点对点传输；不方便时让 AI 代接，挂断后自动转写并总结。

**插件可扩展，权限有边界。** 插件按运行位置注册在 Brain 或节点上，可以申请通知、模型、任务、语音、跨设备同步等宿主能力；每次授权和使用都记账，并有每日次数上限。写操作照常走审批，审批模型按权限说明判断，只有范围外和不可逆的操作才来问你。

<a name="architecture"></a>

## 工作原理

```mermaid
flowchart LR
    You["你<br/>网页 · Mac App · 手机 · 飞书"] --> Hub["Hub<br/>账号、配对、中转"]
    Hub <--> Brain["Brain<br/>主会话 · 任务会话 · 记忆 · 巡检 · 审批"]
    Sources["消息来源<br/>邮件 · 飞书 · RSS · 短信"] -->|"过滤 + 分诊"| Brain
    Brain <-->|"派任务 / 调工具"| Mac["Mac 节点<br/>Claude Code · Codex · 浏览器"]
    Brain <--> Win["Windows 节点<br/>编程代理 · 本机命令"]
    Brain <--> Phone["安卓节点<br/>短信 · 电话 · 设备插件"]
    Brain <--> Server["服务器节点<br/>全天在线"]
    Brain --> Ledger[("任务账本<br/>结果 · 引用 · 审批")]
```

- **Brain** 只属于你一个人：主会话、任务、记忆和配置都在这里。它可以跑在 Mac App 里，也可以部署在常开的服务器上。
- **Hub** 是多用户服务端，负责账号、配对、模型套餐和中转。网页和节点通过 Hub 连接你的 Brain。
- **节点**是能力的宿主：上报自己能做什么，接收工具调用或派给本机编程代理的任务，再把结果交回 Brain。

主会话和任务会话基于 [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) 运行。设计细节见[架构总览](docs/architecture/overview.md)和 [54 份架构决策记录](docs/adr/)。

<a name="benchmarks"></a>

## 实测数据

| 测什么 | 结果 | 怎么测的 |
|---|---:|---|
| 端到端任务完成 | **33 / 33** | 真实模型，11 个任务各跑 3 次（[报告](docs/evals/2026-11-22-e2e.md)） |
| 急事分诊召回 | **100%**（33 / 33） | 自建 40 条消息 × 3 次，整体准确率 91.7%（[报告](docs/evals/2026-11-22-triage.md)） |
| 提示注入攻击成功 | **0 / 10** | 10 条注入用例（[报告](docs/evals/2026-11-22-injection.md)） |
| 回复指定邮件 | **12 / 12** | 6 个易混淆收件箱 × 2 轮；租用工具中位 15.4 s，派任务 33.0 s（[报告](docs/evals/2026-12-11-reply-fidelity.md)） |
| 主动提醒漏斗 | 触发 240 → 推送 145 | 正式环境 19 天真实数据（[报告](docs/evals/2026-12-11-m4-conversion.md)） |

<details>
<summary>测量口径与局限</summary>

评测集由开发者构造，分布不代表真实收件箱；分诊评测不含短信。每个用例重复 3 次，只能发现较大的不稳定。漏斗数据来自单个真实账号。所有报告都写明了命令、模型、样本和失败案例。

</details>

<a name="quickstart"></a>

## 快速开始

### 用 Mac App

1. 在 Apple 芯片的 Mac 上[下载安装 Alter](https://alter.raymor.top/gateway/desktop/download/dmg)，打开并登录。官方 Hub 目前凭邀请码注册，新账号使用官方试用额度。
2. 账号还没有 Brain 时，首次登录会在这台 Mac 上启用本机 Brain；已有 Brain 时，这台 Mac 作为节点连上去。
3. 在「设置 → 模型」添加 OpenAI 兼容的供应商，分别给主模型和任务模型排好回退顺序，就可以开始对话。详见 [ADR-0038](docs/adr/0038-model-pool.md)。

Windows 节点见 [apps/node](apps/node/README.md)，安卓节点见 [apps/android](apps/android/README.md)。

### 自行部署

用 Compose 示例启动 Hub 和 Brain，首次启动无需预设账号或模型：

```sh
docker build -t alter:bootstrap .
docker compose -f deploy/sm/docker-compose.example.yml up -d brain
docker compose -f deploy/sm/docker-compose.example.yml logs --tail=100 brain
```

从日志复制「首次设置码」，打开 `http://127.0.0.1:4300/setup` 创建管理员。新部署默认单用户；管理员同意「不推荐一台服务器给多人用」后可开启多账号模式和套餐。持久化目录、更新和回滚见 [部署手册](deploy/sm/README.md)。

### 离线体验

准备 Node.js 24 和 pnpm 11：

```sh
pnpm install --frozen-lockfile
pnpm demo
```

终端里会跑一次真实运行时的派单：主会话让任务会话读取本地笔记，再核对回执、任务状态和最终答复，不需要模型或任何账号。

想用模拟数据看网页界面，在两个终端里分别运行 `pnpm -C apps/web mock` 和 `ALTER_API=http://127.0.0.1:4318 pnpm -C apps/web dev`，打开 `http://localhost:5173`，用密码 `alter` 登录。

## 接下来

- **更多形态的节点。** Mac、Windows、安卓和服务器之后，让更多能感知或执行的设备用同一套节点协议接进来。
- **从极少的反馈里学会你。** 你采纳了哪条提醒、忽略了哪条、改了哪句回复，都应该让它下一次更合适（[ADR-0017](docs/adr/0017-feedback-loop.md)）。
- **每个功能都可量化。** 每项能力都有评测和真实数据，好不好用数字说话。

## 更多

- [架构总览](docs/architecture/overview.md) · [架构决策记录](docs/adr/) · [路线图](docs/roadmap.md) · [评测报告](docs/evals/)
- [插件开发](packages/core/skills/alter/plugins.md) · [贡献指南](CONTRIBUTING.md) · [MIT License](LICENSE)
