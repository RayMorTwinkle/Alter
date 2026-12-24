# @alter/desktop

Alter 的 Electron 桌面版，支持 Apple 芯片 Mac 和 Windows 11 x64。窗口加载网关的 `/app`。Mac 通过 launchd 管理后台节点，Windows 通过任务计划程序管理当前用户的节点。

- **登录即配对**：在 App 里登录网关账号后，App 用 `/gateway/pairing-codes` + `/gateway/device/pair` 为这台电脑领取节点 token；登录页的「使用配对码」直接兑换网页上生成的码。两条路都会写入 `alter-node` 配置并启动 helper。
- **helper**：App 自带的 Electron 二进制以 `ELECTRON_RUN_AS_NODE=1` 运行单文件 `alter-node.mjs run`，用户无需安装 Node。LaunchAgent 标签沿用 `org.alter.node`，所以会接替命令行安装的节点。
- **保活与自启**：`KeepAlive.SuccessfulExit=false`，被杀或崩溃会被拉起，正常退出不拉起；`RunAtLoad` 对应开机自启。两项保存在配置目录的 `desktop.json`，每次启动重写 plist，App 移动或更新后仍指向当前二进制。
- **网页桥接**：preload 暴露 `window.alterDesktop`，仅接受来自所配置网关 origin 的调用。

## 菜单栏

Alter 的菜单栏图标显示本机节点状态，每 10 秒和每次打开菜单前刷新。可打开 Alter、直接进入「本机设置」、启动或停止已配对节点，以及退出 App。关闭窗口后仍可从菜单栏重新打开。退出 App 后，已运行的节点继续由 launchd 托管。

## 本机设置桥接

- `node.chooseFolders()` 打开原生文件夹选择窗口，支持多选和新建文件夹。取消返回 `[]`，选择结果由网页决定何时保存。
- `node.setRoots(roots)` 接收至少一个已存在的绝对目录路径，解析真实路径、去重并返回保存后的目录列表。配对前保存的目录会在配对时写入节点配置。已配对时直接保存并重启 helper，重启会打断运行中的节点任务。
- `node.setOptions({ onboarded })` 可保存布尔型引导完成状态，默认 `false`。`node.status()` 返回引导选项、目录和 App 的 `version`。页面也可同步读取 `window.alterDesktop.version`。
- `onNavigate(callback)` 接收 `chat`、`local` 或 `nodes`，返回取消订阅函数。菜单栏的「本机设置…」发送 `local`。

## 代理检测与安装

`window.alterDesktop.harnesses` 提供 `list()`、`install(id)` 和 `onProgress(callback)`。列表沿用节点的检测逻辑，优先使用已配置的代理路径，再查找 App 工具目录、登录 shell 的 PATH 和受支持的桌面应用内置 CLI。检测到可执行文件时会在 5 秒内尝试读取版本，读取失败时版本为 `null`。

App 只安装内置 pi（固定版本，启动时缺失就自动装）。Claude Code、Codex、OpenCode、DeepSeek Harness 只检测：用户本机已经装好的直接使用，App 不安装、也不提示安装。npm 将工具装到 `~/Library/Application Support/Alter/tools`，App 在每次启动时重写 `tools/bin/node`，让 CLI 通过 Electron 内置的 Node 运行。helper 优先搜索 `tools/bin`。

安装使用共享目录，按请求顺序执行，同一代理的重复请求会被拒绝。`onProgress` 逐行收到 npm 的输出，返回的函数可取消订阅。确认新 CLI 可运行后，App 会重启已配对的 helper，让节点重新探测并上报，重启会打断运行中的节点任务。安装或重启失败时，`install` 会拒绝并返回中文原因。

## 开发

### Windows 开发版

首次启动会下载并校验 uv 和 PortableGit，缓存到本包的 dist 目录。正式包自带 npm、uv、PortableGit 和 pi。安装 Python 3.12 和 Playwright 仍需联网。Windows 节点从任务计划程序启动，开发版随窗口退出，因此隐藏后台运行和应用更新选项。

