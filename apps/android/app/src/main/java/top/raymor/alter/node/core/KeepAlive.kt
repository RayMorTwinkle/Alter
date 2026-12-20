package top.raymor.alter.node.core

import android.Manifest
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import top.raymor.alter.node.hit.HitConnection
import top.raymor.alter.node.hit.HitWire
import java.io.File
import java.util.concurrent.TimeUnit

private val limitKeys = setOf("doze", "RUN_ANY_IN_BACKGROUND", "RUN_IN_BACKGROUND", "bucket", "battery")

internal fun keepAliveLimitChecks(app: String, checks: List<KeepAliveCheck>): List<KeepAliveCheck> =
    checks.filter { it.id.substringBefore('.') == app && it.id.substringAfter('.') in limitKeys }

internal class KeepAlive(private val context: Context) {
    private val user = android.os.Process.myUserHandle().hashCode()
    private val packages = linkedMapOf("node" to context.packageName, "hit" to HitWire.HIT)
    private val operations = listOf("RUN_ANY_IN_BACKGROUND", "RUN_IN_BACKGROUND")
    private val waking = Mutex()
    private val hitWakeBackoff = ReconnectBackoff(initial = 60_000, max = 900_000)
    private var nextWake = 0L
    private var lastWake = -60_000L
    private var lastResult: String? = null

    private data class ShellResult(val code: Int, val output: String) {
        val ok get() = code == 0 && !output.contains("Error:", true) && !output.contains("Exception", true)
    }

    private fun shell(command: String): ShellResult {
        var process: Process? = null
        val output = runCatching { File.createTempFile("shell-", ".txt", context.cacheDir) }.getOrNull()
            ?: return ShellResult(-1, "")
        return try {
            process = ProcessBuilder("su", "-c", command).redirectErrorStream(true).redirectOutput(output).start()
            if (!process.waitFor(5, TimeUnit.SECONDS)) ShellResult(-1, "")
            else ShellResult(process.exitValue(), output.inputStream().bufferedReader().use { it.readText().take(64_000) })
        } catch (_: Exception) { ShellResult(-1, "") }
        finally {
            process?.let { if (it.isAlive) it.destroyForcibly() }
            output.delete()
        }
    }

    private fun available() = shell("id -u").let { it.ok && it.output.trim() == "0" }

    private fun installed(pkg: String): Boolean = runCatching { context.packageManager.getPackageUid(pkg, 0) }.isSuccess

    suspend fun checks(): List<KeepAliveCheck> = withContext(Dispatchers.IO) {
        val root = available()
        val identity = if (root) "KernelSU 已授权" else "节点当前无法经 su 获取 root"
        val list = mutableListOf(KeepAliveCheck("root", "Root 权限", root, identity, "none"))
        val power = context.getSystemService(PowerManager::class.java)
        val whitelist = if (root) shell("dumpsys deviceidle whitelist") else null
        for ((key, pkg) in packages) {
            val label = if (key == "node") "Alter" else "哈工大"
            if (!installed(pkg)) {
                list += KeepAliveCheck("$key.installed", "$label 已安装", false, "当前 Android 用户下未找到 $pkg", "none")
                continue
            }
            val allowed = whitelist?.output?.lineSequence()?.any {
                it.substringAfter(',').substringBefore(',') == pkg
            } ?: false
            list += KeepAliveCheck("$key.doze", "$label Doze 白名单", allowed || power.isIgnoringBatteryOptimizations(pkg),
                null, if (root) "auto" else "settings")
            for (op in operations) {
                val result = if (root) shell("cmd appops get --user $user $pkg $op") else null
                val ok = result?.ok == true && Regex("(?m)^$op:\\s*allow(?:\\b|;)").containsMatchIn(result.output)
                list += KeepAliveCheck("$key.$op", "$label $op", ok, if (root) null else "需要 root 读取和修改此 AppOp",
                    if (root) "auto" else "none")
            }
            val bucket = if (root) shell("am get-standby-bucket --user $user $pkg") else null
            val active = bucket?.ok == true && bucket.output.trim().lineSequence().last().trim() in setOf("5", "10", "exempted", "EXEMPTED", "active", "ACTIVE")
            list += KeepAliveCheck("$key.bucket", "$label 待机分组", active, if (root) null else "需要 root 查询和修改待机分组",
                if (root) "auto" else "none")
            val notificationPermission = Build.VERSION.SDK_INT < 33 ||
                context.packageManager.checkPermission(Manifest.permission.POST_NOTIFICATIONS, pkg) == PackageManager.PERMISSION_GRANTED
            val notifications = if (key == "node") context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()
                else notificationPermission && (!root || !Regex("(?m)^POST_NOTIFICATION:\\s*(ignore|deny|errored)\\b")
                    .containsMatchIn(shell("cmd appops get --user $user $pkg POST_NOTIFICATION").output))
            list += KeepAliveCheck("$key.notifications", "$label 通知权限", notifications, null, "settings")
            list += KeepAliveCheck("$key.battery", "$label 忽略电池优化", power.isIgnoringBatteryOptimizations(pkg),
                null, if (root) "auto" else "settings")
            if (Build.MANUFACTURER.equals("vivo", true) || Build.BRAND.equals("iQOO", true)) {
                list += KeepAliveCheck("$key.vivo_background", "$label vivo 后台高耗电", false,
                    "系统没有公开查询接口，请在 vivo 设置手动确认", "settings")
                list += KeepAliveCheck("$key.vivo_autostart", "$label vivo 自启动", false,
                    "系统没有公开查询接口，请在 vivo 设置手动确认", "settings")
            }
        }
        list
    }

