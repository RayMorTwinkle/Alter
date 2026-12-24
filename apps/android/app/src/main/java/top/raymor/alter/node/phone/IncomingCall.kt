package top.raymor.alter.node.phone

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.telecom.TelecomManager
import android.telephony.TelephonyManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import top.raymor.alter.node.core.ToolOutput
import java.io.File
import java.util.concurrent.TimeUnit

internal interface CallDevice {
    val state: Int
    fun accept()
    fun speaker()
    val onSpeaker: Boolean
    fun release()
    fun silence()
    suspend fun volumeKey(stillRinging: suspend () -> Boolean): Boolean
}

@Suppress("DEPRECATION")
internal class AndroidCallDevice(app: Context) : CallDevice {
    private val phone = app.getSystemService(TelephonyManager::class.java)
    private val telecom = app.getSystemService(TelecomManager::class.java)
    private val audio = app.getSystemService(AudioManager::class.java)
    override val state get() = phone.callState
    override fun accept() = telecom.acceptRingingCall()
    override fun silence() = telecom.silenceRinger()
    override val onSpeaker get() = if (Build.VERSION.SDK_INT >= 31)
        audio.communicationDevice?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER else audio.isSpeakerphoneOn

    private var requested = false
    @Synchronized override fun speaker() {
        if (onSpeaker) return
        if (Build.VERSION.SDK_INT >= 31) {
            val device = audio.availableCommunicationDevices.first { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            check(audio.setCommunicationDevice(device))
        } else audio.isSpeakerphoneOn = true
        requested = true
    }
    @Synchronized override fun release() {
        if (!requested) return
        if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice() else audio.isSpeakerphoneOn = false
        requested = false
    }

    // Wait for su before checking the call again. A delayed authorization must never send a late key.
    override suspend fun volumeKey(stillRinging: suspend () -> Boolean): Boolean {
        val process = ProcessBuilder("su", "-c",
            """[ "$(id -u)" = 0 ] && echo ready && read go && exec /system/bin/input keyevent KEYCODE_VOLUME_DOWN""")
            .redirectError(File("/dev/null")).start()
        try {
            val reader = process.inputStream.bufferedReader()
            val ready = withTimeoutOrNull(2500) {
                while (!reader.ready() && process.isAlive) delay(50)
                reader.readLine() == "ready"
            }
            if (ready != true || !stillRinging()) return false
            process.outputStream.use { it.write("go\n".toByteArray()) }
            return process.waitFor(2, TimeUnit.SECONDS) && process.exitValue() == 0
        } finally {
            process.outputStream.close()
            process.inputStream.close()
            if (process.isAlive) process.destroyForcibly()
        }
    }
}

internal class IncomingCall(private val device: CallDevice) {
    private val absent = ToolOutput("状态：当前没有正在响铃的来电。", true)
    private val unsupported = ToolOutput("状态：系统不支持此操作或权限不足，请在手机上处理。", true)

    suspend fun run(answer: Boolean, current: suspend () -> Boolean, updated: suspend () -> Unit): ToolOutput {
        try {
            if (!current() || device.state != TelephonyManager.CALL_STATE_RINGING) return absent
            if (!answer) {
                try { device.silence() }
                catch (_: SecurityException) {
                    if (!device.volumeKey { current() && device.state == TelephonyManager.CALL_STATE_RINGING })
                        return ToolOutput("状态：系统不允许静音，root 按键未成功或来电已结束。", true)
                }
                if (!current() || device.state != TelephonyManager.CALL_STATE_RINGING) return absent
                updated()
                return ToolOutput("状态：已请求停止当前来电铃声，未挂断，仍可接听。")
            }
            device.accept()
            // acceptRingingCall returns void. Never route audio while still ringing.
            for (attempt in 1..30) {
                if (device.state != TelephonyManager.CALL_STATE_RINGING) break
                delay(100)
            }
            if (device.state != TelephonyManager.CALL_STATE_OFFHOOK)
                return ToolOutput("状态：未确认接通，系统可能不支持接听或来电已结束，请检查手机。", true)
            updated()
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { return unsupported }

        var confirmed = false
        try {
            if (device.state == TelephonyManager.CALL_STATE_OFFHOOK) {
                device.speaker()
                repeat(12) {
                    delay(100)
                    if (device.state != TelephonyManager.CALL_STATE_OFFHOOK) return ToolOutput("状态：通话已中断，未确认免提。", true)
                    if (device.onSpeaker) {
                        confirmed = true
                        return ToolOutput("状态：已在手机上接通并开启免提，声音在手机上。")
                    }
                }
            }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* The system dialer may own routing. */ }
        finally { if (!confirmed) runCatching { device.release() } }
        return ToolOutput("状态：已在手机上接通，但系统不支持或未确认开启免提，请在手机上检查音频路由。", true)
    }
}
