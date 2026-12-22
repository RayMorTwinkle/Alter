package top.raymor.alter.node.core

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.Operation
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import top.raymor.alter.node.BuildConfig
import top.raymor.alter.node.hit.BinderHit
import top.raymor.alter.node.hit.HitConnection
import top.raymor.alter.node.hit.HitFailure
import java.io.File
import java.util.concurrent.TimeUnit

class NodeService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var controller: Controller? = null
    private var waitingForUnlock = false
    private val notifications get() = getSystemService(NotificationManager::class.java)
    private val unlock = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) { startWhenUnlocked() }
    }

    override fun onCreate() {
        super.onCreate()
        val preference = if (Node.unlocked(this)) Node.runtime(this).state.value.locale else null
        val s = SettingsText(preference = preference)
        val title = s.text("Alter 节点", "Alter 節點")
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_LOW))
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(title, s.text("等待解锁或连接服务器", "等待解鎖或連接伺服器")),
            when {
                Build.VERSION.SDK_INT >= 34 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                Build.VERSION.SDK_INT >= 30 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                else -> 0
            })
        running = true
        if (!Node.unlocked(this)) {
            ContextCompat.registerReceiver(this, unlock, IntentFilter(Intent.ACTION_USER_UNLOCKED), ContextCompat.RECEIVER_NOT_EXPORTED)
            waitingForUnlock = true
        }
        startWhenUnlocked()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startWhenUnlocked()
        if (BuildConfig.DEBUG && Node.unlocked(this))
            top.raymor.alter.node.phone.debugCallAudio(applicationContext, scope, intent)
        if (BuildConfig.DEBUG && intent?.action == "$packageName.DEBUG_HIT_DOWNLOAD") {
            intent.getStringExtra("ref")?.let { ref ->
                scope.launch(Dispatchers.IO) { debugHitDownload(ref) }
            }
        }
        return START_STICKY
    }

    // The service is non-exported. Invoke the debug action locally with adb as root.
    private suspend fun debugHitDownload(ref: String) {
        val link = HitConnection.state.value
        val bridge = link.bridge
        val readiness = link.readiness
        if (bridge == null || readiness == null) {
            Log.i("AlterHitDebug", "download result=BRIDGE_UNAVAILABLE")
            return
        }
        val started = SystemClock.elapsedRealtime()
        val result = try {
            withTimeout(107_000) {
                val target = File.createTempFile("hit-debug-", ".bin", cacheDir)
                try {
                    val reply = BinderHit(bridge, started + 105_000, readiness).download(ref, target)
                    val size = target.length()
                    if (reply.optLong("size", -1) == size) "OK bytes=$size" else "SIZE_MISMATCH"
                } finally {
                    target.delete()
                }
            }
        } catch (e: HitFailure) {
            e.code
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            "TIMEOUT"
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            e.javaClass.simpleName
        }
        Log.i("AlterHitDebug", "download result=$result elapsedMs=${SystemClock.elapsedRealtime() - started}")
    }

    private fun startWhenUnlocked() {
        if (controller != null || !Node.unlocked(this)) return
        val node = Node.runtime(this)
        controller = node
        node.start()
        NodeWatchdog.schedule(this)
        scope.launch {
            var channelTitle: String? = null
            node.state.collect { state ->
                val s = SettingsText(preference = state.locale)
                val title = s.text("Alter 节点", "Alter 節點")
                if (channelTitle != title) {
                    notifications.createNotificationChannel(NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_LOW))
                    channelTitle = title
                }
                val line = when {
                    !state.paired -> s.text("等待配对", "等待配對")
                    state.lastError != null -> state.lastError
                    state.connection == Connection.Online -> s.text("已连接服务器", "已連接伺服器")
                    state.connection == Connection.Connecting -> s.text("正在连接服务器", "正在連接伺服器")
                    else -> s.text("节点离线", "節點離線")
                }
                notifications.notify(NOTIFICATION_ID, notification(title, line))
            }
        }
    }

    private fun notification(title: String, line: String): Notification {
        val builder = Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle(title).setContentText(line).setOngoing(true).setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        packageManager.getLaunchIntentForPackage(packageName)?.let { intent ->
            builder.setContentIntent(PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE))
        }
        return builder.build()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        running = false
        if (waitingForUnlock) unregisterReceiver(unlock)
        controller?.stop()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        const val CHANNEL = "alter_node"
        private const val NOTIFICATION_ID = 41
        @Volatile internal var running: Boolean = false
            private set
    }
}

class NodeBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_LOCKED_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> Unit
            else -> return
        }
        Node.start(context)
        if (Node.unlocked(context)) {
            val enqueued = NodeWatchdog.schedule(context)
            val pending = goAsync()
            enqueued.result.addListener({ pending.finish() }, ContextCompat.getMainExecutor(context))
        }
    }
}

class NodeWatchdog(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        if (!Node.unlocked(applicationContext)) return Result.retry()
        if (!NodeService.running && !Node.start(applicationContext) && !KeepAlive(applicationContext).wakeNode()) return Result.retry()
        Node.runtime(applicationContext).watchdog()
        return Result.success()
    }

    companion object {
        internal fun schedule(context: Context): Operation {
            // WorkManager's minimum repeat interval is 15 minutes. Keep recovery runnable offline.
            val job = PeriodicWorkRequestBuilder<NodeWatchdog>(15, TimeUnit.MINUTES).build()
            return WorkManager.getInstance(context).enqueueUniquePeriodicWork("alter-node-watchdog", ExistingPeriodicWorkPolicy.KEEP, job)
        }
    }
}
