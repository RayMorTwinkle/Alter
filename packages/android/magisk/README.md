# Alter Node 通话音频模块

目标为 Android 13 的 T508N。仅在可信设备安装自己签名的 APK。debug 版可调试，适合验证，长期部署请使用自己的稳定签名。模块不改 vendor 策略，不关闭 SELinux 或权限白名单检查。

## 打包和安装

在 packages/android 下运行

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew testDebugUnitTest assembleDebug
./gradlew --stop
./magisk/pack.sh
```

脚本默认使用 build-tools 36.0.0，可用 BUILD_TOOLS 指定工具目录，也可传入已签名 APK 路径作为第一个参数。输出 app/build/outputs/alter-node-magisk.zip，供 Magisk App 的「从本地安装」使用。安装前备份节点配置，确认现有安装与模块 APK 签名一致、版本兼容。已有更新包可能覆盖模块 APK，须确认实际运行版本声明了同样的权限。安装后重启，确认系统扫描到 /system/priv-app/AlterNode/AlterNode.apk 和同分区的 /system/etc/permissions/privapp-permissions-top.raymor.alter.node.xml。

启用电话短信插件，在系统应用权限中允许麦克风、电话和接听来电。麦克风单独授权，缺失不影响原有短信功能。Android 13 的麦克风前台服务仍受后台启动、麦克风隐私开关和 AppOps 限制，建议在解锁后从可见的节点界面启动服务进行首测。开机自启时需另测是否被系统静音。

## 验证（由设备操作者执行）

解锁后在设备 **root shell** 运行，服务不对普通外部应用导出。只在 debug 版有效。

```sh
p=top.raymor.alter.node
am start-foreground-service -n "$p/.core.NodeService" -a "$p.DEBUG_CALL_AUDIO"
logcat -s AlterCallAudio
```

应用已启动时，可独立执行 `am start-foreground-service --user 0 -n "$p/.core.NodeService" -a "$p.DEBUG_RTC_LOOP"`。无需电话，两个 WebRTC 端点在进程内互发合成音。查看 AlterCallAudio 的 good（双向各至少 140/150）、onsetMs（未检出为 -1）和 captureHz（约 100）。

先看权限、输入输出设备、下行和 Telephony Rx 两种录音初始化和 Tx 首选设备设置。空闲时端口可能不可用，初始化成功也不能证明真实路由。仅在双方同意的测试通话中执行下列命令，会向对方播放 2 秒 1 kHz 音，并在私有 files/call-downlink.pcm 覆盖写入 5 秒下行（80000 字节，s16le、8 kHz、单声道）。测试后删除录音。确认日志显示本次保存成功，核对对方听感、录音内容及本机是否泄音。

```sh
am start-foreground-service -n "$p/.core.NodeService" -a "$p.DEBUG_CALL_AUDIO_LOOP"
```

默认不主动全局静音，本机说话可能传给对方。以应用 UID 在私有 files 目录创建空文件 call-audio-mute 开启尝试，删除即关闭，下次开流生效。debug 版在普通设备 shell 可用 `run-as top.raymor.alter.node touch files/call-audio-mute` 和 `run-as top.raymor.alter.node rm -f files/call-audio-mute`。分别回环测试两种配置，同时在手机附近说话，确认提示音仍在、环境声消失且下行正常后才建议启用。系统已静音时不会主动解除。进程异常被杀后检查系统音量与静音状态。

## 升级与回滚

保留模块并重启生效后，可用 `adb install -r 同签名.apk` 安装同签名且版本号不降低的更新。系统基包维持 priv-app 身份，更新包仍需声明权限。新增特权权限时同步更新模块基包和白名单并重启。每次用自检复核实际授权，尤其是换 ROM 或更新系统后。

仅退回基包可在系统应用详情中卸载更新，可能清除数据。完整回滚先备份、停止远程音频并撤销麦克风授权，在 Magisk 禁用或移除模块并重启。若仍有普通用户安装包，按需保留或卸载。若无法开机，通过恢复环境在 /data/adb/modules/alter_node/ 下创建 disable 文件后重启，检查权限 XML 和签名再启用。
