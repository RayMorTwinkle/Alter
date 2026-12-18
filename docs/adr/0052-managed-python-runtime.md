# ADR-0052 桌面节点的受管理 Python 运行环境

- 状态：已接受
- 日期：2026-12-18
- 关联：[ADR-0040](0040-capabilities-as-commands.md)、[ADR-0042](0042-node-settings.md)

## 背景

ADR-0040 的脚本编排依赖 Python。直接探测并调用系统 Python 会在 macOS 缺少命令行工具时触发 Xcode 安装对话框，也会在 Windows 触发微软商店空壳。节点任务和本机 Brain 还需要共享同一份可预测的解释器。

## 决策

节点把 Python 3.12 venv 放在自己的工具目录下，通过 uv 创建和删除。节点设置协议上报运行环境组，网页使用通用设置描述显示状态、安装、移除和可选下载镜像。安装失败返回下一步明确的错误。Brain Shell 和任务进程只把这个 venv 的 bin 目录放到 PATH，未安装时由守卫命令返回设置入口提示。系统 Python 不参与探测和回退。

uv 通过 App 工具目录或受控 PATH 查找。镜像使用 `UV_PYTHON_INSTALL_MIRROR`，也可在运行环境设置中保存 URL。运行时路径由节点传给 Brain，安装或移除不要求改写系统环境变量。

## 取舍与局限

打包流程会把构建机提供的 uv 放入 App 资源并首次启动复制到工具目录，源码开发和未打包节点可使用 PATH 中的 uv。发行构建若没有 uv 会保留清楚的安装错误。首次安装需要下载约几十 MB 的 Python，离线时只能显示错误和重试提示。

## 如何验证

- 临时目录中用假 uv 验证缺失提示、安装、`python3 -c "print(1)"` 和移除状态。
- 使用真实 uv 在临时目录创建 venv 并运行同一命令，验证目录可删除。
- `pnpm typecheck` 通过，Python 探测单元测试确保不会探测 `/usr/bin/python3` 或 Windows 商店空壳。
