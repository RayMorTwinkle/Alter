# ADR-0052 桌面节点的受管理 Python 运行环境

- 状态：已接受
- 日期：2026-12-18
- 关联：[ADR-0040](0040-capabilities-as-commands.md)、[ADR-0042](0042-node-settings.md)

## 背景

本机 Brain 和 pi 需要共享解释器。开发版从设置安装时只传了镜像参数，丢失了节点的 PATH 和显式 uv 路径。即使保留环境，launchd 也未必能找到 Homebrew。

## 决策

用户通过本机设置显式安装。Mac 发布构建必须提供可运行、符合目标架构的 uv，缺少时构建失败。helper 直接引用 App 资源，随后依次检查 ALTER_UV_PATH、PATH、Homebrew 或 Windows 常用目录、用户本地目录和节点缓存。

找不到时异步下载 [uv 0.9.26](https://github.com/astral-sh/uv/releases/tag/0.9.26) 到节点 tools/uv/0.9.26。设置中的 python.uvMirror 可切换到 gh-proxy.com。两种来源均按源码固定的官方发行包 SHA-256 校验，再解压并原子发布。升级时同步更新版本和各平台摘要。python.mirror 单独控制 Python 发行包镜像。

节点用 uv 的 --managed-python 和 --no-config 在节点 python/ 下安装解释器并创建 Python 3.12 venv。settings.state 报告下载、安装、成功或失败。失败保留镜像配置，允许重试。Brain 启动时预留 venv 路径，移除后仍保留防弹窗守卫。pi 启动时选择环境。系统 Python 可用时允许回退。

## 备选方案

仅依赖 PATH 会漏掉图形应用环境。仅依赖下载会让发布版额外受 GitHub 可用性影响。

## 后果

发布包增大。镜像服务能看到下载请求，但无法替换通过摘要校验的 uv。移除 Python 会删除 venv 和其中的包，保留独立 uv 缓存。

## 如何验证

用隔离 PATH 验证常用目录查找、模拟下载和阶段切换。篡改发行包必须被拒绝，失败设置显示一次错误并可重试。在运行中的本机 Brain 安装后用 brain_bash 检查 sys.executable，移除并重装。
