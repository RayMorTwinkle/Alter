package top.raymor.alter.node.core

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET
import android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED
import android.os.SystemClock
import android.os.UserManager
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
import org.json.JSONArray
import top.raymor.alter.node.nodePlugins
import java.io.IOException

private fun NetworkCapabilities?.hasValidatedInternet(): Boolean =
    this != null && hasCapability(NET_CAPABILITY_INTERNET) && hasCapability(NET_CAPABILITY_VALIDATED)

object Node {
    fun permissionsChanged(context: Context) = runtime(context).plugins.permissionsChanged()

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
    fun keepAliveSettings(context: Context, checkId: String): Intent? = runtime(context).keepAlive.settings(checkId)

    internal fun start(context: Context): Boolean = runCatching {
        ContextCompat.startForegroundService(context, Intent(context, NodeService::class.java))
        true
    }.getOrDefault(false)

    internal fun unlocked(context: Context): Boolean = context.getSystemService(UserManager::class.java).isUserUnlocked
}

internal class Controller(override val app: Context) : NodeController, PluginHost {
    override val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val storage = NodeStorage(app)
    private val notices = NativeNotices(app)
    private val pairingLock = Mutex()
    private val keepAliveLock = Mutex()
    private val pluginRefreshLock = Mutex()
    @Volatile override var pairing = storage.pairing()
        private set
    val plugins = nodePlugins(this)
    val keepAlive = KeepAlive(app, plugins.packages, plugins.labels)
    override val running get() = lifecycle != null
    private val mutable = MutableStateFlow(NodeState(pairing != null, pairing?.server, pairing?.name,
        plugins = plugins.states(), nodeId = pairing?.brainId, locale = storage.locale.tag))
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
    private val socket = NodeSocket(scope, storage, plugins::inventory, plugins::sources,
        ::connection, ::settings, ::applySettings, ::learnBrainId, ::hasValidatedInternet, notices,
        plugins.streams, plugins::execute)

    override fun report() = socket.report()
    override fun cancelTools() = socket.cancelTools()
    override fun pluginEnabled(id: String, default: Boolean) = storage.pluginEnabled(id, default)
    override suspend fun storeEnabled(id: String, enabled: Boolean, invalidateSource: Boolean) =
        withContext(Dispatchers.IO) { storage.setPluginEnabled(id, enabled, invalidateSource) }

    override fun sourceGeneration(id: String) = storage.sourceGeneration(id)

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
            plugins.start(this)
            launch {
                while (true) {
                    val started = SystemClock.elapsedRealtime()
                    plugins.poll()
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
        plugins.stop()
        lifecycle?.cancel()
        lifecycle = null
        if (observingNetwork) runCatching { network.unregisterNetworkCallback(networkMonitor) }
        observingNetwork = false
        stopVivoObservation?.invoke()
        stopVivoObservation = null
        socket.configure(null)
        connection(Connection.Offline, ConnectionFailure(ConnectionIssue.Other, NodeMessage("节点服务停止", "節點服務停止")))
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
        if (connection == Connection.Online) plugins.online()
        socket.settingsChanged()
    }

    override suspend fun refreshPlugins(): Unit = pluginRefreshLock.withLock {
        plugins.refresh()
        mutable.value = mutable.value.copy(plugins = plugins.states())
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
            pairing = paired
            plugins.pairingChanged()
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
                pairing = null
                plugins.pairingChanged()
                connectionError = null
                recentOutages = emptyList()
                mutable.value = mutable.value.copy(paired = false, server = null, name = null, nodeId = null,
                    connection = Connection.Offline, lastError = null, connectionIssue = null, brain = null, noNetwork = false,
                    outages = emptyList(), onlineRatio24h = null)
            }
        }
    }

    // Recheck after loading a page: its plugin, pairing or source generation may have changed.
    override suspend fun drain(source: String, active: () -> Boolean,
        pending: suspend () -> List<StagedSourceItem>, delivered: suspend (Long) -> Unit) {
        while (active() && socket.sourceReady) {
            val queued = pairingLock.withLock {
                if (!active() || !socket.sourceReady) return@withLock false
                val staged = pending()
                if (staged.isEmpty() || !active() || !socket.sourceReady) return@withLock false
                storage.outbox.appendStaged(source, staged)
                socket.flushSources()
                delivered(staged.last().number)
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
                val s = text()
                mutable.value = current.copy(locale = preference, plugins = plugins.states(),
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
                val settings = settings()
                if (settings.item(item)?.actions?.any { it.local && it.id == action } != true) {
                    return@withLock s.text("此动作当前不可用", "此動作目前不可用")
                }
                try {
                    val owner = settings.owner(item)
                    if (owner != null) plugins[owner].localAction(action) else when (action) {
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

    override fun text() = SettingsText(preference = storage.locale.tag)

    private fun settings() = text().let { text ->
        text.describe(mutable.value, keepAliveChecks, storage.confirmedVivo,
            plugins.settings(text, keepAliveChecks), plugins.labels)
    }

    private suspend fun applySettings(request: HubFrame.SettingsApply, session: Pairing): SettingsApplyResult =
        pairingLock.withLock {
            val current = pairing
            val s = text()
            if (current == null || current.token != session.token) {
                return@withLock SettingsApplyResult(s.text("节点配对已更改", "節點配對已更改"))
            }
            val settings = settings()
            val owner = settings.owner(request.item)
            suspend fun applyPlugin(value: Any?) {
                plugins[requireNotNull(owner)].apply(request.copy(value = value))
                refreshPlugins()
            }
            applyNodeSetting(request, settings, s,
                setToggle = { item, on ->
                    when {
                        owner == null -> storage.setVivoConfirmed(item, on)
                        item == "$owner.enabled" -> setPluginEnabled(owner, on)
                        else -> applyPlugin(on)
                    }
                },
                setText = { _, value -> applyPlugin(value) },
                runAction = { _, _ -> applyPlugin(null) },
                rename = { name ->
                    if (name == current.name) null else current.withMetadata(name = name).also {
                        storage.saveMetadata(it)
                        pairing = it
                        mutable.value = mutable.value.copy(name = name)
                    }
                },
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
        withContext(NonCancellable + Dispatchers.Main.immediate) {
            plugins.setEnabled(id, enabled)
            if (!enabled) socket.cancelTools()
            refreshPlugins()
            socket.report()
        }
    }

    suspend fun watchdog() = plugins.watchdog()
}
