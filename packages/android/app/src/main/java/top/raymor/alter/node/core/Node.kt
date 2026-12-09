package top.raymor.alter.node.core

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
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
import top.raymor.alter.node.hit.HitConnection
import top.raymor.alter.node.hit.HitInventory
import top.raymor.alter.node.hit.HitTools
import top.raymor.alter.node.hit.HitWire
import java.io.IOException

object Node {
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
    private val tools = HitTools(app, keepAlive::wakeHit)
    private val pairingLock = Mutex()
    @Volatile private var pairing = storage.pairing()
    @Volatile private var enabled = storage.hitEnabled
    private val mutable = MutableStateFlow(NodeState(pairing != null, pairing?.server, pairing?.name,
        plugins = listOf(plugin())))
    override val state: StateFlow<NodeState> = mutable.asStateFlow()
    private var lifecycle: Job? = null
    private val network = app.getSystemService(ConnectivityManager::class.java)
    private var currentNetwork: Network? = null
    private var observingNetwork = false
    private val socket = NodeSocket(scope, storage, { HitInventory.report(enabled, plugin().detail) }, ::connection) { call, pair ->
        tools.execute(call, pair) { enabled }.also { refreshPlugin() }
    }

    private val networkMonitor = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            scope.launch {
                if (lifecycle != null && currentNetwork != network) {
                    currentNetwork = network
                    socket.networkChanged()
                }
            }
        }
        override fun onLost(network: Network) {
            scope.launch {
                if (lifecycle != null && currentNetwork == network) {
                    currentNetwork = null
                    socket.networkLost()
                }
            }
        }
    }

    fun start() {
        if (lifecycle != null) return
        currentNetwork = network.activeNetwork
        observingNetwork = runCatching { network.registerDefaultNetworkCallback(networkMonitor) }.isSuccess
        lifecycle = scope.launch {
            launch {
                HitConnection.state.collect {
                    refreshPlugin()
                    socket.report()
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
                    delay(60_000)
                    val current = mutable.value
                    if (pairing != null) connection(current.connection, current.lastError)
                }
            }
        }
        val pair = pairing
        if (pair != null) {
            val lastHeartbeat = storage.wasOnlineAt()
            if (lastHeartbeat > 0) storage.updateOutages(false, "节点进程重启", lastHeartbeat)
            socket.configure(pair)
        }
    }

    fun stop() {
        lifecycle?.cancel()
        lifecycle = null
        if (observingNetwork) runCatching { network.unregisterNetworkCallback(networkMonitor) }
        observingNetwork = false
        socket.configure(null)
        connection(Connection.Offline, "节点服务停止")
    }

    private fun connection(connection: Connection, reason: String?) {
        val outage = if (pairing != null) storage.updateOutages(connection == Connection.Online, reason)
            else emptyList<Outage>() to null
        mutable.value = mutable.value.copy(connection = connection, lastError = reason ?: if (connection == Connection.Connecting)
            mutable.value.lastError else null, outages = outage.first, onlineRatio24h = outage.second)
    }

    private fun plugin(stats: MirrorStats? = null): PluginState {
        val link = HitConnection.state.value
        val summary = if (link.version != null && link.version != HitWire.VERIFIED) {
            "当前 App ${link.version}，已验证版本 ${HitWire.VERIFIED}。"
        } else ""
        val (status, detail) = when {
            !enabled -> "off" to "哈工大插件已关闭。"
            link.kind == "hook_error" -> "error" to (summary + (link.detail ?: "hook 自检失败。"))
            link.bridge == null -> "needs_setup" to "等待哈工大桥接。请确认 Vector 已启用，作用域勾选哈工大 App，并重启它。"
            link.kind == "not_logged_in" -> "needs_setup" to (summary + "请登录哈工大 App。")
            link.kind == "im_ready" -> "ok" to (summary + "IM 已就绪。")
            else -> "ok" to (summary + "桥接已注册，等待 IM 就绪。")
        }
        return PluginState(HitInventory.ID, "哈工大", enabled, status, detail, stats)
    }

    private suspend fun refreshPlugin() {
        val stats = runCatching { tools.stats() }.getOrNull()
        mutable.value = mutable.value.copy(plugins = listOf(plugin(stats)))
    }

    override suspend fun pair(server: String, code: String, name: String): String? = pairingLock.withLock {
        val paired = try {
            storage.exchange(server, code, name)
        } catch (e: CancellationException) { throw e }
        catch (_: IOException) { return@withLock "无法连接网关，请检查网络和地址" }
        catch (e: IllegalStateException) { return@withLock e.message ?: "配对失败" }
        catch (e: IllegalArgumentException) { return@withLock e.message ?: "配对响应不完整" }
        catch (_: Exception) { return@withLock "网关配对响应不完整" }
        withContext(NonCancellable + Dispatchers.Main.immediate) {
            withContext(Dispatchers.IO) { storage.save(paired) }
            socket.configure(null)
            pairing = paired
            mutable.value = mutable.value.copy(paired = true, server = paired.server, name = paired.name,
                connection = Connection.Offline, lastError = null, outages = emptyList(), onlineRatio24h = null)
            if (lifecycle == null) Node.start(app) else socket.configure(paired)
        }
        null
    }

    override suspend fun unpair() {
        pairingLock.withLock {
            withContext(NonCancellable + Dispatchers.Main.immediate) {
                withContext(Dispatchers.IO) { storage.save(null) }
                socket.configure(null)
                pairing = null
                mutable.value = mutable.value.copy(paired = false, server = null, name = null,
                    connection = Connection.Offline, lastError = null, outages = emptyList(), onlineRatio24h = null)
            }
        }
    }

    override fun webSession(): String? = pairing?.cookie

    override suspend fun runKeepAliveChecks(): List<KeepAliveCheck> = keepAlive.checks()

    override suspend fun fixKeepAlive(id: String): String? = keepAlive.fix(id)

    override suspend fun setPluginEnabled(id: String, enabled: Boolean) {
        if (id != HitInventory.ID) return
        withContext(Dispatchers.Main.immediate) {
            storage.hitEnabled = enabled
            this@Controller.enabled = enabled
            if (!enabled) socket.cancelTools() else scope.launch { keepAlive.wakeHit() }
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
