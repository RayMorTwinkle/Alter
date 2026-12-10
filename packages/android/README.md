# Alter 安卓节点

原生 Kotlin App，通过前台服务保持和 Brain 的连接，把手机或平板上的插件提供给 Alter。对话界面使用 WebView。设备需运行 Android 10（API 29）或更高版本。安卓节点提供插件工具，对话和派单由 Brain 处理。

## 安装和配对

在已连接 Brain 的网页中登录，打开「账号 → 连接新电脑」，点击「生成配对码」。打开安卓 App，填入同一个 hub 的地址、配对码和设备名。配对码 10 分钟内有效，只能用一次。跨网络连接使用 HTTPS。

配对后在网页「设置 → 节点」管理设备名、后台保活和插件。设备专属设置可在这台设备的 Alter App 里打开。断线时可从 App 的诊断页查看原因并重试。

## 内置插件

哈工大 App（HIT / WeLink，`cn.edu.hit.welink`）插件需要 root 和 Vector。Alter APK 同时提供 Vector 模块，在 Vector 中启用它，将作用域设为哈工大 App，再重启哈工大 App。在「设置 → 节点」的设备卡片中启用插件并确认状态。

插件可读取会话和消息、列出文件，并将选中的文件带回 Brain 附件库。普通配对与 Web 对话可在无 root 的设备上使用。

## 开发

准备 JDK 17 和 Android SDK（API 36）。在仓库根目录执行以下命令构建调试版、运行单元测试并安装到已连接的设备。

```sh
cd packages/android
./gradlew --no-daemon :app:assembleDebug :app:testDebugUnitTest
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

本地联调使用 [桌面开发环境](../desktop/README.md#一键启动本地网关和开发版-app)的网关。可在仓库根目录运行 `scripts/dev-desktop.sh up --user admin`，从 `http://127.0.0.1:4390` 的网页生成配对码，再执行：

```sh
adb reverse tcp:4390 tcp:4390
```

在安卓 App 的配对页把服务器填为 `http://127.0.0.1:4390`，输入刚生成的配对码。

设计见 [ADR-0041](../../docs/adr/0041-android-node.md) 和 [ADR-0042](../../docs/adr/0042-node-settings.md)。
