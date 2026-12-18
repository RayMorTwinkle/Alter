# ADR-0047 实时媒体走 WebRTC 点对点：Opus、Hub 发 TURN 凭据、各端一致

- 状态：已接受。音频路由已接入 [ADR-0051](0051-phone-audio-adapters.md)，其他机型未验证。
- 日期：2026-12-14
- 关联：[ADR-0044](0044-phone-plugin.md)、[ADR-0045](0045-architecture-convergence.md)、[ADR-0046](0046-plugin-host-capabilities.md)

## 背景

远程接听（#327、#328）的通话音频经服务器中转：节点 → Cloudflare → Hub → Brain → Hub → Cloudflare → 客户端，走 WebSocket（TCP），编码 μ-law 8 kHz。实测能通，但有两个问题：

1. **延迟 0.5～1 秒，仍然卡顿。** 远程控制软件能做到几十毫秒，音频流量比视频小得多，没有理由更慢。慢在链路：TCP 丢包重传会阻塞后面所有帧；每一跳 Cloudflare 都加时延；SM 回源带宽约 100 KB/s；为了抗抖动又加了 120～600 ms 的缓冲。
2. **各端不一致。** 只有网页和桌面能看到来电卡片、能接听。安卓应用只弹一条没有按钮的普通通知，平板收不到可操作的来电，也没法接听。要求是：一个端有电话，其他所有端都能收到、都能接听。

## 决策

### 零、不自己造：用现成的 WebRTC

打洞、中继、编码、抖动缓冲、回声消除都用现成实现，Alter 只写信令和「把通话音频接进去」这两小块：

| 部分 | 用什么 |
|---|---|
| 网页、桌面（Electron） | 浏览器自带的 `RTCPeerConnection` |
| 安卓 | libwebrtc 预编译包 `io.github.webrtc-sdk:android`（LiveKit 维护，flutter-webrtc 等也用它） |
| 打洞与中继 | Cloudflare Realtime TURN（STUN + TURN） |
| 参考实现 | 自己的 RayRemote：WebRTC + Cloudflare TURN 凭据缓存、信令与重连，已在用 |

一对一通话不需要 SFU（LiveKit、mediasoup 这类多方转发服务器），点对点即可。

### 一、媒体流走 WebRTC，Brain 只做信令

- ADR-0046 的 `stream` 宿主能力改为 WebRTC：节点和客户端之间直接建立点对点连接（UDP），打不通时经 TURN 中继。音频用 Opus，由 WebRTC 自带抖动缓冲、丢包补偿和静音不发包（DTX）。
- 现有的二进制中转（`0x53` 帧、`pcmu/8000`、网页 AudioWorklet 收发、安卓的中转收发）在 WebRTC 通路验证通过后同一个 PR 删除，不保留两套。以后真有非媒体的实时数据，用 WebRTC DataChannel。
- 节点清单里流的声明改为 `{ id, kind: "audio", direction }`，去掉 `codec` 和 `frameBytes`。

### 二、信令复用流路由

- 客户端仍然连 `/api/nodes/:id/streams/:plugin/:stream`，这条 WebSocket 只传信令：客户端先发带 iceServers 的 `stream.start`，紧接着发 offer 和候选。Brain 在节点启动期间按序暂存一个 offer 和最多 128 个候选，节点确认后发 `stream.ready` 并按序转发；启动失败则丢弃。这样客户端收集 ICE 与节点接听、路由校验可以并行，节点仍在就绪后才处理信令。双方通过 `rtc.signal` 的 signal 字段传递 offer（客户端）、answer（节点）和 candidate（可为 null），节点侧消息另带 streamId，逐个交换候选地址（trickle ICE），结束用现有的 `stream.ended`。
- Brain 原样转发信令，校验来源、方向和「每个节点每个流同时一个客户端」，不碰媒体。

### 三、Hub 发 TURN 凭据

- Hub 是多用户的服务端本体（网关、中转、模型套餐、Brain 远程控制），TURN 凭据由它发：新增 `GET /gateway/rtc/ice-servers`，登录用户及其已配对节点可用，用 Cloudflare Realtime TURN 的 API 生成短期凭据并缓存。配置是 `ALTER_TURN_KEY_ID`、`ALTER_TURN_API_TOKEN`，只在 Hub 进程里。
- 客户端取到 ICE 服务器后放进开流请求，Brain 随 `stream.start` 转给节点。Brain 和节点都不接触 TURN 的 API 密钥。
- 没有 Hub 的自部署 Brain 只用公共 STUN（`stun:stun.cloudflare.com:3478`），同一局域网或可打洞的网络仍然能直连。