打包并生成对应的 Windows Brain 运行包后，可执行 `pnpm -C apps/desktop test:windows` 验证内置工具、独立登录、关停、备份与恢复。可在命令末尾加已有目录（如 D:\）测试跨盘符。验证只创建临时数据，不注册计划任务。

仓库依赖就绪后，在仓库根目录运行：

```powershell
pnpm dev:desktop
pnpm dev:desktop --test-account
pnpm dev:desktop --server http://127.0.0.1:4390
```

命令构建并打开开发版 App。默认连接项目的现有网关，也可指定自己已经运行的网关。第一次在窗口登录即可。开发配对、会话和默认工作目录按网关保存在 `data/desktop-dev/`。关闭窗口或在终端按 `Ctrl+C` 会一起停止该 App 的节点和本机 Brain。

`--test-account` 在本机启动独立的测试 Brain，生成一次性 8 位密码并自动打开已登录的窗口。测试数据保存在 `data/desktop-dev/local-test/`。默认使用模拟模型。可在该目录创建 `model.env`，设置 `ALTER_LLM_BASE_URL`、`ALTER_LLM_API_KEY`、`ALTER_MAIN_MODEL` 和 `ALTER_TASK_MODEL` 来测试自己的模型服务。内置 pi 也使用 `ALTER_TASK_MODEL` 提供的模型列表。关闭窗口会一并停止测试 Brain。

App 通过网关处理登录、配对和中转。新账号启用本机 Brain 时，所连网关需提供 Windows 运行包。本命令加载所连网关提供的网页，适合测试 Windows App、本机节点和桌面桥接。

Windows 托盘图标提供「打开 Alter」「本机设置」和退出等操作。图标如果被 Windows 折叠，可以从任务栏右下角的「显示隐藏的图标」找到。开发版可以用 `Ctrl+Shift+I` 打开开发者工具。

### macOS 一键启动本地网关和开发版 App

在仓库根目录切换到 Node 24 并安装依赖（已有缓存时可用 `pnpm install --offline`）。用子 shell 导出模型配置，再运行：

```sh
(set -a; source ./.env; set +a; scripts/dev-desktop.sh up)
(set -a; source ./.env; set +a; scripts/dev-desktop.sh up --user admin)
(set -a; source ./.env; set +a; scripts/dev-desktop.sh up --prod)
scripts/dev-desktop.sh up --prod --user devuser
scripts/dev-desktop.sh status
scripts/dev-desktop.sh down
scripts/dev-desktop.sh down --wipe
```

`up` 默认登录普通账号 `devuser`，也可选 `admin`；两个账号在每次启动后都可用。网关监听 `127.0.0.1:4390`，两个测试实例使用 4391 和 4392。首次启动生成随机密码，分别保存在 `~/Library/Caches/alter-dev/admin.password` 和 `devuser.password`，权限为 `0600`。脚本只接收已导出的模型配置，飞书和邮箱环境变量会被清除。

脚本构建 Web 和桌面端，把 Electron、桌面产物和菜单栏图标增量复制到 `~/Library/Caches/alter-dev/`。App 在后台显示窗口，通过 `ALTER_DESKTOP_DEV_LOGIN=<用户名>:<密码文件路径>` 登录并配对，关闭定时更新。该钩子仅适用于未打包的 App，要求独立的节点目录和 LaunchAgent 标签，网关须使用 `localhost`、`127.0.0.0/8` 或 `[::1]`。

`up --prod` 不启动本地网关，用源码构建的 App 连接正式站 `https://alter.raymor.top`，以 `.env` 里的 `ALTER_WEB_PASSWORD` 自动登录 admin（写入 `prod-admin.password`，权限 `0600`）。它使用独立的节点目录 `prod-node/` 和 helper `org.alter.node.devprod`，在正式站显示为「Mac 开发版」，会真实接收正式 Brain 派发的任务，工作目录是缓存里的 `workspace/`。远程服务器须同时设置 `ALTER_DESKTOP_DEV_REMOTE=1` 且使用 https，脚本会自动设置。

