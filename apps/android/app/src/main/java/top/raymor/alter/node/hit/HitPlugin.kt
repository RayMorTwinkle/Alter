package top.raymor.alter.node.hit

import android.content.Intent
import android.util.Log
import android.os.SystemClock
import java.io.File
import kotlinx.coroutines.*
import top.raymor.alter.node.core.*

internal data class MirrorStats(val chats: Int, val messages: Int, val files: Int, val bytes: Long)

internal class HitPlugin(private val host: PluginHost) : NodePlugin {
    override val id = HitInventory.ID
    override val name = "哈工大"
    override val enabled get() = host.pluginEnabled(id, default = true)
    override val keepAlivePackage = HitWire.HIT
    override val source get() = json("id" to HIT_SOURCE_ID, "name" to "哈工大新消息", "adapterId" to id)
    private val app = host.app
    private val wake = HitWake(KeepAlive(app))
    private val tools = HitTools(app) { wake.wakeHit(urgent = true) }
    private var stats: MirrorStats? = null

    override fun report() = HitConnection.state.value.let { link ->
        HitInventory.report(enabled, link, plugin(link).detail)
    }

    override fun state() = plugin(HitConnection.state.value)

    override suspend fun execute(call: HubFrame.Call, pair: Pairing): ToolOutput = try {
        tools.execute(call, pair) { enabled }
    } finally {
        // A cancelled read may have already written part of a sync to disk.
        if (host.running) host.scope.launch { host.refreshPlugins() }
    }

    override suspend fun start(scope: CoroutineScope) {
        scope.launch {
            HitConnection.state.collect { link ->
                if (link.bridge != null) wake.hitConnected()
                host.report()
                host.refreshPlugins()
            }
        }
        scope.launch {
            while (true) {
                if (enabled) watchdog()
                delay(60_000)
            }
        }
    }

    override suspend fun watchdog() { wake.wakeHit() }

    override suspend fun setEnabled(enabled: Boolean) {
        host.storeEnabled(id, enabled, invalidateSource = !enabled && this.enabled)
        if (enabled) host.scope.launch { wake.wakeHit(urgent = true) }
    }

    override suspend fun refresh() {
        stats = try { tools.stats() } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
    }

    override fun settings(text: SettingsText, checks: List<KeepAliveCheck>?) = text.hitSettings(state(), stats)

    override suspend fun apply(request: HubFrame.SettingsApply) {
        require(request.item == HIT_MIRROR && request.action == CLEAR)
        host.cancelTools()
        tools.clear()
    }

    override fun debug(scope: CoroutineScope, intent: Intent) {
        if (intent.action != "${app.packageName}.DEBUG_HIT_DOWNLOAD") return
        val ref = intent.getStringExtra("ref") ?: return
        scope.launch(Dispatchers.IO) { debugHitDownload(ref) }
    }

    private fun plugin(link: HitLink): PluginState {
        val s = host.text()
        val summary = if (link.version != null && link.version != HitWire.VERIFIED) {
            s.text("当前 App ${link.version}，已验证版本 ${HitWire.VERIFIED}。",
                "當前 App ${link.version}，已驗證版本 ${HitWire.VERIFIED}。")
        } else ""
        val (status, detail) = when {
            !enabled -> "off" to s.text("哈工大插件已关闭。", "哈工大插件已關閉。")
            link.kind == "hook_error" -> "error" to (summary + s.text("哈工大 hook 自检失败。", "哈工大 hook 自檢失敗。") +
                listOfNotNull(link.detail, s.text("请检查 Vector 作用域并重启哈工大 App。", "請檢查 Vector 作用域並重啟哈工大 App。")).joinToString(" "))
            link.bridge == null -> "needs_setup" to s.text(
                "等待哈工大桥接。请确认 Vector 已启用，作用域勾选哈工大 App，并重启它。",
                "等待哈工大橋接。請確認 Vector 已啟用，作用域勾選哈工大 App，並重啟它。")
            link.kind == "not_logged_in" -> "needs_setup" to (summary + s.text("请登录哈工大 App。", "請登入哈工大 App。"))
            link.kind == "im_ready" -> "ok" to (summary + s.text("IM 已就绪。", "IM 已就緒。"))
            else -> "ok" to (summary + s.text("桥接已注册，等待 IM 就绪。", "橋接已註冊，等待 IM 就緒。"))
        }
        return PluginState(id, name, enabled, status, detail)
    }

    override suspend fun poll() {
        val pair = host.pairing ?: return
        val link = HitConnection.state.value
        val generation = host.sourceGeneration(id)
        fun active() = enabled && host.pairing?.token == pair.token &&
            generation == host.sourceGeneration(id) && HitConnection.state.value === link
        if (link.kind != "im_ready" || !active()) return
        val sourceScope = HitSourceScope(nodeHash(pair.token), generation)
        try {
            val mirrored = withTimeoutOrNull(37_000) {
                tools.pollSource(link, sourceScope, ::active) {
                    withContext(Dispatchers.Main.immediate) { flushHitSource(sourceScope, ::active) }
                }
            }
            if (mirrored == true) host.refreshPlugins()
            if (mirrored == null) Log.w(HIT_SOURCE_LOG, "Poll timed out; committed pages will resume")
            flushHitSource(sourceScope, ::active)
        } catch (e: CancellationException) {
            throw e
        } catch (e: HitFailure) {
            Log.w(HIT_SOURCE_LOG, "Poll failed [${e.code}]")
        } catch (e: Exception) {
            Log.e(HIT_SOURCE_LOG, "Poll or delivery failed (${e.javaClass.simpleName})")
        }
    }

    private suspend fun flushHitSource(sourceScope: HitSourceScope, active: () -> Boolean) {
        host.drain(HIT_SOURCE_ID, active, { tools.pendingSource(sourceScope) }) { tools.finishSourceDelivery(it) }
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
                val target = File.createTempFile("hit-debug-", ".bin", app.cacheDir)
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
}
