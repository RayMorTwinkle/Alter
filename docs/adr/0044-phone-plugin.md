# ADR-0044 安卓节点「电话短信」插件

- 状态为第一阶段已接受，T508N 已完成首轮试测，本轮修复与新增操作待真机复验。第二阶段已设计，待真机验收，第三阶段已通过合成音回环，待蜂窝验收。
- 日期为 2026-12-12。关联 [ADR-0035](0035-plugins-by-placement-and-registration.md)、[ADR-0041](0041-android-node.md)、[ADR-0042](0042-node-settings.md)。

## 第一阶段

每台安卓设备在「设置 → 本机」单独开启 `phone`，默认关闭。节点通过插件清单声明能力。权限申请和 root 修复只能由本机发起。正常申请 READ_SMS、RECEIVE_SMS、SEND_SMS、READ_CALL_LOG、READ_PHONE_STATE、READ_CONTACTS、ANSWER_PHONE_CALLS、CALL_PHONE。已获 root 授权的设备可尝试用 su 执行 pm grant。安装器白名单、系统角色和厂商策略仍可能限制访问。插件列出实际缺失项，各工具独立检查所需权限。缺权限时本机显示需要设置（warn），协议上报 error。回前台、权限申请返回、root 修复后重报，工具调用后和后台轮询发现权限变化时也重报。Brain 仅在 ok 时注册模型工具。网页仍可调用已启用插件中具备相应权限的工具。

