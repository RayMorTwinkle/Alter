package top.raymor.alter.node.hit

import android.os.SystemClock
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import top.raymor.alter.node.core.*

internal class HitWake(private val system: KeepAlive) {
    private val waking = Mutex()
    private val hitWakeBackoff = ReconnectBackoff(initial = 60_000, max = 900_000)
    private var nextWake = 0L
    private var lastWake = -60_000L
    private var lastResult: String? = null

    suspend fun hitConnected() = waking.withLock {
        hitWakeBackoff.reset()
        nextWake = 0L
    }

    suspend fun wakeHit(urgent: Boolean = false): String? = withContext(Dispatchers.IO) {
        waking.withLock {
            val pkg = HitWire.HIT
            if (HitConnection.state.value.bridge != null) return@withLock "running"
            val now = SystemClock.elapsedRealtime()
            if (now - lastWake < 25_000 || (!urgent && now < nextWake)) return@withLock lastResult
            if (!system.installed(pkg)) return@withLock "未安装"
            lastWake = now
            nextWake = now + hitWakeBackoff.take()
            lastResult = wake(pkg)
            lastResult
        }
    }

    private fun wake(pkg: String): String? {
        if (!system.available()) return "无 root，请手动打开"
        fun running(): Boolean = system.shell("pidof $pkg").output.trim().matches(Regex("\\d+(\\s+\\d+)*"))
        if (running()) return "running"
        // ImService belongs to :push. Resolving the read-only provider separately starts the main process.
        system.shell("am startservice --user ${system.user} -n $pkg/com.huawei.push.ImService")
        if (!running()) system.shell("content query --user ${system.user} --uri content://$pkg.provider.MessageProvider --projection _id --where 1=0")
        if (!running()) system.shell("am startservice --user ${system.user} -n $pkg/com.huawei.hwespace.module.media.ui.VoipNotificationService")
        return if (running()) "已后台启动主进程" else "系统未确认主进程启动"
    }
}
