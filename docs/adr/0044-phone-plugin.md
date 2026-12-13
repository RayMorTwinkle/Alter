# ADR-0044 安卓节点「电话短信」插件

- 状态为第一阶段已接受，T508N 已完成首轮试测，本轮修复与新增操作待真机复验。第二、三阶段为设计方向。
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

参考 [BCR](https://github.com/chenxiaolong/BCR)，针对 root、系统级权限和 ROM 验证双向录音。独立开关，明确录音提示、保留期限、转写位置和删除策略。用真实通话检查上下行缺失、蓝牙、双卡和通话中断后文件完整性，再接入转写和总结。

## 远程接听

远程接听与原来的手机免提接听分开。网页、桌面和 WebView 使用同源登录 cookie，连接 `wss://alter.raymor.top/api/nodes/:id/streams/phone/audio`（本地 HTTP 用 `ws:`）。节点收到启动请求时自行判断，响铃时接听，已接通时接管。网关检查会话和 Origin，按用户选择 Brain，经 `proxyUpgrade` 透传。Mac 上的 Brain 主动连接 `/gateway/brain/connect`，Hub 在该连接中复用双向字节流。Brain 验证网关身份或直连会话。无需 WebRTC 或 coturn，不落盘音频。

- Brain 在现有节点 WebSocket 上发 `{type:"stream.start",streamId,pluginId:"phone",stream:"audio",codec:"pcmu/8000"}`。节点回 `{type:"stream.started",streamId,ok,error?,codec}`。启动期间也独占此流，第二个客户端收到 `stream.ended` 和关闭码 4409「流已被占用」。
- 成功后 Brain 撤销该节点的响铃通知，先给客户端发送文本 `{type:"stream.ready",streamId,codec}`。之后每个二进制消息是 20 ms 的 G.711 μ-law，8 kHz、单声道，共 160 字节，单向 8 KB/s。节点侧两个方向都在音频前加 `0x53` 和 36 字节 ASCII UUID。节点发来对方声音，客户端发来上行声音。当前只接受 `pcmu/8000`。最初用 16 kHz PCM16（640 字节、32 KB/s），实测经 Hub 与 Cloudflare 只到达约两成：转发窗口 20 帧小于约 1 s 往返，且四次进出 SM 超过其约 100 KB/s 回源带宽；改为 μ-law 并把窗口放到 100 帧。之后可换 Opus 恢复宽带音质。
- 每方向最多 20 帧在途，另保留最近 30 帧，积压丢旧帧，超过一秒的排队帧不再发送。使用标准 WebSocket Ping/Pong 检测隧道背压和断线。启动超时 15 秒。
- 客户端断开时 Brain 发 `{type:"stream.stop",streamId}`。节点在停止、挂断或错误时发 `{type:"stream.ended",streamId,reason}`。Brain 向仍在线的客户端发送文本 `{type:"stream.ended",reason}` 后关闭，节点通知结束用 1000，启动失败、节点断线或超时用 1011，客户端帧格式错误用 1003（超过消息上限由 WebSocket 层用 1009 拒绝）。关闭音频不保证挂断，挂断仍调用 `phone_hangup`。启动失败时先检查手机通话状态，避免重复接听。
- T508N（展锐 ums9620）的策略声明了 Telephony Rx 和 Telephony Tx（voice_tx）。远程模式不开免提，尽量隔离本机麦克风、降低听筒音量。策略声明不能证明实际可采集或注入，需设备端另行验证。

## 第三阶段 · AI 代接与跨端接听

音频适配参考 MIT 许可的 [pulpoff/gsm2sip](https://github.com/pulpoff/gsm2sip)。其公开适配涵盖高通、Exynos、联发科、Tensor 的部分机型。后续可按芯片补充探测、上下行读写、路由恢复和双向音频测试。

### 远程接听

T508N（Android 13、展锐 ums9620）由已配对的安卓节点负责接听和蜂窝音频，Brain 中转双向音频，不依赖 WebRTC 或 coturn。原有 phone_answer 仍是手机免提接听。远程流与电话短信插件开关联动，每个节点仅一路。以下是两端共同约定，客户端和 Brain 由各自实现。

- 客户端使用登录 cookie 连接 WebSocket `GET /api/nodes/:id/streams/phone/audio`，网关模式经 hub 转到对应用户的 Brain。第二个客户端返回 409 或 4409「流已被占用」。
- Brain 通过已有节点 WebSocket 发 `{type:"stream.start",streamId,pluginId:"phone",stream:"audio",codec:"pcmu/8000"}`。节点在响铃时调用 acceptRingingCall 并等待 OFFHOOK，或直接接管 OFFHOOK。先接听再启动音频，启动失败可能已接通，保留本机通话。返回 `{type:"stream.started",streamId,ok,error?,codec}`。接听后由 Brain 撤销各端来电通知，可注明接听设备。电话状态变化仍通过原有电话事件同步。
- 成功后 Brain 发客户端 `{type:"stream.ready",streamId,codec}`。G.711 μ-law、单声道、8000 Hz，每个二进制消息 20 ms（160 字节）；节点内部仍以 PCM16 采集和播放，在收发时编解码。客户端双向裸 μ-law，节点双向增加 0x53 和 36 字节 ASCII UUID 前缀。节点发下行、收上行。暂不协商 Opus。
- 客户端断开时 Brain 发 `{type:"stream.stop",streamId}`，仅停止音频。挂断仍用 phone_hangup。停止、挂断或错误时节点回 `{type:"stream.ended",streamId,reason}`，Brain 向客户端发 `{type:"stream.ended",reason}` 后关闭。节点连接丢失时本地立即清理，Brain 根据断线结束客户端，不跨会话续传。

#### Android 13 路由与权限

[模块安装和实测步骤](../../packages/android/magisk/README.md)。按 [AOSP 权限定义](https://android.googlesource.com/platform/frameworks/base/+/android-13.0.0_r1/core/res/AndroidManifest.xml)及 [AudioPolicyService 检查](https://android.googlesource.com/platform/frameworks/av/+/android-13.0.0_r1/services/audiopolicy/service/AudioPolicyInterfaceImpl.cpp)，普通 Telephony Rx 采集用 CAPTURE_AUDIO_OUTPUT、RECORD_AUDIO，Telephony Tx 用 MODIFY_PHONE_STATE。按部署约定同时列入 MODIFY_AUDIO_ROUTING（策略重路由场景使用），普通首选设备路径不单独要求它。未使用 CALL_REDIRECTION 标志，无需另授 CALL_AUDIO_INTERCEPTION。READ_PHONE_STATE 用于通话状态，ANSWER_PHONE_CALLS 用于接听，MODIFY_AUDIO_SETTINGS 用于本机音量和路由。运行时授权与 priv-app 白名单分开。

AudioRecord 顺序尝试 VOICE_DOWNLINK、VOICE_CALL（可能含本地上行和回声）、DEFAULT 指定 Telephony Rx。AudioTrack 用 VOICE_COMMUNICATION 和线性 PCM，首选 Telephony Tx（voice_tx），先写静音再校验实际路由，参见 [AudioPolicyManager](https://android.googlesource.com/platform/frameworks/av/+/android-13.0.0_r1/services/audiopolicy/managerdefault/AudioPolicyManager.cpp)。端口声明、初始化成功或读到非空缓冲都不能证明对端听得到，需真机回环确认。

本机优先听筒、降低通话音量，退出恢复。[setMicrophoneMute](https://developer.android.com/reference/android/media/AudioManager#setMicrophoneMute(boolean)) 控制全局麦克风静音，接口没有承诺独立保留 Tx 注入。展锐 HAL/基带的混音顺序待实测。默认关闭，可能混入环境音，私有文件开关可做对照测试。静音、全零 PCM、蓝牙、双卡和通话切换均需真机验证。

## 待定 · 第三方插件跨节点同步

考虑由服务器提供同账号、按插件隔离的实时事件与非实时增量同步接口。需先确定隐私边界与撤销删除、存储和带宽配额、滥用防护与循环转发限制。此阶段不开放通用接口。后续见 [ADR-0046](0046-plugin-host-capabilities.md) 的 `sync` 宿主能力。
