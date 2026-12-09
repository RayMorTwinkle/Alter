---
name: browser-setup
description: 让 Alter 能用浏览器。用户想让 Alter 上网操作网页、浏览器插件显示不可用、新电脑第一次配置浏览器、想换用另一个浏览器，或其他技能（如 feishu-setup）需要浏览器但 browser_* 工具报错时使用。
---

# 配置浏览器

浏览器跑在用户自己的电脑（节点）上，每台电脑单独配置，云端节点不提供浏览器。有两种方式：

- **首选：用户现有的受支持 Chromium 浏览器（Playwright）**。通过 Playwright MCP 连接用户正在用的浏览器，直接沿用登录状态、标签页和已装的扩展。需要用户在浏览器里装一次「Playwright Extension」扩展。
- **备选：ego lite**。独立的浏览器，适合电脑上没有受支持的浏览器、或用户明确想让 Alter 在单独的浏览器里干活、不打扰自己时。

两种方式提供的工具不一样（Playwright 的工具更多，例如读网络请求、上传文件、执行 JS）。切换后要重新看工具清单，不要沿用旧的工具名。

## 1. 先看现状

调用 `browser_setup({"node": "<电脑名或 ID>", "action": "detect"})`（只读）。用户只有一台在线电脑时直接用它；有多台时先问用哪台。电脑离线就请用户打开 Alter 桌面端并登录，在线后再来。

看结果里的：当前 `backend`、`browsers`（已安装、`supported: true` 的才能用）、`recommended`、`egoAvailable` 和 `checks`。`backend` 为 `off` 表示这台电脑还没启用浏览器，照常从第 2 步开始。如果当前后端的检查项全部通过，且用户只是想确认能不能用，告诉用户已经可以用，不必往下做；用户明确想换一种方式（例如从 ego lite 换到自己的浏览器）或想重新设置时，照常往下走，不要因为当前方式可用就停下。

## 2. 让用户指认浏览器

把检测到的、受支持的浏览器列给用户，问他平时用哪个、想让 Alter 用哪个，例如：「这台 Mac 上有 Microsoft Edge 和 Google Chrome，你平时用哪个？Alter 会用它的登录状态帮你操作网页。」

- 用户选了受支持的浏览器：走第 3 步。
- 没有受支持的浏览器，或用户不想让 Alter 碰自己的浏览器：走第 4 步（ego lite）。
- 不要替用户决定，也不要在用户没同意前切换后端。

## 3. 用现有浏览器（Playwright）

1. 调用 `browser_setup({"node": "...", "action": "use_existing", "browser": "msedge"})`，将 `msedge` 换成用户选择的浏览器 ID。Playwright 没装时会自动先装到这台电脑上（几十 MB，告诉用户要等一会儿）。
2. 调用 `browser_setup({"node": "...", "action": "open_extension"})`，在当前选定的浏览器里打开商店页。把返回的 `message` 转告用户，请用户点击添加扩展。也可提供 `browser` 指定检测到的浏览器，或让用户手动打开 `extensionUrl`。
3. 用户说装好后，`enable_tool({"capability": "browser"})` 拿新的工具清单，带上 `node` 调一个只读工具（如 `browser_snapshot`）试连。第一次连接时扩展会弹窗让用户选一个标签页并确认，提前告诉用户。
4. 试连成功后再 `detect` 一次，确认「扩展已连接」通过。
5. 告诉用户：嫌每次确认麻烦，可以在扩展页复制令牌，贴到 Alter 的「节点 → 这台电脑 → 浏览器 → 扩展令牌」里，以后自动授权。**令牌不要发给你，也不要经过对话。**

## 4. 用 ego lite（备选）

1. `egoAvailable` 为 true：调用 `browser_setup({"node": "...", "action": "use_ego"})`，再用 `browser_guide` 验证。
2. 没装：先征得用户同意，派任务到这台电脑安装 ego lite（来源以 ego lite 官方说明为准，不用第三方镜像）。装好后 ego lite 会打开首次引导，必须由用户本人点完；引导结束才会注册 `ego-browser` 命令。之后在该电脑上运行 `ego-browser skill | tail -1`，最后一行以 `[ego-browser:skill] end of guide` 开头即为就绪，找不到命令时先试 `export PATH="$HOME/.local/bin:$PATH"`。最后回到第 1 条切换并验证。

## 说给用户听的要点

- 浏览器在用户自己的电脑上运行，网页和登录状态不离开这台电脑；电脑关机或 Alter 桌面端退出时浏览器工具不可用。
- 用现有浏览器时，Alter 操作的是用户正在用的浏览器：建议让它在单独的标签页里干活，用户别同时在那个标签页里操作。同一时间只能有一个任务用这个浏览器。
- 需要登录、验证码、扫码的网站，由用户本人完成，Alter 不经手密码。现有浏览器直接请用户在那个标签页操作；ego 用 `browser_handoff` 交给用户。
- 用户在设置页也能自己切换：「节点 → 这台电脑 → 浏览器」。

## 停用

用户要求停用某台电脑的浏览器时，调用 `browser_setup({"node":"...","action":"use_off"})`。该节点会撤下浏览器工具，`detect` 和后端切换仍可用。扩展令牌继续保存在节点原有的私有配置。节点已有 `user.yaml` 浏览器覆盖时，通过用户批准的 YAML diff 切换后端。