- `phone_sms` 和 `phone_calls` 只读系统记录，时间倒序，支持关键词、号码、时间区间和翻页。短信支持分类。广告留在系统短信库。
- `phone_contacts` 只读联系人，每个号码一行。支持 query（名字或号码子串）、number（号码子串）、cursor、limit（默认 30，上限 100）。按号码记录 ID 升序分页，返回 `{status, message, items: [{id, name, number}], nextCursor?}`，翻页时原样传回游标并保留筛选项。
- 模型调用 `phone_send_sms`、`phone_dial`、`phone_hangup`、`phone_answer`、`phone_silence` 均按不可逆操作处理，Brain 每次单独请求用户审批。拨号通过 [TelecomManager.placeCall](https://developer.android.com/reference/android/telecom/TelecomManager#placeCall(android.net.Uri,%20android.os.Bundle)) 在手机上直接发起，系统可能要求选择 SIM 或拒绝请求。发送回执只确认提交，未知结果不自动重试。挂断用 [TelecomManager.endCall](https://developer.android.com/reference/android/telecom/TelecomManager#endCall())，API 29 已弃用，可能被系统拒绝。响铃时可拒接，通话中可挂断。
- `phone_answer` 仅在响铃时调用 [acceptRingingCall](https://developer.android.com/reference/android/telecom/TelecomManager#acceptRingingCall())（API 29 起弃用）。等到 OFFHOOK 后申请手机扬声器并回读路由。清单声明普通权限 MODIFY_AUDIO_SETTINGS。Android 12 起用 [setCommunicationDevice](https://developer.android.com/reference/android/media/AudioManager#setCommunicationDevice(android.media.AudioDeviceInfo))，旧版用 isSpeakerphoneOn，通话结束释放本次申请。系统电话应用有路由优先权，接通但免提未确认时明确报错，切勿重新接听。声音始终在手机侧。
- `phone_silence` 先调 [silenceRinger](https://developer.android.com/reference/android/telecom/TelecomManager#silenceRinger())，通常需要默认拨号器角色或 MODIFY_PHONE_STATE。权限拒绝时尝试 su，确认 root 且仍在响铃后仅发送一次 KEYCODE_VOLUME_DOWN。[AOSP 的音量键处理](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/services/core/java/com/android/server/policy/PhoneWindowManager.java) 在响铃时调用 silenceRinger。该操作不拒接，不设置全局静音。回执只确认请求，系统不提供铃声停止的确认信号。铃声尚未播放、厂商按键策略或按键到达前通话状态改变均可能影响结果，后两种情况下可能调低音量。
- 登录用户在本人节点页直接点击即确认，使用同源会话，节点令牌不能代替登录。以下 POST 不经过模型审批，不自动重试。网页封装成功回执 `{status, message}`，接口失败返回非 2xx 和 `{error}`，结果不明时先检查手机。
  - 所有工具统一返回 `{output: string}`，网页把记录解析为分页对象，把操作结果包装成回执。
  - `POST /api/nodes/:id/plugins/phone/tools/phone_send_sms` 接收 `{number, text, subscriptionId?}`，正文 1–4000 字符。回执 submitted 表示已提交，不代表已送达。
  - `POST /api/nodes/:id/plugins/phone/tools/phone_dial` 接收 `{number}`，回执 submitted 表示已请求拨号，通话在手机上进行。
  - `POST /api/nodes/:id/plugins/phone/tools/phone_answer` 和 `POST /api/nodes/:id/plugins/phone/tools/phone_silence` 均接收空请求体或 `{}`，操作执行时的当前响铃来电。网页封装为 `{status: "ok", message}`，分别说明手机免提和仅停止铃声的效果。无响铃、不支持或权限不足时返回错误。
  - `phone_hangup` 接收空请求体或 `{}`，系统接受挂断或拒接时返回 ok。
- 网页记录接口为 `POST /api/nodes/:id/plugins/phone/tools/phone_sms` 和 `POST /api/nodes/:id/plugins/phone/tools/phone_calls`。参数为 number、query、since（含）、before（不含）、cursor、limit（默认 30，上限 100），时间为 Unix 毫秒。短信另有 category，值为 verification、marketing 或 other。返回 `{status, message, items, nextCursor?}`。详见 [协议类型](../../packages/plugin-phone/src/types.ts)。在线实时调用指定设备，离线返回 409。网页列表不写本地请求缓存，Brain 不镜像全量记录。

## 分流和通知

电话插件声明两分钟有效期，以 state.muted 生成响铃和结束标题。本机接听加入 audio 流，手机免提、静音和挂断均调用通用插件工具。

启用时从系统库当前最大 ID 起步。短信广播和内容观察器触发增量读取，SQLite 同事务保存游标和待发条目。按配对隔离，通过节点 outbox、序号确认和 Brain 条目去重恢复断线。短信先识别验证码。付款、订单、账单、私聊、订购成功等服务短信即使含退订页脚，也须同时有优惠、限时、折扣等促销词才判广告。106 号段需结合内容判断。验证码只发送号码或联系人摘要与提取的码。普通短信进入 phone-messages 分诊。

PHONE_STATE 广播立即触发推送，重复广播补齐号码时复用同一响铃 ID。静音请求成功后按原 ref 发送 `phone.silenced`，通知保留并追加「（已静音）」，后续 `phone.ringing` 补全联系人时保留标记。接听（含免提失败）、挂断或回到空闲时用 `phone.ended` 撤销响铃通知。只在系统通话记录标记 missed 时另发未接通知并送分诊。停用信息源只停止分诊，插件开关控制整个采集。断线后过期的响铃和验证码不补响。

Brain 将直接通知写入本账号的通知中心。网页走既有 SSE，Electron 主进程用同一登录会话订阅精简 SSE（关闭窗口后托盘仍可接收），安卓通过已认证节点 WebSocket 声明 notifications.sync 并按 ID 同步系统通知。直接通知不转发飞书，也不写入主会话的已推送摘要。验证码会保存在 Alter 通知历史中。平台通知权限和系统勿扰设置影响弹出效果。

## 安卓内嵌网页

WebView 使用页面的 device-width 和初始比例，关闭全页缩小，文字随系统字号在 100%–120% 范围调整。若视图宽度不超过 900dp 但网页仍未命中 900px 断点，则关闭宽视口，按视图宽度布局。仅 debug 构建开启远程调试。T508N 复验需对照 360dp 下的 innerWidth、devicePixelRatio 和 matchMedia 结果，区分视口问题与页面样式兼容问题。

## 第二阶段 · 录音、转写和总结

每台手机在本机设置独立开启 phone.recording（默认关，须先开电话插件）。开启前告知双方并取得同意。OFFHOOK（外拨可能含等待接通）至 IDLE，须有可显示的持续通知，通知说明录音及在线处理，不会给对方播放提示。参考 [BCR](https://github.com/chenxiaolong/BCR) 用 VOICE_CALL 录本机混音；远程接管先释放它，改取实际 Rx 和写入 Tx 的 PCM，结束接管仍通话则恢复本机。切换可能短暂缺音。实测需双方交替报数，另测蓝牙、双卡、中断及杀进程，非空不能证明双向。

手机 noBackupFilesDir 按配对暂存裸 PCM16 LE 48 kHz 单声道，杀进程后取完整样本，可能丢队尾。结束后按系统记录时间匹配唯一通话，无法确定留空。分块确认后删除，离线最多留 24 小时（运行时清扫），关闭录音、插件或解绑清除待传。Brain 私有库保存音频、关联、转写及总结 30 天，按开始时间过期，支持整条删除，系统通话记录独立。已提交的第三方处理无法撤回，上游留存策略须在启用前确认。

在线 ASR 走 Hub，见 ADR-0049。录音总结已接入 [ADR-0046](0046-plugin-host-capabilities.md) 的 `model` 能力。第一方电话插件启用时默认获得该授权，录音开关仍默认关闭。用户可单独撤销模型授权，重启、重连和重新启用都保留撤权决定。

总结按上传录音时认证的 nodeId 检查设备插件开关，用任务链无工具调用，将总结指令与不可信转写分开发送。用量计入电话插件的每日额度。撤权、超额或模型失败时保留转写，状态为 `summary_failed`，恢复授权或额度后可重试，无需重新转写。空转写直接显示「未识别到语音」，不调用模型。

### 接口与限制

- 设置走现有节点 settings，提交 `{"item":"phone.recording","value":true}`。节点令牌只准上传，读取、重试和删除用登录会话。网页封装在 api.ts，显式 GET 跳过网页持久缓存。
- `GET /api/phone/recordings?nodeId=…&callId=…` 两个过滤条件均可选，按开始时间倒序。callId 对应 phone_calls 的 id，歧义或无权限为 null。应用重启可能将一通电话分成多条。每条含 id、nodeId、callId、start（Unix 毫秒）、bytes（PCM 字节数）、status。状态为 uploading、processing、asr_failed、summary_failed、ready。
- 以 `/api/phone/recordings/:id` 为前缀。GET 详情另有 transcript、summary、processed（已转写分块数），GET /audio 返回当前已提交部分的 WAV。POST /retry 仅重试失败任务，DELETE 整条删除并中止处理，二者发送 JSON 空对象。保留随机 ID 墓碑两天阻止重传复活。已上传但不完整的片段一天后清除。Brain 运行时每小时清扫，启动也清扫。既有备份不联动。
- 原始 PCM 每分钟 5.76 MB，手机上传每块最多 6 秒，Base64 传输额外约三分之一。单文件最多 12 小时，手机剩余空间低于 128 MiB 停写。文件写入队列约两秒，过载丢帧。远程以 Rx 为时钟，每 20 ms 混入两帧 10 ms Tx，Tx 最多缓冲 100 ms。Rx 断流会影响混音，单声道无法可靠区分说话人。
- 2026-12-14 T508N 用独立 dalvikvm 加载 debug APK 的 RecordingPcm，950 Hz 与 550 Hz 各 500/500 个 20 ms 窗口幅值超过 14000（输入峰值 30000）。未覆盖通话采集或死进程。HTTP 集成测试使用模拟节点、在线 ASR 替身和任务模型替身。重传、失败恢复、删除由插件测试覆盖。真实通话和服务商仍需验收。

## 远程接听

实时媒体、信令、路由与设备验证以 [ADR-0047](0047-realtime-media-webrtc.md) 为准。[模块安装步骤](../../packages/android/magisk/README.md)。

## 第三阶段 · AI 代接与跨端接听

见 [ADR-0050](0050-ai-answer.md)。按设备启用，来电动作与响铃超时复用同一接听流程，通话中可本机或 WebRTC 接管。文字记录与可选的整通录音分开，接口见 [web-api](../architecture/web-api.md#电话-ai-代接adr-0050)。

音频适配参考 MIT 许可的 [pulpoff/gsm2sip](https://github.com/pulpoff/gsm2sip)。其公开适配涵盖高通、Exynos、联发科、Tensor 的部分机型。后续可按芯片补充探测、上下行读写、路由恢复和双向音频测试。

## 待定 · 第三方插件跨节点同步

考虑由服务器提供同账号、按插件隔离的实时事件与非实时增量同步接口。需先确定隐私边界与撤销删除、存储和带宽配额、滥用防护与循环转发限制。此阶段不开放通用接口。后续见 [ADR-0046](0046-plugin-host-capabilities.md) 的 `sync` 宿主能力。
