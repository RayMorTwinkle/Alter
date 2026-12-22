# ADR-0050 电话 AI 代接

- 状态：已接受，T508N 真机已验收（2026-12-18）。音频路由已接入 [ADR-0051](0051-phone-audio-adapters.md)，其他机型未验证。
- 日期：2026-12-14

## 背景

ADR-0044 第三阶段要让来电人知道在与 AI 交谈，让用户随时接手。目标为末音到首音不超过 2500 ms。录音批处理间隔 6100 ms，不能复用其等待队列。

## 决策

手机按配对保存设置。总开关与响铃超时自动接听默认关闭。仅在同一次响铃、没有人工接听时接起。接听前预合成含固定身份声明的开场。手机直接对 Rx 切句，在本地打断和清空 Tx，人工接管先释放设备。跨端媒体继续走 ADR-0047。

Brain 插件处理单句请求，节点插件上传路由可声明子路径，沿用节点认证、插件启用校验。设备绑定的处理器可通过宿主通知接口更新持续通知。对话只给无工具 task 模型有限历史和机主说明。转写与模型生成稿按轮存入录音库，生成稿可能被打断。不开录音时不留 PCM。在线处理与保存文本须事先告知并取得同意。

沿用 ADR-0046 的逐调用授权、取消、账本和额度。第一方默认授予 speech.tts，已有撤权优先。通话总结只用 model（2026-12-21 起去掉派发 agent 整理任务的路径：多一条授权与回退分支，收益不抵复杂度）。通知历史独立于录音删除和保留期。

## 备选方案

Brain 持续收音会增加带宽和打断往返。把整通电话交给可调用工具的智能体会让陌生人有机会通过语音诱导操作。每轮只需要一次短文本生成。

## 后果

手机需要稳定网络和特权音频路由。能量检测可能被噪声或回声触发，非流式识别可能切断长句。已发给上游的数据无法撤回。Hub 仍可能限流。

## 如何验证

用合成音、假上游和模拟 Tx 验证一轮、取消、接管、总结与通知。真机另测双方交替讲话、抢话、人工接管、权限与网络失败。分别记录切句、ASR、模型、TTS 首块和首写，最后用来电侧录音核对真实首音。

## 实现与验证记录

- 总开关打开后，同一次 ring ref 才能触发。自动规则按手机收到响铃广播后等待的秒数计，从触发到接起还需预合成。开场合成最多等 8 秒，失败保留响铃。开头固定为「你好，我是机主的 AI 助理。本通话会在线转写。」。开场也允许被打断，不能保证对方听完。
- 接起后要求 Android 麦克风静音回读成功，退出恢复本次修改。系统可能同时静掉下行或注入，回读无法证明环境声隔离。必须先实测再开启自动规则。接起后 75 秒没有新切句或处理异常，仍为 OFFHOOK 时尝试挂断。人工接管取消协程，不挂断。系统免提路由被打开时也让出。Brain 在最后请求后 90 秒收尾，重启恢复未整理文本。接管后只整理代接部分。自动录音独立，仍按 ADR-0044 处理。
- 48 kHz Rx 每 20 ms 取三点平均抽取为 16 kHz。RMS 超过 500 连续三帧判起音，保留最近五帧，取消上一轮 HTTP 和排队播放，Tx 收到清空标记后 pause/flush/play。静音 15 帧或达到 20 秒即提交。模型最多看最近 6000 字符。24 kHz PCM16 LE 每 10 ms 复制样点到 48 kHz，通过最多四帧的通道背压。阈值待按真机底噪校准，简单抽取可能混叠。
- 2026-12-14，T508N Android 13。独立 app_process 加载 debug APK 的 AnswerLoop，通过 adb reverse 连接本地测试 Brain，模拟节点与接通，假 Hub 返回 1 kHz PCM，模型与 ASR 为固定回复。每轮向真实 AnswerPcm 输入 400 ms 合成音，再按 20 ms 喂静音，读取送往 Tx 的第一帧并检查非零。下一轮抢话冲掉余音，最后取消音频任务并检查整理通知。Server-Timing 记录含准入的 ASR、与通知并行的模型、TTS 首块。余量由总时长扣除以上及切句得到，含 USB 回环、HTTP、编码和调度。单位 ms，四舍五入。

| 轮次 | 切句 | ASR | 模型 | TTS 首块 | 余量 | 模拟 Tx 首帧 |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 306 | 4 | 169 | 3 | 15 | 497 |
| 2 | 307 | 7 | 11 | 3 | 20 | 348 |
| 3 | 306 | 6 | 10 | 3 | 21 | 346 |
| 4 | 309 | 7 | 10 | 3 | 18 | 347 |
| 5 | 310 | 6 | 10 | 3 | 21 | 350 |

