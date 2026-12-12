# ADR-0044 安卓节点「电话短信」插件

- 状态为第一阶段已接受，真机验收待做。第二、三阶段为设计方向。
- 日期为 2026-12-12。关联 [ADR-0035](0035-plugins-by-placement-and-registration.md)、[ADR-0041](0041-android-node.md)、[ADR-0042](0042-node-settings.md)。

## 第一阶段

每台安卓设备在「设置 → 本机」单独开启 `phone`，默认关闭。节点通过插件清单声明能力。权限申请和 root 修复只能由本机发起。正常申请 READ_SMS、RECEIVE_SMS、SEND_SMS、READ_CALL_LOG、READ_PHONE_STATE、READ_CONTACTS、ANSWER_PHONE_CALLS。已获 root 授权的设备可尝试用 su 执行 pm grant。安装器白名单、系统角色和厂商策略仍可能限制访问。插件列出实际缺失项，各工具独立检查所需权限。

- `phone_sms` 和 `phone_calls` 只读系统记录，时间倒序，支持关键词、号码、时间区间和翻页。短信支持分类。广告留在系统短信库。
- `phone_send_sms` 和 `phone_hangup` 是不可逆操作，Brain 每次单独请求用户审批。发送回执只确认提交，未知结果不自动重试。挂断用 [TelecomManager.endCall](https://developer.android.com/reference/android/telecom/TelecomManager#endCall())，API 29 已弃用，可能被系统拒绝。响铃时可拒接，通话中可挂断。
- 网页接口为 `GET /api/nodes/:id/phone/sms` 和 `GET /api/nodes/:id/phone/calls`。参数为 number、query、since（含）、before（不含）、cursor、limit（默认 30，上限 100），时间为 Unix 毫秒。短信另有 category，值为 verification、marketing 或 other。返回 `{status, message, items, nextCursor?}`。详见 [协议类型](../../packages/node-protocol/src/phone.ts)。在线实时调用指定设备，离线返回 409。网页列表不写本地请求缓存，Brain 不镜像全量记录。

## 分流和通知

启用时从系统库当前最大 ID 起步。短信广播和内容观察器触发增量读取，SQLite 同事务保存游标和待发条目。按配对隔离，通过节点 outbox、序号确认和 Brain 条目去重恢复断线。短信先识别验证码，再看退订、营销词等，106 号段需结合内容判断。验证码只发送号码或联系人摘要与提取的码。普通短信进入 phone-messages 分诊。

PHONE_STATE 广播立即触发推送，重复广播补齐号码时复用同一响铃 ID。接听、挂断或回到空闲时更新原通知，原生端撤销。只在系统通话记录标记 missed 时另发未接通知并送分诊。停用信息源只停止分诊，插件开关控制整个采集。断线后过期的响铃和验证码不补响。

Brain 将直接通知写入本账号的通知中心。网页走既有 SSE，Electron 主进程用同一登录会话订阅精简 SSE（关闭窗口后托盘仍可接收），安卓通过已认证节点 WebSocket 声明 notifications.sync 并按 ID 同步系统通知。直接通知不转发飞书，也不写入主会话的已推送摘要。验证码会保存在 Alter 通知历史中。平台通知权限和系统勿扰设置影响弹出效果。

## 第二阶段 · 录音、转写和总结

参考 [BCR](https://github.com/chenxiaolong/BCR)，针对 root、系统级权限和 ROM 验证双向录音。独立开关，明确录音提示、保留期限、转写位置和删除策略。用真实通话检查上下行缺失、蓝牙、双卡和通话中断后文件完整性，再接入转写和总结。

## 第三阶段 · AI 代接与跨端接听

难点是将远端或 AI 的音频注入蜂窝通话上行。按芯片与设备配置实现音频适配层，统一接口包含 probe、open、readDownlink、writeUplink、close。贡献者可独立补充机型配置、路由恢复和双向音频测试。探测失败保留本机接听。

借鉴 MIT 许可的 [pulpoff/gsm2sip](https://github.com/pulpoff/gsm2sip)。其公开适配涵盖高通、Exynos、联发科、Tensor 的部分机型，展锐 ums9620 需实测。先让远端振铃，远端确认接听并准备好音频后才接通蜂窝侧。主叫取消、远端超时或本机先接时同步取消其他端。

## 待定 · 第三方插件跨节点同步

考虑由服务器提供同账号、按插件隔离的实时事件与非实时增量同步接口。需先确定隐私边界与撤销删除、存储和带宽配额、滥用防护与循环转发限制。此阶段不开放通用接口。
