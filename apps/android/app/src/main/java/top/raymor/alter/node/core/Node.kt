package top.raymor.alter.node.core

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET
import android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED
import android.net.Uri
import android.os.SystemClock
import android.os.UserManager
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import top.raymor.alter.node.hit.HIT_SOURCE_ID
import top.raymor.alter.node.phone.PhoneAudio
import top.raymor.alter.node.phone.PhoneInventory
import top.raymor.alter.node.phone.PhonePermissions
import top.raymor.alter.node.phone.PhoneSource
import top.raymor.alter.node.phone.PhoneTools
import top.raymor.alter.node.hit.HIT_SOURCE_LOG
import top.raymor.alter.node.hit.HitConnection
import top.raymor.alter.node.hit.HitFailure
import top.raymor.alter.node.hit.HitInventory
import top.raymor.alter.node.hit.HitLink
import top.raymor.alter.node.hit.HitSourceScope
import top.raymor.alter.node.hit.HitTools
import top.raymor.alter.node.hit.HitWire
import top.raymor.alter.node.hit.hitHash
import java.io.IOException

private fun NetworkCapabilities?.hasValidatedInternet(): Boolean =
    this != null && hasCapability(NET_CAPABILITY_INTERNET) && hasCapability(NET_CAPABILITY_VALIDATED)

object Node {
    fun refreshPhone(context: Context) { runtime(context).refreshPhone() }
    fun phoneBroadcast(context: Context, intent: Intent, done: () -> Unit) { runtime(context).phoneBroadcast(intent, done) }

    @Volatile private var instance: Controller? = null

    internal fun runtime(context: Context): Controller = instance ?: synchronized(this) {
        instance ?: Controller(context.applicationContext).also { instance = it }
    }

    /** Call from the foreground UI so Android permits starting the foreground service. */
    fun controller(context: Context): NodeController {
        val runtime = runtime(context)
        start(context)
        return runtime
    }

    /** Builds the package-specific settings intent for a check whose fix is "settings". */
    fun keepAliveSettings(context: Context, checkId: String): Intent? = KeepAlive(context.applicationContext).settings(checkId)

    internal fun start(context: Context): Boolean = runCatching {
        ContextCompat.startForegroundService(context, Intent(context, NodeService::class.java))
        true
    }.getOrDefault(false)

    internal fun unlocked(context: Context): Boolean = context.getSystemService(UserManager::class.java).isUserUnlocked
}

internal class Controller(private val app: Context) : NodeController {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val storage = NodeStorage(app)
    private val keepAlive = KeepAlive(app)
    private val tools = HitTools(app) { keepAlive.wakeHit(urgent = true) }
    private val notices = NativeNotices(app)
    private val phoneTools = PhoneTools(app)
    private val phoneSource: PhoneSource = PhoneSource(app, scope) { flushPhone() }
    private val phoneFlushLock = Mutex()
    private val pairingLock = Mutex()
    private val keepAliveLock = Mutex()
    private val pluginRefreshLock = Mutex()
    @Volatile private var pairing = storage.pairing()
    @Volatile private var enabled = storage.hitEnabled
    private val recording = top.raymor.alter.node.phone.CallRecording(app, scope)
    private val callAudio = top.raymor.alter.node.phone.CallAudio(app, phoneTools::releaseSpeaker, recording)
    private val ai = top.raymor.alter.node.phone.AiAnswer(scope, callAudio, phoneSource) { pairing.takeIf { storage.phoneEnabled } }
    private val mutable = MutableStateFlow(NodeState(pairing != null, pairing?.server, pairing?.name,
        plugins = listOf(plugin(), phonePlugin()), nodeId = pairing?.brainId, locale = storage.locale.tag))
    override val state: StateFlow<NodeState> = mutable.asStateFlow()
    private var lifecycle: Job? = null
    private val network = app.getSystemService(ConnectivityManager::class.java)
    private var currentNetwork: Network? = null
    private var currentNetworkValidated = false
    private var observingNetwork = false
    private var stopVivoObservation: (() -> Unit)? = null
    private var keepAliveChecks: List<KeepAliveCheck>? = null
    private var connectionError: ConnectionFailure? = null
    private var recentOutages: List<RecordedOutage> = emptyList()
    private val phoneAudio = PhoneAudio(scope, callAudio, ai) { storage.phoneEnabled }
    private val socket: NodeSocket = NodeSocket(scope, storage, {
        val link = HitConnection.state.value
        HitInventory.report(enabled, link, plugin(link = link).detail).put(
            PhoneInventory.report(storage.phoneEnabled, PhonePermissions.missing(app)))
    }, ::sources,
        ::connection, ::settings, ::applySettings, ::learnBrainId, ::hasValidatedInternet, notices,
        mapOf((PhoneInventory.ID to PhoneInventory.AUDIO) to phoneAudio)) { call, pair ->
        try {
            if (call.adapter == PhoneInventory.ID) phoneTools.execute(call, phoneSource, ai) { storage.phoneEnabled && pairing?.token == pair.token }
            else tools.execute(call, pair) { enabled }
        } finally {
            if (call.adapter == "phone") {
                if (PhonePermissions.missing(app) != lastPhonePermissions) refreshPhone()
            } else if (lifecycle != null) {
                // A cancelled HIT read can have already written part of a sync to disk.
                scope.launch { refreshPlugin() }
            }
        }
    }