首帧中位数 348 ms。上一组五轮为 350 ms。两组均未测实际 AudioTrack、蜂窝、真实供应商、环境声隔离或跨端 WebRTC 接管。真机由来电端征得同意后录下交替报数和抢话，按最后语音与第一应答波形读差值，同时比对 AlterCallAudio 下 AI first PCM 与 Server-Timing。任一轮超过 2500 ms 都应保留该轮分段排查。

## 修订（2026-12-22，ADR-0055 的最终协议）

本节覆盖上文旧接口，供 Android 与 Brain 对接。Brain 仅提供下述接口，手机必须同步升级，升级前关闭自动代接。

### 请求

统一 POST `/api/node/plugins/phone/answer`，节点 bearer，Content-Type 为 application/json，禁止缓存。请求上限 1 MiB。id 为手机为本次代接生成的 UUID，同一 session 内不变，也作为 thread。设备只取认证结果，同一节点只允许一个准备中或活动中的会话。时间均为 Unix 毫秒。

```ts
type Failure = {
  stage: "prepare" | "asr" | "model" | "greeting" | "apology" | "start" | "tts" | "transport" | "playback" | "finish";
  code: "quota" | "revoked" | "unavailable" | "invalid" | "timeout" | "upstream";
  retryable: boolean;
  message: string;
};
type DeviceOutcome = {
  apology: "played" | "failed" | "skipped";
  hangup: "completed" | "failed" | "not-needed";
};
type RequestBody = { id: string } & (
  | { op: "prepare"; ringRef: string; greeting: string; instructions: string }
  | { op: "start"; ringRef: string; preparationId: string }
  | { op: "connected" }
  | { op: "turn"; turn: number; pcm: string }
  | { op: "finish"; reason: "ended" | "takeover" | "failed" | "idle" | "cancelled";
      failure?: Failure; deviceOutcome?: DeviceOutcome }
  | { op: "link"; callId: string }
);
type Audio = { encoding: "pcm_s16le"; sampleRate: 24000; channels: 1; data: string };
type Timings = Partial<Record<"prepare" | "asr" | "model" | "greeting" | "apology", number>>;
type Prepared = { ok: true; timings: Timings; id: string; preparationId: string; expiresAt: number; greeting: Audio; apology: Audio };
type Failed = { ok: false; timings?: Timings; id?: string; turn?: number; error: Failure };
type Frame =
  | { type: "audio"; seq: number; data: string }
  | { type: "end"; turn: number }
  | { type: "error"; error: Failure };
```

### 响铃到接通

1. 手机仍在响铃时 prepare。ringRef 为当前响铃引用（1–128 字符），greeting 非空且最多 100 字符，instructions 最多 500 字符。总预算 8 秒。Brain 检查授权、节点开关和额度，真实执行短 ASR 探测、短模型探测、开场合成，准备固定道歉语。开场强制加「你好，我是机主的 AI 助理。本通话会在线转写。」。道歉语「抱歉，现在无法继续，请稍后联系或通过其他方式找我」首次合成成功后由 Brain 在内存复用，失败不得缓存。每次仍须通过语音授权并合成开场。timings 各项是并行阶段耗时（毫秒），prepare 表示首次权限检查，未完成项可省略。ASR 使用半秒 16 kHz 静音 WAV 探测，允许空转写。准备完成及 start 再次检查额度和授权，不冻结额度。
2. 成功 200 返回 Prepared，凭据有效 30 秒。两段 data 为完整的标准 Base64，解码后为非空、偶数字节的单声道 24 kHz PCM16 LE。手机缓存两段、检查本地音频通路，再确认未超过自己的 8 秒预算（不拿本机时钟比对 expiresAt）、同一响铃、无人接管。任何准备失败均不接、不挂、不静音，保持响铃并提示原因。同一响铃不再自动尝试。
3. 手机接起前发 start。Brain 校验节点、ringRef、凭据和授权，持久化 starting，200 返回 `{"ok":true}`。重复 start 不创建第二条记录。手机确认仍为原响铃才接起。未接通发 finish/cancelled。OFFHOOK 后静音回读并确认可注入，发 connected，与本地播放开场可并行。Brain 切到 answering 并发布持续通知，重复 connected 幂等。手机须在发送首轮前确认 connected 成功。

### 通话和结束