`up --prod --user devuser` 登录正式站的专用测试账号，使用正式站的配对、中转和模型代理。本地 Brain 使用当前 checkout 构建的 `prod-brain-runtime/`，节点使用独立的 `prod-dev-node/`。密码默认从 `~/.config/alter/prod-devuser.password` 读取，可通过 `ALTER_PROD_DEVUSER_PASSWORD_FILE` 指定，缓存副本 `prod-devuser.password` 的权限为 `0600`。此模式直接运行命令即可，无需加载 `.env`。

重复 `up` 会先停止开发环境。`status` 显示模式、目标账号、网关和 App 状态、运行中的 helper，以及启动时确认的登录账号。`down` 保留测试数据、密码和构建缓存，`down --wipe` 清除开发缓存。App、helper 和网关日志也在该目录下。正式节点 `org.alter.node`、生产实例与 `/Applications` 不受影响。

### 单独启动桌面端

```sh
pnpm -C apps/desktop dev
```

`pnpm -C apps/desktop build` 把固定版本的 npm 复制到 `dist/npm/`。打包时将 `dist/npm/` 复制到 `Alter.app/Contents/Resources/npm/`，与 `Resources/alter-node.mjs` 放在一起。开发版从 `dist/` 读取这两项资源，从 `build/` 读取菜单栏图标。

环境变量：`ALTER_DESKTOP_SERVER`（默认 `https://alter.raymor.top`）、`ALTER_NODE_HOME`（独立配置目录）、`ALTER_DESKTOP_LABEL`（独立 LaunchAgent 标签）。不要在开发时用默认标签，否则会替换本机正在使用的节点。

macOS 隐私保护不允许 launchd 启动的程序读取 `~/Documents`。仓库放在 `~/Documents` 时，开发版的 helper 会卡住，需要把 `Electron.app` 和 `dist/` 复制到其他目录再运行；安装到 `/Applications` 的正式 App 不受影响。

## 打包

在 Windows x64 上运行 `pnpm -C apps/desktop package` 构建按用户安装的 NSIS 安装包。正式构建需要 Electron Builder 可用的 Authenticode 签名凭据。仅本机调试可设置 `$env:ALTER_DESKTOP_ALLOW_UNSIGNED='1'` 构建未签名的安装包。Windows 安装包内含固定版本的 pi，已有 CLI 节点会沿用 `%APPDATA%\alter-node` 的配对和目录。

### Windows 一键发布

在仓库根目录的 Windows x64 终端执行，使用当前工作区源码，包含尚未提交的改动。

```powershell
pnpm release:win
```

也可以运行 `pnpm release:win --notes "修复浏览器切换问题"`。命令只发布 Windows 桌面安装包。它取线上 Windows 版本与 `apps/desktop/package.json` 版本中较高者，补丁号加一，不改源码版本、macOS 清单或 Git。首次从 0.1.6 发布会生成 0.1.7。

**一次性配置**

1. 使用项目的 Node 24 和 pnpm 安装依赖。确保 SSH 别名 `SM` 已配置密钥和可信主机记录，能以批处理方式登录。服务器需要 Python 3.11+，发布目录为 `~/app-configs/alter/data/gateway/desktop`。
2. 准备在目标 Windows 电脑上受信任、带私钥的 Authenticode 代码签名证书。推荐使用系统证书库。下列命令列出候选证书，选择对应指纹保存后重新打开终端。

```powershell
Get-ChildItem Cert:\CurrentUser\My,Cert:\LocalMachine\My -CodeSigningCert |
  Where-Object HasPrivateKey | Select-Object Subject,Thumbprint,NotAfter
[Environment]::SetEnvironmentVariable("ALTER_WINDOWS_CERT_SHA1", "替换为证书的40位指纹", "User")
```