### 四、安卓用 libwebrtc，同时当流的主机和客户端

- 安卓应用引入 libwebrtc。电话插件在 T508N 上是流的主机：通话下行（`VOICE_DOWNLINK`）作为 WebRTC 的音频输入，收到的声音写进 Telephony Tx。具体接法（替换采集缓冲、取播放数据自己写 AudioTrack，或自定义音频设备）先做原型在真机上验证。
- 安卓应用也是客户端：平板等设备用自己的麦克风和扬声器加入流。

### 五、各端按声明渲染实时通知

- 网页、桌面和安卓都按 ADR-0045 的声明渲染实时通知和动作，不为电话写特例。
- 安卓：实时通知用高优先级通知并带声明的动作按钮；`invoke` 动作经通用插件 RPC 执行；`stream` 动作打开应用内的通话界面并加入。通知结束、过期或被别的端处理时各端同步收起。

### 六、目标

- 同一网络内点对点：单向延迟 < 150 ms；经 TURN：< 300 ms。
- 用 WebRTC 统计（`getStats` 的往返时延、抖动、丢包、候选类型）量化，不靠主观判断。

## 备选方案

- **继续中转，只换 Opus**：字节数再降一半，但 TCP 的队头阻塞和多跳 Cloudflare 的时延还在，到不了几十毫秒。
- **只用 STUN**：同一局域网、普通家用 NAT 可以打洞，校园网、手机流量常见的对称 NAT 打不通。所以 STUN 只是 ICE 的第一档，打不通时自动退到 Cloudflare TURN 中继。
- **iroh / FastP2P 这类通用 P2P 库**（ADR-0033、ADR-0037 为 Brain 与节点之间的连接预留的方向）：解决的是「任意两端之间的可靠数据通道」，用 QUIC 打洞加中继。浏览器里没法直连（只能走中继），也不带音频编码和抖动缓冲。实时音视频仍用 WebRTC；Brain 与节点的控制连接以后照 ADR-0037 换成 P2P 时再用它们，两者不冲突。
- **EasyTier 等虚拟组网**：要求每台设备都装客户端，安卓上要占用唯一的 VPN 位置（和代理软件冲突），浏览器无法加入，适合自己的设备、不适合作为产品功能。设备已经在 EasyTier 里时，WebRTC 会把虚拟网卡地址当作本地候选自动用上，不需要额外适配。
- **自建 TURN（coturn）**：多一个要维护的服务；Cloudflare TURN 每月 1 TB 流量足够。
- **安卓只当主机，接听只在网页和桌面**：不满足「所有端都能接」。

## 后果

- 通话延迟由网络直接决定，大多数情况下不经过 SM 和 Cloudflare 回源。
- 安卓包体积增加约 10 MB（libwebrtc 原生库）。
- 中转代码整套删除，流协议变成纯信令，Brain 不再承担媒体带宽。
- 新风险：校园网等对称 NAT 打不通时依赖 TURN；TURN 凭据接口要防滥用（只给登录用户及其已配对节点，按用户限频）。

## 如何验证

- T508N 来电时，网页、桌面、平板都弹出带按钮的来电通知；在任一端接听，双方都能听到。
- 通话中记录 `getStats`：候选类型、往返时延、抖动、丢包，写进私有仓库的 metrics。
- 若经 TURN 的单向延迟长期 > 300 ms，或打洞成功率很低，重新评估部署位置或中继方案。

### 安卓接法

检查 Maven Central 的 `io.github.webrtc-sdk:android:150.7871.10` AAR（`classes.jar`，`javap -p -c`）。`JavaAudioDeviceModule` 支持指定采集源和首选输入，但没有对应的输出设备选择或实际路由查询。播放线程先处理 speakerMute，再写系统 AudioTrack，最后才回调 PlaybackSamplesReadyCallback，静音后该回调只剩零。直接用它可能在手机本地放出远端声音。

