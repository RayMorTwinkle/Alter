# ADR-0049 在线语音转写

- 状态：已接受
- 日期：2026-12-14

## 背景

节点有离线产生的音频，现有模型代理只提供聊天，没有转写接口。

## 决策

节点以配对令牌 POST /api/node/plugins/:plugin/upload，Brain 认证后将节点 ID 交给已注册的插件 Web 路由。插件负责分块、去重和留存。Hub 模型代理新增 POST /audio/transcriptions，仅 Brain 或实例凭据，按用户限频，接收定长上限的 WAV，Hub 配置固定 HTTPS 上游、模型与密钥，只返回 text。首个使用者见 ADR-0044。暂不向外部插件开放。

## 备选方案

本地推理不符合设备资源约束，直连上游会把模型配置分散到各端。

## 后果

音频离开设备和 Brain。按请求限频不等于按时长计费，需另设供应商预算。分段边界可能损失词语。

## 如何验证

合成音覆盖重传、断点和删除，模拟转写与任务模型。上线前用真实双向通话核对转写遗漏、摘要事实和上游留存。

## 部署

Hub 独有 ALTER_ASR_URL（完整 HTTPS 转写端点）、ALTER_ASR_MODEL、ALTER_ASR_API_KEY。使用 Bearer 和 multipart/form-data 的 model 与 file，响应 JSON 的 text 为纯文本。上游必须支持 48 kHz 单声道 PCM WAV 和一分钟片段。Hub 限 6,000,000 字节，每用户每分钟 10 次。Brain 用现有 Hub 模型代理基址与实例或已配对 Brain 的令牌，未接 Hub 的独立实例和直接使用上游密钥的管理员进程无法转写。无配置时保留录音供稍后手动重试。生产启用前确认供应商数据处理和费用。
