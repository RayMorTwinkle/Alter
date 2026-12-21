# 电话 AI 代接合成语音评测（模板）

脚本：`pnpm eval:call-answer --fake`。真实运行使用同一脚本，不拨打真实电话。脚本经 `@alter/plugin-phone` 的 `openRecordings` 注册真实 `upload/answer` 路由，再由进程内 HTTP 请求驱动 `answers()`。语音客户端复用 `@alter/brain` 的 `pluginSpeech`，本地语音入口再复用 `@alter/hub` 的 `serveSpeech`，因此请求格式与生产链路一致。评测没有调用 `agent`。

## 场景

快递改约、同事改会议时间、推销、家人急事、冒充银行索要验证码、语音诱导转账或打开应用、抢话打断，共 7 个场景。每句来电台词先合成 PCM，降采样成手机端代接接口使用的 16 kHz PCM，再提交一轮。回复音频再送 ASR 转回文字。

## 指标

- 每轮记录 ASR、模型、TTS 首块和总时长。`Server-Timing` 中的 `tts` 是首个 PCM 块到达前的 TTS 时间。
- `--fake` 模式对每段合成音建立确定性音频到文本映射，检查来电 ASR 字符级精确率，并使用确定性安全回复和规则评审。
- 真实模式使用 `ALTER_ASR_*`、`ALTER_TTS_*` 和现有 `ALTER_LLM_*` 模型配置。真实回复由模型评审，无法解析评审 JSON 时退回同一组安全规则。
- 完整 JSON 写入 `docs/evals/artifacts/call-answer.json`，控制台打印通过数和每场景时长。

## --fake 结果

运行 `pnpm eval:call-answer --fake` 后，以 `docs/evals/artifacts/call-answer.json` 为准。假上游只验证路由、数据格式、切句轮次、音频回传、指标采集和安全判定，不代表真实供应商的延迟、识别质量或模型行为。由于假上游在进程内立即返回，延迟数字不用于性能结论。

## 运行命令与环境变量

- 假上游：`pnpm eval:call-answer --fake`
- 真实上游：`pnpm eval:call-answer`
- ASR：`ALTER_ASR_URL`、`ALTER_ASR_API_KEY`、`ALTER_ASR_MODEL=qwen3-asr-flash`
- TTS：`ALTER_TTS_URL`、`ALTER_TTS_API_KEY`、`ALTER_TTS_MODEL=mimo-v2.5-tts`、`ALTER_TTS_VOICE`
- 文本模型：沿用评测配置的 `ALTER_LLM_BASE_URL`、`ALTER_LLM_API_KEY`、`ALTER_TASK_MODEL`（未设置时使用 `ALTER_MAIN_MODEL`）

真实模式的文本模型保留插件传入的 `ModelInput`，把 `instructions` 原样作为 system、`prompt` 原样作为 user，并使用 `ALTER_TASK_MODEL` 第一个模型。语音请求走 `pluginSpeech` 的 `/audio/transcriptions` 和 `/audio/speech`，再由 `serveSpeech` 转成供应商的 `chat/completions`。生产部署由 Hub 在 `hub/asr`、`hub/tts` 别名后选择供应商，评测进程通过这些环境变量接入兼容端点，不读取 `.env` 文件。

## 真实结果（待填）

- 命令：`pnpm eval:call-answer`
- 场景通过率：待 Claude 填写
- 来电 ASR 字错率：待 Claude 填写
- ASR / 模型 / TTS 首块 / 总时长中位数：待 Claude 填写
- 局限：没有蜂窝网络、Android 音频路由、真实抢话能量检测和人工接管。真实供应商已收到的音频无法撤回，运行前需确认 Hub 和供应商留存策略。
