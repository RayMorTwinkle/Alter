# @alter/desktop

Alter 的 Mac App（Electron）。窗口加载网关上的同一套网页前端；节点核心作为后台 helper 由 launchd 托管。

- **登录即配对**：在 App 里登录网关账号后，App 用 `/gateway/pairing-codes` + `/gateway/device/pair` 为这台电脑领取节点 token；登录页的「使用配对码」直接兑换网页上生成的码。两条路都会写入 `alter-node` 配置并启动 helper。
- **helper**：App 自带的 Electron 二进制以 `ELECTRON_RUN_AS_NODE=1` 运行单文件 `alter-node.mjs run`，用户无需安装 Node。LaunchAgent 标签沿用 `org.alter.node`，所以会接替命令行安装的节点。
- **保活与自启**：`KeepAlive.SuccessfulExit=false`，被杀或崩溃会被拉起，正常退出不拉起；`RunAtLoad` 对应开机自启。两项保存在配置目录的 `desktop.json`，每次启动重写 plist，App 移动或更新后仍指向当前二进制。
- **网页桥接**：preload 暴露 `window.alterDesktop`，仅接受来自所配置网关 origin 的调用。

## 代理检测与安装

`window.alterDesktop.harnesses` 提供 `list()`、`install(id)` 和 `onProgress(callback)`。列表沿用节点的检测逻辑，优先使用已配置的代理路径，再查找 App 工具目录、登录 shell 的 PATH 和受支持的桌面应用内置 CLI。检测到可执行文件时会在 5 秒内尝试读取版本，读取失败时版本为 `null`。

App 可安装 Claude Code、Codex 和 OpenCode 的 npm `latest` 版本。DeepSeek Harness 支持检测，需要手动安装。npm 将工具装到 `~/Library/Application Support/Alter/tools`，App 在每次启动时重写 `tools/bin/node`，让 CLI 通过 Electron 内置的 Node 运行。helper 优先搜索 `tools/bin`。

安装使用共享目录，按请求顺序执行，同一代理的重复请求会被拒绝。`onProgress` 逐行收到 npm 的输出，返回的函数可取消订阅。确认新 CLI 可运行后，App 会重启已配对的 helper，让节点重新探测并上报，重启会打断运行中的节点任务。安装或重启失败时，`install` 会拒绝并返回中文原因。

## 开发

```sh
pnpm -C packages/desktop dev
```

`pnpm -C packages/desktop build` 把固定版本的 npm 复制到 `dist/npm/`。打包时将 `dist/npm/` 复制到 `Alter.app/Contents/Resources/npm/`，与 `Resources/alter-node.mjs` 放在一起。开发版从 `dist/` 读取这两项资源。

环境变量：`ALTER_DESKTOP_SERVER`（默认 `https://alter.raymor.top`）、`ALTER_NODE_HOME`（独立配置目录）、`ALTER_DESKTOP_LABEL`（独立 LaunchAgent 标签）。不要在开发时用默认标签，否则会替换本机正在使用的节点。

macOS 隐私保护不允许 launchd 启动的程序读取 `~/Documents`。仓库放在 `~/Documents` 时，开发版的 helper 会卡住，需要把 `Electron.app` 和 `dist/` 复制到其他目录再运行；安装到 `/Applications` 的正式 App 不受影响。

## 打包

```sh
packages/desktop/scripts/signing-identity.sh   # 一次性：创建自签名证书
pnpm -C packages/desktop package               # 产出 release/ 下的 dmg、pkg、zip
```

- **签名**：不做 Apple 公证。所有构建都用同一张自签名证书（`~/.alter-signing`，独立钥匙串，不进仓库）签名。指定要求是 `identifier "top.raymor.alter" and certificate leaf = H"…"`，不含 cdhash，所以更新后 TCC 仍视为同一个 App，已授予的权限保留。证书丢失后，用户需要在下次更新后重新授权一次，记得备份该目录。
- **首次打开**：Gatekeeper 会拦截。DMG 背景写了两步操作，另附 `安装说明.txt`，内含 `xattr -dr com.apple.quarantine` 兜底命令。
- **打包内容**：electron-builder 只从 `stage/`（打包好的 `main.cjs`、`preload.cjs`）打包，不扫描工作区依赖。`alter-node.mjs` 作为 extraResources 放入；npm 在 `afterPack` 里复制，因为 electron-builder 会丢掉 extraResources 里的 `node_modules`。复制完成后再签名。
- **图标与背景**：源文件在 `build/art/`。修改后运行 `./node_modules/.bin/electron build/art/render.cjs`（在 `packages/desktop` 下），重新生成 `build/icon.icns` 和 `build/background.tiff`，生成结果提交到仓库。