主机的 ADM 用 `setAudioRecordEnabled(false)` 关闭内部录音，每次 `setAudioBufferCallback` 需要 10 ms 的 PCM。没有阻塞读取时线程会连续回调（WebRtcAudioRecord$AudioRecordThread 字节码 656 → 741 → 787 → 888 → 103）。只采集 VOICE_DOWNLINK 或实际路由为 Telephony Rx 的输入，不用可能混入本机上行的 VOICE_CALL。默认播放静音以保留解码时钟，远端 AudioTrack 挂 `AudioTrackSink` 在播放静音前取 PCM。客户端用 VOICE_COMMUNICATION 和回声消除。双方用音频收发器选择 Opus。真机合成音回环只能证明编解码和回调链，蜂窝路由仍需真人通话验证。

2026-12-14 在 T508N 上跑 DEBUG_RTC_LOOP。未限速时两端采集回调每秒 9482 / 9722 次，解码 sink 已收到 405 / 388 次回调，但双向目标音均为 0/150。限速后每秒 99～100 次，同一进程连续五轮，主机发 1 kHz 检出 145～148/150，客户端发 500 Hz 检出 144～147/150。连接后预热 500 ms，从首次入队到对端 20 ms 帧目标频率幅值超过 1000，两个方向延迟中位数分别为 79 / 91 ms。每轮从入队开始统计 150 帧，包含起音等待时间，不代表网络丢包率；不包含蜂窝硬件和公网链路。

#### #330 后的连续性修正

真人通话报告持续音断续。旧的 ADM 单调定时器每 10 ms 非阻塞取帧，遇到迟到的录音立即补零，积压超过两个 20 ms 包又会丢旧包。Tx 每 20 ms 也独立取包补零。旧回环只看每包是否有目标音，半包静音也可能通过。改为：

- 由 AudioRecord 决定发送速度。每个 20 ms 录音包拆为两个 10 ms 帧，ADM 等待下一帧，最多等 90 ms（涵盖 20 ms 周期、前一包早到 8 ms 和一次 55 ms 调度暂停），超时才补零。队列上限 8 帧，满时淘汰最旧帧，限制连接建立或线程停顿后的积压，不预填固定延迟。
- 主机录音、ADM 输入和 Tx 均为 48 kHz 单声道 PCM16。8 kHz 接口无法保留 4 kHz 以上频带，旧的六点平均再抽取也不能充分滤除带外信号。设备采样率转换交给 Android，不能据此推断蜂窝侧实际带宽。
- Opus sink 交给有界队列，写线程有数据就写，靠 AudioTrack 可写空间提供背压，避免在 WebRTC 播放线程阻塞或另起定时器。保留 Tx 路由检查、写入超时与取消。每 5 秒记录累计计数和当前设备，区分录音饥饿、积压丢帧和 Tx 欠载。

验证用 T508N 的 `DEBUG_RTC_LOOP`。主机发 950 Hz，客户端发 550 Hz，每包 20 ms，按绝对时间加固定种子的 ±8 ms 抖动。第二组每秒把一包改为迟到 55 ms，随后补齐。每组预热 1 秒，再看 1,000 个 10 ms 窗口。验收目标是双向近静音（PCM16 RMS < 300）为零；同时记录目标音幅值 ≤ 1000 的窗口和相邻强音窗口相位偏差 > 60° 的次数。整周期丢失可能不改变相位，需结合队列计数。分方向的计数仅统计测量期，totals 还包括连接期间无生产者、无消费者时的补零和溢出。

旧版仅改测量，连续两轮常规抖动均无近静音，压力组每轮两个方向各 30/1,000 个近静音窗口。两组相位跳变均为零。不能把普通抖动单独认定为真人通话卡顿的原因。

新版最终构建连续两轮，两组双向各 1,000 窗口的近静音、弱音、相位跳变、补零和两侧丢帧均为零。加测量期计数前的两轮也无近静音，其中一轮压力组 550 Hz 有 2 次相位跳变，原因未定位。旧六点平均算法的独立数值验证：48 kHz 采样的 6 kHz 正弦（峰值 6000，100 ms）抽取后在 2 kHz 出现约 1848 的幅值。T508N 枚举的 Telephony Rx 支持 48 kHz，DOWNLINK、RX 和指定 Tx 的 AudioTrack 都能初始化。回环只测到播放队列，未拨号，未验证实际通话路由、Tx 写入和主观音质。