- turn 从 1 递增，可跳号（抢话会取消还没送达的上一轮）。pcm 为标准 Base64，原始 16 kHz 单声道 PCM16 LE，每段 1–640000 字节且字节数为偶数。无语音返回 204。正常返回 200 application/x-ndjson，逐行 UTF-8 Frame，audio.seq 每个响应从 0 递增，data 与开场采样格式相同。必须收到 end 才算完成。error、序号中断、无结束帧的 EOF 都是失败，HTTP 状态已发后不得再改写。
- 同一 turn 缓存音频摘要和已完成的 heard、reply。原音频重发复用已完成阶段，不重复入历史。旧轮、同轮不同音频或已输出后要求重播返回 409。新轮抢话取消旧轮与播放队列。取消、对端挂断、人工接管不触发故障道歉。
- 每轮共享一次重试机会。Brain 对可重试的失败只重试失败阶段一次，Hub 实时 ASR 不隐式重试。手机仅在未收到音频且连接异常时重发一次相同 turn 和 pcm，重发也消耗该轮剩余机会，不增加 resume。Brain 取消旧执行并等它退出。相同音频重发复用已完成阶段，发生抢话时旧 HTTP 请求可能收到 409，手机必须忽略被本地取代的请求。已收到明确错误、预算耗尽或已输出部分音频就不重播。额度、撤权和无效输入不重试。
- 流开始前的错误为 Failed。invalid 对应 400 或状态冲突 409，revoked 403，quota 429，unavailable 503，timeout 504，upstream 502。网关或认证层若只返回状态，手机将 401/403 视为 revoked，无法识别的网络故障归为 transport 阶段。通知保留可读原因，不含上游原始报文。
- 不可恢复故障时手机清空普通 Tx，确认仍在同一次 AI 通话，离线播放缓存道歉语，播放完成或最长 8 秒后再次确认无人接管才挂断，恢复本次音频改动。播放失败仍尝试安全挂断。保留 75 秒空闲保护和 Brain 90 秒收尾。人工接管优先，任何时刻接管都取消自动挂断。
- finish 与 link、connected 的普通成功响应均为 200 `{"ok":true}`。失败结束附 failure 与 deviceOutcome，离线可恢复连接后补交。Brain 收尾和总结幂等，迟到的回执只补结果，不能重复总结或复活已删除记录。未收到回执时不能宣称已经播放或挂断。手机断网或 Brain 通知权限不足时由手机本地提示。link 可晚于 finish，callId 为 1–20 位十进制字符串，相同值幂等，不同值冲突。

### 验收与恢复边界

手机仅在准备、缓存、自检及 start 全部成功后接听。HTTP JSON 错误或流中 error 都是终态，retryable 为 false。播放过部分语音后断线也按终态处理。只有当前轮完全未收到音频且无明确错误时可重发一次。Brain 已发出音频却丢在网络中的情况会返回 409。所有结束都尝试交 finish，迟交可补 deviceOutcome；以手机回执为准。Brain 不根据总结结果猜测挂断或道歉是否成功。

90 秒保护由持久化任务执行。Brain 重启会丢失准备凭据、轮次暂存和道歉缓存。已落盘 starting 超时记 cancelled，answering 超时按 idle 整理已保存转写。手机收不到服务响应时依靠本地缓存和安全检查结束。

用 `node evals/call-answer.ts --fake --json=/tmp/call-answer.json` 跑离线评测。summary.prepareSuccessRate 排除故意注入准备失败的 preflight，场景记录 preparation.totalMs 和 timings。假服务仅验证协议、错误分支和模拟手机动作，不能推断声学质量、真实等待时间或系统通话控制结果。

### Android 实施边界与联调

- 手机为每次尝试生成独立的 session UUID，按 ringRef 记住已经尝试的响铃。准备、本地预检和 start 共用接听前的 8 秒。响铃时只检查权限、设备、录音器与音轨初始化，不启动采集、不放音、不改静音。只有 OFFHOOK 后才能实测静音回读、下行采集和电话上行路由。无法安全注入时记播放失败，仍检查通话归属后尝试挂断。
- 道歉音频只在本次会话内存中。接管、电话结束或新来电取消自动控制。播放完成以本机音轨播放位置为准，挂断完成以 Telecom 接受请求为准，两者都无法证明对端实际听到的内容或运营商的最终状态。
- finish 与已生成的 link 按配对隔离，存入手机应用私有偏好设置，立即尝试发送，上线和轮询时补交。重配时清除。进程重启可补交已落盘回执，不能恢复通话、尚未生成的回执或音频。准备成功但未 start 时也交 cancelled 释放准备会话，此时 Brain 尚无记录，409 为终态。
- 联调时先确认升级未打开开关。经双方同意后检查授权失败仍响铃、重复响铃广播不重试、开场和双向通话、抢话打断、断网本地道歉、道歉期间手机与远程接管、对方先挂断和重连补交。每项都核对麦克风、音量、输出设备和记录，确认不会把环境声送到对端。实测完成前保持自动规则关闭。