    suspend fun fix(id: String): String? = withContext(Dispatchers.IO) {
        if (id == "all") {
            if (!available()) return@withContext Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS
            val failed = packages.filterValues(::installed).flatMap { (key, pkg) ->
                (listOf("doze", "bucket") + operations).filterNot { apply(pkg, it) }.map { "$key.$it" }
            }
            return@withContext if (failed.isEmpty()) null else "修复失败：${failed.joinToString("、")}"
        }
        val pkg = packages[id.substringBefore('.')] ?: return@withContext null
        val check = id.substringAfter('.', "")
        when (check) {
            "notifications" -> Settings.ACTION_APP_NOTIFICATION_SETTINGS
            "vivo_background", "vivo_autostart" -> {
                // vivo's pages need a vivo signature permission; a root shell can open them directly.
                val opened = available() && vivoPages(check).any { shell("am start --user $user -n ${it.flattenToShortString()}").ok }
                if (opened) null else Settings.ACTION_APPLICATION_DETAILS_SETTINGS
            }
            "doze", "battery", "bucket", in operations -> {
                if (available() && installed(pkg) && apply(pkg, check)) null
                else if (check == "doze" || check == "battery") Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS
                else Settings.ACTION_APPLICATION_DETAILS_SETTINGS
            }
            else -> null
        }
    }

    private fun apply(pkg: String, item: String): Boolean = when (item) {
        "battery", "doze" -> shell("dumpsys deviceidle whitelist +$pkg").ok &&
            context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(pkg)
        "bucket" -> shell("am set-standby-bucket --user $user $pkg active").ok
        in operations -> shell("cmd appops set --user $user $pkg $item allow").ok
        else -> false
    }

    suspend fun fixAppLimits(app: String, checks: List<KeepAliveCheck>): Boolean = withContext(Dispatchers.IO) {
        val pkg = packages.getValue(app)
        if (!available() || !installed(pkg)) return@withContext false
        keepAliveLimitChecks(app, checks).filterNot { it.ok }.map { it.id.substringAfter('.') }
            .map { if (it == "battery") "doze" else it }.distinct()
            .map { apply(pkg, it) }.all { it }
    }

    private fun vivoPages(check: String): List<ComponentName> = if (check == "vivo_autostart") listOf(
        ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
        ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
    ) else listOf(
        ComponentName("com.iqoo.powersaving", "com.iqoo.powersaving.BackgroundHighUsageActivity"),
        ComponentName("com.vivo.abe", "com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity"),
    ).filter { runCatching { context.packageManager.getPackageInfo(it.packageName, 0) }.isSuccess }

    fun settings(id: String): Intent? {
        if (id == "all") return Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val pkg = packages[id.substringBefore('.')] ?: return null
        val intent = when (id.substringAfter('.')) {
            "limits" -> appDetails(pkg)
            "notifications" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
            "doze", "battery" -> Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            "vivo_background", "vivo_autostart" -> {
                vivoPages(id.substringAfter('.')).map { Intent().setComponent(it) }.firstOrNull { it.resolveActivity(context.packageManager) != null }
                    ?: appDetails(pkg)
            }
            else -> return null
        }
        return intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    private fun appDetails(pkg: String) =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", pkg, null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    suspend fun openSettings(id: String): Boolean {
        val vivo = id.substringAfter('.') in vivoSettingKeys
        if (vivo && fix(id) == null) return true
        val intent = settings(id) ?: return false
        if (runCatching { context.startActivity(intent) }.isSuccess) return true
        return vivo && runCatching { context.startActivity(appDetails(packages.getValue(id.substringBefore('.')))) }.isSuccess
    }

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
            if (!installed(pkg)) return@withLock "未安装"
            lastWake = now
            nextWake = now + hitWakeBackoff.take()
            lastResult = wake(pkg)
            lastResult
        }
    }

    private fun wake(pkg: String): String? {
        if (!available()) return "无 root，请手动打开"
        fun running(): Boolean = shell("pidof $pkg").output.trim().matches(Regex("\\d+(\\s+\\d+)*"))
        if (running()) return "running"
        // ImService belongs to :push. Resolving the read-only provider separately starts the main process.
        shell("am startservice --user $user -n $pkg/com.huawei.push.ImService")
        if (!running()) shell("content query --user $user --uri content://$pkg.provider.MessageProvider --projection _id --where 1=0")
        if (!running()) shell("am startservice --user $user -n $pkg/com.huawei.hwespace.module.media.ui.VoipNotificationService")
        return if (running()) "已后台启动主进程" else "系统未确认主进程启动"
    }

    suspend fun wakeNode(): Boolean = withContext(Dispatchers.IO) {
        available() && shell("am start-foreground-service --user $user -n ${context.packageName}/${NodeService::class.java.name}").ok
    }
}
