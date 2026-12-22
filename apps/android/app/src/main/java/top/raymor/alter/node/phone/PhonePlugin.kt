package top.raymor.alter.node.phone

import android.content.Intent
import android.telephony.TelephonyManager
import android.util.Log
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import top.raymor.alter.node.core.*

internal class PhonePlugin(private val host: PluginHost) : NodePlugin {
    override val id = PhoneInventory.ID
    override val name = "电话短信"
    override val enabled get() = host.pluginEnabled(id, default = false)
    override val source get() = json("id" to PhoneInventory.SOURCE, "name" to "短信与未接来电", "adapterId" to id)
    private val app = host.app
    private val scope = host.scope
    private val pairing get() = host.pairing
    private val phoneTools = PhoneTools(app)
    private val phoneSource: PhoneSource = PhoneSource(app, scope) { flushPhone() }
    private val phoneFlushLock = Mutex()
    private val recording = CallRecording(app, scope)
    private val callAudio = CallAudio(app, phoneTools::releaseSpeaker, recording)
    private val ai = AiAnswer(scope, callAudio, phoneSource) { pairing.takeIf { enabled } }
    private val phoneAudio = PhoneAudio(scope, callAudio, ai) { enabled }
    override val streams = mapOf(PhoneInventory.AUDIO to phoneAudio)

    override fun report() = PhoneInventory.report(enabled, PhonePermissions.missing(app))

    override fun state(): PluginState {
        val missing = PhonePermissions.missing(app)
        return PluginState(id, name, enabled,
            if (!enabled) "off" else if (missing.isEmpty()) "ok" else "needs_setup",
            PhoneInventory.detail(enabled, missing))
    }

    override fun settings(text: SettingsText, checks: List<KeepAliveCheck>?) = text.phoneSettings(state(), checks,
        PhoneSettings(recording.enabled(pairing), ai.enabled(), ai.greeting(), ai.instructions(), ai.seconds()))

    override suspend fun apply(request: HubFrame.SettingsApply) {
        when (val value = request.value) {
            is Boolean -> if (request.item == "phone.recording") {
                require(!value || enabled) { "请先启用电话插件" }
                recording.configure(pairing, value)
            } else require(ai.toggle(request.item, value))
            is String -> ai.change(request.item, value)
            else -> error("Unknown setting")
        }
    }

    override suspend fun localAction(action: String): String? = when (action) {
        "request-permissions" -> { PhonePermissions.request(app); null }
        "grant-permissions" -> {
            val granted = PhonePermissions.grantRoot(app)
            refreshPermissions(force = true)
            if (granted) null else "仍缺少权限，请使用正常权限申请或检查系统限制。"
        }
        else -> error("Unknown local action")
    }

    override suspend fun execute(call: HubFrame.Call, pair: Pairing): ToolOutput = try {
        phoneTools.execute(call, phoneSource, ai) { enabled && pairing?.token == pair.token }
    } finally {
        refreshPermissions(force = false)
    }

    override suspend fun start(scope: CoroutineScope) {
        recording.configure(pairing, enabled && recording.enabled(pairing))
        configureSource()
    }

    override fun stop() {
        phoneTools.releaseSpeaker()
        ai.cancel()
        phoneSource.stop()
        scope.launch { recording.shutdown() }
    }

    private suspend fun configureSource() = phoneSource.configure(enabled, pairing?.token?.let(::nodeHash))

    override suspend fun pairingChanged() {
        ai.forgetPairing()
        recording.configure(null, false)
        phoneSource.configure(enabled && pairing != null, pairing?.token?.let(::nodeHash))
    }

    override suspend fun setEnabled(enabled: Boolean) {
        if (!enabled) ai.take()
        host.storeEnabled(id, enabled)
        if (!enabled) {
            phoneAudio.stop("phone_disabled")
            ai.reset()
            recording.configure(null, false)
        }
        configureSource()
    }

    override fun online() { ai.flush(); scope.launch { flushPhone() } }

    override suspend fun poll() { ai.flush(); flushPhone() }

    private var lastPhonePermissions = PhonePermissions.missing(app)
    override fun refreshPermissions(force: Boolean) {
        if (!force && PhonePermissions.missing(app) == lastPhonePermissions) return
        scope.launch {
            lastPhonePermissions = PhonePermissions.missing(app)
            host.report()
            host.refreshPlugins()
            configureSource()
            phoneSource.schedule()
        }
    }

    override fun debug(scope: CoroutineScope, intent: Intent) { debugCallAudio(app, scope, intent) }

    fun phoneBroadcast(intent: Intent, done: () -> Unit) = scope.launch {
        try {
            if (intent.action == TelephonyManager.ACTION_PHONE_STATE_CHANGED &&
                intent.getStringExtra(TelephonyManager.EXTRA_STATE) == TelephonyManager.EXTRA_STATE_IDLE) {
                ai.cancel()
                phoneAudio.stop("call_ended")
                phoneTools.releaseSpeaker()
            }
            if (intent.action == TelephonyManager.ACTION_PHONE_STATE_CHANGED &&
                intent.getStringExtra(TelephonyManager.EXTRA_STATE) == TelephonyManager.EXTRA_STATE_RINGING) ai.newRing()
            if (!enabled || pairing == null) return@launch
            if (!host.running) Node.start(app)
            configureSource()
            if (intent.action == TelephonyManager.ACTION_PHONE_STATE_CHANGED) {
                recording.reconcile()
                phoneSource.state(intent.getStringExtra(TelephonyManager.EXTRA_STATE).orEmpty(),
                    intent.getStringExtra(TelephonyManager.EXTRA_INCOMING_NUMBER), ai.enabled())
                phoneSource.ringId()?.let { ai.ring(it) }
            } else phoneSource.schedule()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w("AlterPhone", "Broadcast failed (${e.javaClass.simpleName})")
        } finally { done() }
    }

    private suspend fun flushPhone(): Unit = phoneFlushLock.withLock {
        host.drain(PhoneInventory.SOURCE, { enabled && pairing != null }, phoneSource::pending) {
            phoneSource.delivered(it)
        }
    }
}