也支持通过凭据管理工具给发布进程注入 `WIN_CSC_LINK`（PFX 绝对路径）和 `WIN_CSC_KEY_PASSWORD`。私钥与密码请放在仓库外。使用同一张证书持续签名，换证须单独安排客户端迁移。

3. 运行 `pnpm release:win --check` 预检 SSH、网关清单和签名配置。预检不构建、不上传。实际发布会强制签名，核验主程序和安装包的签名、产品名及安装包版本。已装未签名开发包的用户需要先手动安装一次命令输出的签名版，之后可以在应用内更新。

发布时由 SSH 传输安装包，服务器核验大小及 SHA-256，拒绝版本回退、同名不同内容和签名指纹变化。安装包就绪后原子替换 `latest-win-x64.json`，最后核对公开清单和下载响应大小。若最后一步失败，清单可能已经生效，先用 `--check` 查看线上版本。客户端通过 `/gateway/desktop/files/latest-win-x64.json` 加随机查询参数取最新清单，启动 10 秒后与每 6 小时检查一次，下载验证后由用户点击重启更新。

只生成本地发布目录可用 `pnpm -C apps/desktop release --windows`，它要求已有对应版本的签名包。Brain 运行包单独部署，先构建 Web，再运行 `node scripts/build-brain-runtime.mjs`，将生成的 `win32-x64` 子目录放入网关配置的 Brain 运行包目录。

### Windows GitHub Actions

推送到 `feat/windows-desktop` 会在临时 Windows runner 上构建并签名，产物保留 14 天。在 Actions 的 Windows desktop 运行记录中下载 `Alter-Windows-x64-<次数>`。压缩包包含安装程序、更新清单和公钥证书。构建沿用桌面包版本，产物用于验证，正式发布仍使用 `pnpm release:win`。工作流没有网关 SSH 密钥。

签名凭据使用 GitHub Environment `windows-signing`，仅允许该分支。请限制该分支写权限。环境 Secrets 为 `WIN_PFX_BASE64` 和 `WIN_PFX_PASSWORD`。分支变更须同步修改环境策略和工作流。私钥留在生成证书的 Windows 用户证书库中，请妥善离线备份。不要提交 PFX 或从构建日志输出凭据。

自签名证书不会自动受到其他 Windows 用户信任。在其他测试机上先通过可信渠道核对公钥文件 SHA-256，再决定是否信任。当前 `Alter-Windows.cer` 的 SHA-256 为 `C63A9BB6B207923E49EEF8C8D9684E584BF5ABA63C7F50A8A7B0830139F136C9`。仅测试机需要时将这张代码签名证书导入当前用户的受信任根证书库。不要在用户安装程序里自动添加根信任。

### macOS 打包

```sh
apps/desktop/scripts/signing-identity.sh   # 一次性：创建自签名证书
pnpm -C apps/desktop package               # 产出 release/ 下的 dmg、pkg、zip
```