    private fun hasValidatedInternet(): Boolean =
        network.activeNetwork?.let(network::getNetworkCapabilities).hasValidatedInternet()

    private val networkMonitor = object : ConnectivityManager.NetworkCallback() {
        // Android delivers initial capabilities immediately after onAvailable on every supported API level.
        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            val validated = networkCapabilities.hasValidatedInternet()
            scope.launch {
                if (lifecycle == null) return@launch
                val defaultChanged = currentNetwork != network
                val nowValidated = validated && !currentNetworkValidated
                currentNetwork = network
                currentNetworkValidated = validated
                if (defaultChanged || nowValidated) socket.networkChanged(defaultChanged)
            }
        }
        override fun onLost(network: Network) {
            scope.launch {
                if (lifecycle != null && currentNetwork == network) {
                    currentNetwork = null
                    currentNetworkValidated = false
                    socket.networkLost()
                }
            }
        }
    }

    fun start() {
        if (lifecycle != null) return
        val activeNetwork = network.activeNetwork
        currentNetwork = activeNetwork
        currentNetworkValidated = activeNetwork?.let(network::getNetworkCapabilities).hasValidatedInternet()
        observingNetwork = runCatching { network.registerDefaultNetworkCallback(networkMonitor) }.isSuccess
        stopVivoObservation = storage.observeVivoConfirmations { socket.settingsChanged() }
        lifecycle = scope.launch {
            recording.configure(pairing, storage.phoneEnabled && recording.enabled(pairing))
            phoneSource.configure(storage.phoneEnabled, pairing?.token?.let(::hitHash))
            launch {
                HitConnection.state.collect { link ->
                    if (link.bridge != null) keepAlive.hitConnected()
                    socket.report()
                    refreshPlugin()
                }
            }
            launch {
                while (true) {
                    if (enabled) keepAlive.wakeHit()
                    delay(60_000)
                }
            }
            launch {
                while (true) {
                    val started = SystemClock.elapsedRealtime()
                    // External pm grants need not cause an activity transition or broadcast.
                    if (storage.phoneEnabled && PhonePermissions.missing(app) != lastPhonePermissions) refreshPhone()
                    pollHitSource()
                    flushPhone()
                    delay((10_000 - (SystemClock.elapsedRealtime() - started)).coerceAtLeast(1_000))
                }
            }
            launch {
                while (true) {
                    delay(60_000)
                    val current = mutable.value
                    if (pairing != null) connection(current.connection, connectionError)
                }
            }
        }
        val pair = pairing
        if (pair != null) {
            val lastHeartbeat = storage.wasOnlineAt()
            if (lastHeartbeat > 0) storage.updateOutages(false, NodeMessage("节点进程重启", "節點進程重啟"), lastHeartbeat)
            lifecycle?.let { scope.launch(it) { runKeepAliveChecks() } }
            socket.configure(pair)
        }
    }

    fun stop() {
        phoneTools.releaseSpeaker()
        ai.cancel()
        phoneSource.stop()
        scope.launch { recording.shutdown() }
        lifecycle?.cancel()
        lifecycle = null
        if (observingNetwork) runCatching { network.unregisterNetworkCallback(networkMonitor) }
        observingNetwork = false
        stopVivoObservation?.invoke()
        stopVivoObservation = null
        socket.configure(null)
        connection(Connection.Offline, ConnectionFailure(ConnectionIssue.Other, NodeMessage("节点服务停止", "節點服務停止")))
    }

    private fun sources() = JSONArray().apply {
        if (storage.phoneEnabled) put(json("id" to PhoneInventory.SOURCE, "name" to "短信与未接来电", "adapterId" to PhoneInventory.ID))
        if (enabled) put(json("id" to HIT_SOURCE_ID, "name" to "哈工大新消息", "adapterId" to HitInventory.ID))
    }

    private suspend fun pollHitSource() {
        val pair = pairing ?: return
        val link = HitConnection.state.value
        val generation = storage.hitSourceGeneration
        fun active() = enabled && pairing?.token == pair.token &&
            generation == storage.hitSourceGeneration && HitConnection.state.value === link
        if (link.kind != "im_ready" || !active()) return
        val sourceScope = HitSourceScope(hitHash(pair.token), generation)
        try {
            val mirrored = withTimeoutOrNull(37_000) {
                tools.pollSource(link, sourceScope, ::active) {
                    withContext(Dispatchers.Main.immediate) { flushHitSource(sourceScope, ::active) }
                }
            }
            if (mirrored == true) refreshPlugin()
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
    // Sub-second blips (a rename reconnect, a network handover) are not outages worth listing.
    private fun connection(connection: Connection, failure: ConnectionFailure?) {
        connectionError = failure ?: connectionError.takeIf { connection == Connection.Connecting }
        val error = connectionError
        val (outages, ratio) = if (pairing != null) storage.updateOutages(connection == Connection.Online, error?.reason, issue = error?.issue)
            else emptyList<RecordedOutage>() to null
        recentOutages = outages.filter { it.to == null || it.to - it.from >= 1_000 }
        val s = text()
        mutable.value = mutable.value.copy(connection = connection, lastError = error?.reason?.render(s),
            connectionIssue = error?.issue, brain = error?.brain, noNetwork = error?.noNetwork == true,
            outages = recentOutages.map { it.render(s) }, onlineRatio24h = ratio)
        if (connection == Connection.Online && storage.phoneEnabled) scope.launch { flushPhone() }
        socket.settingsChanged()
    }

    private fun plugin(stats: MirrorStats? = null, link: HitLink = HitConnection.state.value): PluginState {
        val s = text()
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
        return PluginState(HitInventory.ID, "哈工大", enabled, status, detail, stats)
    }

    private fun phonePlugin(): PluginState {
        val missing = PhonePermissions.missing(app)
        return PluginState("phone", "电话短信", storage.phoneEnabled,
            if (!storage.phoneEnabled) "off" else if (missing.isEmpty()) "ok" else "needs_setup",
            PhoneInventory.detail(storage.phoneEnabled, missing), recording = recording.enabled(pairing),
            aiAnswer = ai.enabled(), greeting = ai.greeting(), instructions = ai.instructions(), autoSeconds = ai.seconds())
    }

    private var lastPhonePermissions = PhonePermissions.missing(app)
    fun refreshPhone() { scope.launch {
        lastPhonePermissions = PhonePermissions.missing(app)
        socket.report()
        refreshPlugin()
        phoneSource.configure(storage.phoneEnabled, pairing?.token?.let(::hitHash))
        phoneSource.schedule()
    } }

    fun phoneBroadcast(intent: Intent, done: () -> Unit) { scope.launch {
        try {
            if (intent.action == android.telephony.TelephonyManager.ACTION_PHONE_STATE_CHANGED &&
                intent.getStringExtra(android.telephony.TelephonyManager.EXTRA_STATE) == android.telephony.TelephonyManager.EXTRA_STATE_IDLE) {
                ai.cancel()
                phoneAudio.stop("call_ended")
                phoneTools.releaseSpeaker()
            }
            if (!storage.phoneEnabled || pairing == null) return@launch
            if (lifecycle == null) Node.start(app)
            phoneSource.configure(storage.phoneEnabled, pairing?.token?.let(::hitHash))
            if (intent.action == android.telephony.TelephonyManager.ACTION_PHONE_STATE_CHANGED) {
                recording.reconcile()
                phoneSource.state(intent.getStringExtra(android.telephony.TelephonyManager.EXTRA_STATE).orEmpty(),
                    intent.getStringExtra(android.telephony.TelephonyManager.EXTRA_INCOMING_NUMBER), ai.enabled())
                phoneSource.ringId()?.let { ai.ring(it) }
            } else phoneSource.schedule()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w("AlterPhone", "Broadcast failed (${e.javaClass.simpleName})")
        } finally { done() }
    } }

    private suspend fun flushPhone(): Unit = phoneFlushLock.withLock {
        while (storage.phoneEnabled && pairing != null && socket.sourceReady) {
            val more = pairingLock.withLock {
                if (!storage.phoneEnabled || pairing == null || !socket.sourceReady) return@withLock false
                val staged = phoneSource.pending()
                if (staged.isEmpty()) return@withLock false
                storage.outbox.appendStaged(PhoneInventory.SOURCE, staged)
                socket.flushSources()
                phoneSource.delivered(staged.last().number)
                true
            }
            if (!more) break
        }
    }

    private suspend fun refreshPlugin(): Unit = pluginRefreshLock.withLock {
        val stats = try { tools.stats() } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
        mutable.value = mutable.value.copy(plugins = listOf(plugin(stats), phonePlugin()))
        socket.settingsChanged()
    }

    override suspend fun pair(server: String, code: String, name: String): String? = pairingLock.withLock {
        val s = text()
        val paired = try {
            storage.exchange(server, code, name)
        } catch (e: CancellationException) { throw e }
        catch (_: IOException) { return@withLock s.text("无法连接服务器，请检查网络和地址", "無法連接伺服器，請檢查網絡和地址") }
        catch (e: InvalidOrigin) { return@withLock e.reason.render(s) }
        catch (e: IllegalStateException) { return@withLock e.message ?: s.text("配对失败", "配對失敗") }
        catch (e: IllegalArgumentException) { return@withLock e.message ?: s.text("配对响应不完整", "配對響應不完整") }
        catch (_: Exception) { return@withLock s.text("服务器配对响应不完整", "伺服器配對響應不完整") }
        withContext(NonCancellable + Dispatchers.Main.immediate) {
            withContext(Dispatchers.IO) { storage.save(paired) }
            socket.configure(null)
            notices.sync(JSONArray())
            ai.reset()
            recording.configure(null, false)
            pairing = paired
            phoneSource.configure(storage.phoneEnabled, hitHash(paired.token))
            connectionError = null
            recentOutages = emptyList()
            mutable.value = mutable.value.copy(paired = true, server = paired.server, name = paired.name, nodeId = paired.brainId,
                connection = Connection.Offline, lastError = null, connectionIssue = null, brain = null, noNetwork = false,
                outages = emptyList(), onlineRatio24h = null)
            val running = lifecycle
            if (running == null) Node.start(app) else {
                scope.launch(running) { runKeepAliveChecks() }
                socket.configure(paired)
            }
        }
        null
    }

    override fun reconnect() {
        val pair = pairing ?: return
        scope.launch(Dispatchers.Main.immediate) { socket.configure(pair) }
    }

    override suspend fun unpair() {
        pairingLock.withLock {
            withContext(NonCancellable + Dispatchers.Main.immediate) {
                withContext(Dispatchers.IO) { storage.save(null) }
                socket.configure(null)
                notices.sync(JSONArray())
                ai.reset()
                recording.configure(null, false)
                pairing = null
                phoneSource.configure(false, null)
                connectionError = null
                recentOutages = emptyList()
                mutable.value = mutable.value.copy(paired = false, server = null, name = null, nodeId = null,
                    connection = Connection.Offline, lastError = null, connectionIssue = null, brain = null, noNetwork = false,
                    outages = emptyList(), onlineRatio24h = null)
            }
        }
    }

    private suspend fun flushHitSource(sourceScope: HitSourceScope, active: () -> Boolean) {
        while (active() && socket.sourceReady) {
            val queued = pairingLock.withLock {
                if (!active() || !socket.sourceReady) return@withLock false
                val staged = tools.pendingSource(sourceScope)
                if (staged.isEmpty() || !active() || !socket.sourceReady) return@withLock false
                storage.outbox.appendStaged(HIT_SOURCE_ID, staged)
                socket.flushSources()
                tools.finishSourceDelivery(staged.last().number)
                Log.i(HIT_SOURCE_LOG, "Queued ${staged.size} messages for Brain")
                true
            }
            if (!queued) return
        }
    }

    override fun webSession(): String? = pairing?.cookie

    private fun isPairedWebPage(sourceOrigin: String, nodeId: String): Boolean {
        val pair = pairing ?: return false
        return pair.brainId == nodeId && isNodeWebSource(pair.server, sourceOrigin, true)
    }

    override suspend fun setLocale(sourceOrigin: String, nodeId: String, tag: String) =
        withContext(Dispatchers.Main.immediate) {
            if (!isPairedWebPage(sourceOrigin, nodeId)) return@withContext
            storage.locale.update(tag, refresh = { preference ->
                val current = mutable.value
                val stats = current.plugins.find { it.id == HitInventory.ID }?.mirror
                val s = text()
                mutable.value = current.copy(locale = preference, plugins = listOf(plugin(stats), phonePlugin()),
                    lastError = connectionError?.reason?.render(s), outages = recentOutages.map { it.render(s) })
            }, reportSettings = {
                socket.settingsChanged(force = true, immediate = true)
                socket.report()
            })
        }

    override suspend fun runKeepAliveChecks(): List<KeepAliveCheck> = withContext(Dispatchers.Main.immediate) {
        keepAliveLock.withLock { recheckKeepAlive() }
    }

    private suspend fun recheckKeepAlive(forceReport: Boolean = false) = keepAlive.checks().also {
        keepAliveChecks = it
        socket.settingsChanged(force = forceReport)
    }

    override suspend fun runLocalSetting(sourceOrigin: String, nodeId: String, item: String, action: String): String? =
        withContext(Dispatchers.Main.immediate) {
            keepAliveLock.withLock {
                val s = text()
                if (!isPairedWebPage(sourceOrigin, nodeId)) {
                    return@withLock s.text("页面与已配对节点不匹配", "頁面與已配對節點不匹配")
                }
                if (settings().item(item)?.actions?.any { it.local && it.id == action } != true) {
                    return@withLock s.text("此动作当前不可用", "此動作目前不可用")
                }
                try {
                    when (action) {
                        "request-permissions" -> { PhonePermissions.request(app); null }
                        "grant-permissions" -> {
                            val granted = PhonePermissions.grantRoot(app)
                            refreshPhone()
                            if (granted) null else "仍缺少权限，请使用正常权限申请或检查系统限制。"
                        }
                        FIX -> if (keepAlive.fixAppLimits(item.substringBefore('.'), keepAliveChecks.orEmpty())) null
                            else s.text("修复失败，请检查 root 权限", "修復失敗，請檢查 root 權限")
                        OPEN_SETTINGS -> if (keepAlive.openSettings(item)) null
                            else s.text("无法打开系统设置", "無法打開系統設置")
                        else -> s.text("此动作当前不可用", "此動作目前不可用")
                    }
                } finally {
                    withContext(NonCancellable) { recheckKeepAlive(forceReport = true) }
                }
            }
        }

    private fun text() = SettingsText(preference = storage.locale.tag)

    private fun settings() = text().describe(mutable.value, keepAliveChecks, storage.confirmedVivo)

    private suspend fun applySettings(request: HubFrame.SettingsApply, session: Pairing): SettingsApplyResult =
        pairingLock.withLock {
            val current = pairing
            val s = text()
            if (current == null || current.token != session.token) {
                return@withLock SettingsApplyResult(s.text("节点配对已更改", "節點配對已更改"))
            }
            applyNodeSetting(request, settings(), s,
                setToggle = { item, on ->
                    when (item) {
                        "phone.recording" -> {
                            require(!on || storage.phoneEnabled) { "请先启用电话插件" }
                            recording.configure(current, on)
                            refreshPlugin()
                        }
                        "phone.enabled" -> setPluginEnabled("phone", on)
                        HIT_ENABLED -> setPluginEnabled(HitInventory.ID, on)
                        else -> if (ai.toggle(item, on)) refreshPlugin() else storage.setVivoConfirmed(item, on)
                    }
                },
                setText = { key, value ->
                    ai.change(key, value)
                    refreshPlugin()
                },
                rename = { name ->
                    if (name == current.name) null else current.withMetadata(name = name).also {
                        storage.saveMetadata(it)
                        pairing = it
                        mutable.value = mutable.value.copy(name = name)
                    }
                },
                clearMirror = ::clearHitMirror,
            )
        }

    private fun learnBrainId(session: Pairing, id: String) {
        scope.launch {
            pairingLock.withLock {
                val current = pairing ?: return@withLock
                if (current.token != session.token || current.brainId != null) return@withLock
                val updated = current.withMetadata(brainId = id)
                if (runCatching { storage.saveMetadata(updated) }.isFailure) return@withLock
                pairing = updated
                mutable.value = mutable.value.copy(nodeId = id)
            }
        }
    }

    override suspend fun fixKeepAlive(id: String): String? = keepAlive.fix(id)

    override suspend fun setPluginEnabled(id: String, enabled: Boolean) {
        if (id == "phone") {
            withContext(NonCancellable + Dispatchers.Main.immediate) {
                withContext(Dispatchers.IO) { storage.phoneEnabled = enabled }
                if (!enabled) {
                    phoneAudio.stop("phone_disabled")
                    ai.reset()
                    recording.configure(null, false)
                    socket.cancelTools()
                }
                phoneSource.configure(enabled, pairing?.token?.let(::hitHash))
                refreshPlugin(); socket.report()
            }
            return
        }
        if (id != HitInventory.ID) return
        withContext(NonCancellable + Dispatchers.Main.immediate) {
            withContext(Dispatchers.IO) { storage.hitEnabled = enabled }
            this@Controller.enabled = enabled
            if (!enabled) socket.cancelTools() else scope.launch { keepAlive.wakeHit(urgent = true) }
            refreshPlugin()
            socket.report()
        }
    }

    override suspend fun clearHitMirror() {
        withContext(Dispatchers.Main.immediate) {
            socket.cancelTools()
            tools.clear()
            refreshPlugin()
        }
    }

    suspend fun watchdog() { if (enabled) keepAlive.wakeHit() }
}
