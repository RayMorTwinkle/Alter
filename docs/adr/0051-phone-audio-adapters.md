# ADR-0051 安卓电话音频适配器

- 状态：已接受，只有 T508N Android 13 有既往远程通话验证
- 日期：2026-12-18

## 背景

[远程接听](0047-realtime-media-webrtc.md)和 [AI 代接](0050-ai-answer.md)共享 CallAudio，需要隔离上下行。[本机录音](0044-phone-plugin.md)需要双方混音。芯片名不能证明 ROM 暴露了相应端口，也不能证明静音时仍可注入。

## 决策

电话包内的 AudioAdapters.select 接受 Build 快照，返回不可变 AudioAdapter，声明名称、验证范围、远端 Rx 顺序、本机录音候选、Tx 格式顺序和麦克风隔离策略。进程内共用一次选择。API 31 起优先看 SOC_MODEL，再看 SOC_MANUFACTURER、HARDWARE、BOARD、DEVICE。Google 只在 Tensor 标识或已知 Pixel 代号下匹配，三星整机品牌不推断 Exynos。型号 T508N、展锐和 API 33 同时命中才标记已验证。版本变化降为未验证。

每行左到右尝试。D 为 VOICE_DOWNLINK，R 为 DEFAULT 指定 Telephony Rx 且每帧核对路由。V 为语音通信单声道，M 为媒体立体声，均指定 Telephony Tx，先写静音验证。M 把单声道样点复制到左右声道。上层始终使用 48 kHz PCM16 单声道。

| 适配器 | Rx | Tx | 依据和限制 |
|---|---|---|---|
| Unisoc | D、R | V | 本仓库 ADR-0047。仅 T508N Android 13 保留远程可选静音，AI 必须静音 |
| Qualcomm | D、R | M、V | [gsm2sip DeviceProfile.kt](https://github.com/pulpoff/gsm2sip/blob/main/app/src/main/java/com/callagent/gateway/DeviceProfile.kt) 的 incall_music 立体声策略 |
| MediaTek | D、R | V、M | [gsm2sip MT6753](https://github.com/pulpoff/gsm2sip/blob/main/README.md) 的下行源。没有实现私有 modem 背景音播放器 |
| Exynos | D、R | V、M | [gsm2sip Galaxy A10 与 S10e](https://github.com/pulpoff/gsm2sip/blob/main/README.md) 的下行与语音路径。未驱动 CALLFWD 或 ABOX |
| Tensor | R、D | M、V | [gsm2sip Pixel 7](https://github.com/pulpoff/gsm2sip/blob/main/README.md) 的 incall playback。AoC 可能只返回零，未直接读 PCM |
| Generic | D、R | V | [Android AudioRouting](https://developer.android.com/reference/android/media/AudioRouting) |

除已验证组合外均要求麦克风静音回读，探测不通过时释放设备并恢复本次修改，禁止外放或普通麦克风兜底。沿用接听前权限和 Tx 枚举检查，接通后仍可能失败。沿用 AI 已接起后失败尝试挂断的规则。远端永不取 VOICE_CALL 或 VOICE_UPLINK。本机录音按 [BCR README](https://github.com/chenxiaolong/BCR#readme) 取 VOICE_CALL，未验证设备打开失败时可降为仅下行并在通知标明。只借鉴思路，未复制 [BCR](https://github.com/chenxiaolong/BCR/blob/master/LICENSE) 或 [gsm2sip](https://github.com/pulpoff/gsm2sip/blob/main/LICENSE) 代码。

沿用 GET /api/nodes 的 settings.groups，plugin.phone 组只读 phone.audioAdapter，titleSmall 为名称，state 为 ok 或 warn，detail 为本地化验证说明。插件清单 detail 同步说明。无需协议扩展。

## 备选方案

不按品牌写固定 tinymix、内核模块或全局 HAL 参数。不同 ROM 的控件、回读与恢复语义不同，误写可能影响后续通话。

## 后果

额外候选可能延长启动。路由命中、非空 PCM 和静音回读都无法证明真人可听或环境声隔离。验证标记不涵盖 AI、录音、所有固件或当前授权。

## 如何验证

单测覆盖 Build 冲突、版本边界、格式与设置。T508N 跑 DEBUG_RTC_LOOP 检查两组双向各 1000 窗口。其他开发者新增机型时记录型号、系统版本、SoC、实际路由、静音前后双方交替报数、环境声和退出恢复结果。任一泄音或单向无声都应撤销该组合的验证标记。

### 2026-12-18 回归记录

T508N 的 MODEL 为 T508N，DEVICE、BOARD 和 HARDWARE 均为 OT5，SOC_MANUFACTURER 为 Spreadtrum，SOC_MODEL 为 T157。debug APK 报告 Unisoc、verified=true。DEBUG_CALL_AUDIO 空闲探测 DOWNLINK、RX、Telephony Tx VOICE 初始化 3/3 成功。DEBUG_RTC_LOOP 常规和 55 ms 停顿组分别测 550、950 Hz 各 1000 个窗口，测量期 gaps、weak、jumps、underruns、drops、txDrops 全为 0。含建连的累计 host/client underruns 为 6/7，txDrops 为 68/49，口径见 ADR-0047。未拨号，未测试真实蜂窝注入、双向录音或 AI 静音隔离。
