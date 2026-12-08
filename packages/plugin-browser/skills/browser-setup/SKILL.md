---
name: browser-setup
description: 让 Alter 能用浏览器。用户想让 Alter 上网操作网页、浏览器插件显示不可用、新电脑第一次配置浏览器，或其他技能（如 feishu-setup）需要浏览器但 browser_* 工具报错时使用。
---

# 配置浏览器

Alter 的浏览器工具（browser_open、browser_snapshot、browser_click 等）由用户电脑上的 ego lite 提供：插件调用节点上的 `ego-browser` 命令，用户在 ego lite 里登录过的网站，Alter 也能直接用。云端节点不带浏览器。

## 先确认现状

1. 调一次 `browser_guide`（只读）。能返回使用说明，就说明已经可用，直接告诉用户，不用往下做。
2. 报「没有在线的电脑提供浏览器」：用户的电脑没连上 Alter。请用户打开 Alter 桌面端并登录，节点在线后再试。
3. 报「无法连接 ego-browser」或命令不存在：按下面安装。

## 安装 ego lite（macOS）

这些步骤要在用户的电脑上执行，派任务给该电脑的节点完成，不要在云端节点上做。

1. 检查是否已安装：`ls /Applications/"ego lite.app" ~/Applications/"ego lite.app" 2>/dev/null` 和 `command -v ego-browser`（也查 `~/.local/bin/ego-browser`）。
2. 没装就先征得用户同意，再下载安装（会把 ego lite.app 装进「应用程序」并打开它）。安装来源以 ego lite 官方说明为准，不要用第三方镜像。
3. 打开后请用户在 ego lite 里完成首次引导。引导结束才会注册 `ego-browser` 命令；这一步必须由用户本人点完，不要替用户操作。
4. 用户说完成后，在该电脑上运行 `ego-browser skill | tail -1`，最后一行以 `[ego-browser:skill] end of guide` 开头即为就绪。找不到命令时先试 `export PATH="$HOME/.local/bin:$PATH"`。
5. 回到 Alter 再调一次 `browser_guide` 确认，并提醒用户：能力 → 插件 → 浏览器 的状态会在十几秒内变成正常。

## 说明给用户听的要点

- 浏览器在用户自己的电脑上运行，网页和登录状态不离开这台电脑；电脑关机或 Alter 桌面端退出时浏览器工具不可用。
- 需要用户登录的网站（如飞书开放平台），让用户自己在 ego lite 里登录，Alter 不经手密码。登录、验证码、扫码这类步骤用 `browser_handoff` 交给用户。
- 目前只支持 ego lite。用用户日常浏览器、或无头浏览器的方式还没有接入，用户问起时如实说明。

## Windows

ego lite 也有 Windows 版，流程相同；没有在 Windows 节点上验证过，遇到问题直接把报错告诉用户。
