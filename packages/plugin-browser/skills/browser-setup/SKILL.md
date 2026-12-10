---
name: browser-setup
description: 让 Alter 能用浏览器。用户想让 Alter 上网操作网页、浏览器插件显示不可用、新电脑第一次配置浏览器、想换用另一个浏览器，或其他技能（如 feishu-setup）需要浏览器但 browser_* 工具报错时使用。
---

# 配置浏览器

浏览器跑在用户自己的电脑（节点）上，每台电脑单独配置，云端节点不提供浏览器。Alter 提供三种方式。

- **首选：用户现有的受支持 Chromium 浏览器（Playwright）**。通过 Playwright MCP 连接用户正在用的浏览器，直接沿用登录状态、标签页和已装的扩展。需要用户在浏览器里装一次「Playwright Extension」扩展。
- **独立配置（Playwright）**。用同一份清单里的已安装浏览器打开新窗口。用户在该窗口登录后，登录状态会保留在此节点的独立配置中。
- **备选：ego lite**。适合电脑上没有受支持的浏览器，或用户想用 ego lite 时。

Playwright 和 ego lite 提供各自的工具。切换后用 `enable_tool` 刷新工具清单。

## 1. 先看现状

调用 `browser_setup({"node": "<电脑名或 ID>", "action": "detect"})`（只读）。用户只有一台在线电脑时直接用它；有多台时先问用哪台。电脑离线就请用户打开 Alter 桌面端并登录，在线后再来。

看结果里的：当前 `backend`、`browsers`（已安装、`supported: true` 的才能用）、`recommended`、`egoAvailable` 和 `checks`。`backend` 为 `off` 表示这台电脑还没启用浏览器，照常从第 2 步开始。如果当前后端的检查项全部通过，且用户只是想确认能不能用，告诉用户已经可以用，不必往下做；用户明确想换一种方式（例如从 ego lite 换到自己的浏览器）或想重新设置时，照常往下走，不要因为当前方式可用就停下。

## 2. 让用户指认浏览器

把检测到的、受支持的浏览器和下面的方式列给用户，请用户选择方式和对应的浏览器。检测到受支持的浏览器时优先推荐沿用登录的方式。

- 「用你的浏览器、沿用登录（要装一个扩展）」走第 3 步。
- 「用你的浏览器、新开一个独立配置（不装扩展，需要的网站在 Alter 打开的窗口里登录一次）」走第 4 步。
- 用户选择 ego lite 或没有检测到受支持的浏览器时，走第 5 步。
- 不要替用户决定，也不要在用户没同意前切换后端。

## 3. 用现有浏览器（Playwright）

1. 调用 `browser_setup({"node": "...", "action": "use_existing", "browser": "msedge"})`，将 `msedge` 换成用户选择的浏览器 ID。Playwright 没装时会自动先装到这台电脑上（几十 MB，告诉用户要等一会儿）。
2. 调用 `browser_setup({"node": "...", "action": "open_extension"})`，在当前选定的浏览器里打开商店页。把返回的 `message` 转告用户，请用户点击添加扩展。也可提供 `browser` 指定检测到的浏览器，或让用户手动打开 `extensionUrl`。
3. 用户说装好后，用 `brain_bash` 运行 `browser snapshot --node '电脑名'` 试连。第一次连接时扩展会弹窗让用户选一个标签页并确认，提前告诉用户。当前实例没有 `brain_bash` 时，派任务在指定节点试连。
4. 试连成功后再 `detect` 一次，确认「扩展已连接」通过。
5. 告诉用户：嫌每次确认麻烦，可以在扩展页复制令牌，贴到 Alter 的「节点 → 这台电脑 → 浏览器 → 扩展令牌」里，以后自动授权。**令牌不要发给你，也不要经过对话。**

## 4. 用独立配置（Playwright）

1. 调用 `browser_setup({"node": "...", "action": "use_profile", "browser": "msedge"})`，使用用户选择的浏览器 ID。缺少 Playwright MCP 时会自动安装 MCP，浏览器使用节点上已安装的程序。
2. 用 `brain_bash` 运行 `browser navigate --node '电脑名' --url https://example.com` 打开一个页面试连。先告诉用户这会弹出 Alter 的浏览器窗口。当前实例没有 `brain_bash` 时，派任务试连。
3. 请用户在这个窗口登录需要的网站。独立配置及登录状态存放在节点本地的 `browser-profiles/<浏览器 ID>` 目录中，下次会继续使用。
5. 再调用 `detect`，确认 Playwright MCP 和浏览器两个检查项均通过。

## 5. 用 ego lite（备选）

1. `egoAvailable` 为 true：调用 `browser_setup({"node": "...", "action": "use_ego"})`，再用 `brain_bash` 运行 `browser guide --node '电脑名'` 验证。当前实例没有 `brain_bash` 时，派任务验证。
2. 没装：先征得用户同意，派任务到这台电脑安装 ego lite（来源以 ego lite 官方说明为准，不用第三方镜像）。装好后 ego lite 会打开首次引导，必须由用户本人点完；引导结束才会注册 `ego-browser` 命令。之后在该电脑上运行 `ego-browser skill | tail -1`，最后一行以 `[ego-browser:skill] end of guide` 开头即为就绪，找不到命令时先试 `export PATH="$HOME/.local/bin:$PATH"`。最后回到第 1 条切换并验证。

## 说给用户听的要点

- 浏览器在用户自己的电脑上运行，网页和登录状态不离开这台电脑；电脑关机或 Alter 桌面端退出时浏览器工具不可用。
- 用现有浏览器时，Alter 操作的是用户正在用的浏览器：建议让它在单独的标签页里干活，用户别同时在那个标签页里操作。同一时间只能有一个任务用这个浏览器。
- 需要登录、验证码、扫码的网站，由用户本人完成。沿用登录时请用户在对应标签页操作，独立配置时请用户在 Alter 打开的窗口操作，ego lite 用 `browser handoff` 交给用户。
- 用户在设置页也能自己切换：「节点 → 这台电脑 → 浏览器」。

## 停用

用户要求停用某台电脑的浏览器时，调用 `browser_setup({"node":"...","action":"use_off"})`。该节点会撤下浏览器工具，`detect` 和后端切换仍可用。扩展令牌继续保存在节点原有的私有配置。节点已有 `user.yaml` 浏览器覆盖时，通过用户批准的 YAML diff 切换后端。
