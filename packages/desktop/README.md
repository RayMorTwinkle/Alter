# @alter/desktop

Alter 的 Mac App（Electron）。窗口加载网关上的同一套网页前端；节点核心作为后台 helper 由 launchd 托管。

- **登录即配对**：在 App 里登录网关账号后，App 用 `/gateway/pairing-codes` + `/gateway/device/pair` 为这台电脑领取节点 token；登录页的「使用配对码」直接兑换网页上生成的码。两条路都会写入 `alter-node` 配置并启动 helper。
- **helper**：App 自带的 Electron 二进制以 `ELECTRON_RUN_AS_NODE=1` 运行单文件 `alter-node.mjs run`，用户无需安装 Node。LaunchAgent 标签沿用 `org.alter.node`，所以会接替命令行安装的节点。
- **保活与自启**：`KeepAlive.SuccessfulExit=false`，被杀或崩溃会被拉起，正常退出不拉起；`RunAtLoad` 对应开机自启。两项保存在配置目录的 `desktop.json`，每次启动重写 plist，App 移动或更新后仍指向当前二进制。
- **网页桥接**：preload 暴露 `window.alterDesktop`，仅接受来自所配置网关 origin 的调用。

## 开发

```sh
pnpm -C packages/desktop dev
```

环境变量：`ALTER_DESKTOP_SERVER`（默认 `https://alter.raymor.top`）、`ALTER_NODE_HOME`（独立配置目录）、`ALTER_DESKTOP_LABEL`（独立 LaunchAgent 标签）。不要在开发时用默认标签，否则会替换本机正在使用的节点。

macOS 隐私保护不允许 launchd 启动的程序读取 `~/Documents`。仓库放在 `~/Documents` 时，开发版的 helper 会卡住，需要把 `Electron.app` 和 `dist/` 复制到其他目录再运行；安装到 `/Applications` 的正式 App 不受影响。