- **签名**：不做 Apple 公证。所有构建都用同一张自签名证书（`~/.alter-signing`，独立钥匙串，不进仓库）签名。指定要求是 `identifier "top.raymor.alter" and certificate leaf = H"…"`，不含 cdhash，所以更新后 TCC 仍视为同一个 App，已授予的权限保留。证书丢失后，用户需要在下次更新后重新授权一次，记得备份该目录。
- **首次打开**：在 macOS 14 或 15 上，先双击打开 Alter。如果 Gatekeeper 提示无法验证开发者，前往「系统设置」→「隐私与安全性」，向下滚动并点按「仍要打开」，再点按「打开」确认。DMG 背景和随附的 `安装说明.txt` 都有步骤，后者也提供 `xattr -dr com.apple.quarantine` 兜底命令。
- 打包前需要提供目标架构的 uv，默认从 PATH 查找，也可以用 `ALTER_UV_PATH` 指定绝对路径。打包时会验证架构并把二进制放进 Resources。开发节点的下载和镜像策略见 [ADR-0052](../../docs/adr/0052-managed-python-runtime.md)。
- **打包内容**：electron-builder 只从仓库外的临时目录（打包好的 `main.cjs`、`preload.cjs`）打包。放在仓库里会被它往上找到工作区，把约 100 MB 已内联的依赖再装一遍，打包时会检查 `app.asar` 大小。`alter-node.mjs` 和两张菜单栏 PNG 作为 extraResources 放入 `Resources/`。npm 在 `afterPack` 里复制，因为 electron-builder 会丢掉 extraResources 里的 `node_modules`。复制完成后再签名。
- **图标与背景**：源文件在 `build/art/`。在 `apps/desktop` 运行 `./node_modules/.bin/electron build/art/render.cjs`，用 Electron 渲染出 App 图标、DMG 背景和菜单栏模板图标（`build/trayTemplate.png`、`@2x`），生成结果提交到仓库。

## macOS 自动更新

App 启动 10 秒后向当前网关请求 `/gateway/desktop/latest.json`，每 6 小时再检查一次。页面也可通过 `window.alterDesktop.updates.check()` 手动检查，通过 `status()` 读取当前状态，通过 `onChange()` 订阅状态变化。发现更高的 SemVer 版本后，App 下载当前架构的 ZIP 到 `~/Library/Caches/Alter/updates/<版本>/`，校验文件大小和 SHA-256，并清理较旧的缓存。清单中的安装包 URL 可使用网关 origin 下的相对路径，也可使用 HTTP(S) 绝对 URL。

解压后，App 清除隔离属性，使用 `codesign --verify --deep --strict` 校验签名，并逐字匹配新旧 App 的签名指定要求。新 App 的 `CFBundleIdentifier` 必须与当前 App 一致，`CFBundleShortVersionString` 必须等于清单中的版本。所有检查通过后，页面可以调用 `install()` 执行「重启并更新」。

PKG 安装到本机 `/Applications` 后，安装脚本会把 `Alter.app` 的所有权交给当前控制台用户。运行 Alter 的用户拥有 App 且能写入其父目录时，后续应用内更新无需管理员授权。父目录不可写或 App 归其他用户时，macOS 会在退出前请求管理员授权。取消授权会保留旧版本。

替换程序最多等 30 秒让当前 App 退出，然后备份旧 App 并将新 App 移入原路径。移动失败时会尝试恢复备份。替换日志位于 `~/Library/Caches/Alter/updates/update.log`。重启时会保留 `ALTER_DESKTOP_SERVER`、`ALTER_DESKTOP_LABEL` 和 `ALTER_NODE_HOME`，启动新版 App 时会重启已配对的 helper，使节点使用新版 `alter-node.mjs`。重启 helper 会打断运行中的节点任务。

发布时先提升 `apps/desktop/package.json` 的版本，用同一张自签名证书打包，再将三个 arm64 安装包发布到网关目录。

```sh
pnpm -C apps/desktop package
pnpm -C apps/desktop release --dir /path/to/desktop-releases --notes "修复和改进说明"
```

`--notes` 可省略。发布命令会复制 ZIP、DMG 和 PKG，并在三个文件就绪后原子更新 `latest.json`。相同版本的文件可重复发布相同内容，重新打包产生不同内容时须使用新版本号。

| 环境变量 | 用途 |
| --- | --- |
| `ALTER_DESKTOP_UPDATES=off` | 关闭定时检查，仍可手动检查。开发版可检查获取版本状态，下载和安装需要打包版 |
| `ALTER_DESKTOP_RELEASES` | 发布脚本和网关使用的发布目录，建议在两端配置同一个绝对路径。发布脚本优先采用 `--dir`，未设置时默认 `<仓库>/data/gateway/desktop`。网关默认使用 `<网关数据目录>/desktop` |
