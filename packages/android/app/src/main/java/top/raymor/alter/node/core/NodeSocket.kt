package top.raymor.alter.node.core

import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import top.raymor.alter.node.BuildConfig
import java.util.concurrent.TimeUnit

/** All session mutations and listener callbacks run on the controller's main dispatcher. */
internal class NodeSocket(
    private val scope: CoroutineScope,
    private val database: NodeStorage,
    private val inventory: () -> JSONArray,
    private val status: (Connection, String?) -> Unit,
    private val runTool: suspend (HubFrame.Call, Pairing) -> ToolOutput,
) {
    private val http = nodeHttp.newBuilder().callTimeout(0, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS).build()
    private val backoff = ReconnectBackoff()
    private var credentials: Pairing? = null
    private var session: Session? = null
    private var retry: Job? = null
    private var rejected = false

    private class Session(val pairing: Pairing) {
        lateinit var wire: WebSocket
        var online = false
        var lastFrame = SystemClock.elapsedRealtime()
        var watchdog: Job? = null
        val calls = mutableMapOf<String, Job>()
    }

    fun configure(pairing: Pairing?) {
        clear()
        credentials = pairing
        rejected = false
        backoff.reset()
        if (pairing != null) connect(pairing)
    }

    fun networkChanged() {
        val pairing = credentials ?: return
        if (rejected) return
        clear()
        backoff.reset()
        status(Connection.Offline, "网络切换")
        connect(pairing)
    }

    fun networkLost() {
        val active = session ?: return
        disconnect(active, "网络连接已断开")
    }

    fun report() {
        session?.takeIf { it.online }?.let { send(it, json("type" to "adapters.state", "adapters" to inventory())) }
    }

    fun cancelTools() { session?.calls?.values?.toList()?.forEach { it.cancel() } }

    private fun clear() {
        retry?.cancel()
        retry = null
        val prior = session
        session = null
        prior?.let {
            it.watchdog?.cancel()
            it.calls.values.forEach(Job::cancel)
            it.wire.cancel()
        }
    }

    private fun connect(pairing: Pairing) {
        status(Connection.Connecting, null)
        val active = Session(pairing)
        session = active
        val request = Request.Builder().url(pairing.server + NodeProtocol.CONNECT)
            .header("Authorization", "Bearer ${pairing.token}").build()
        active.wire = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                scope.launch {
                    if (session !== active) return@launch
                    active.lastFrame = SystemClock.elapsedRealtime()
                    send(active, NodeProtocol.hello(pairing.id, pairing.name, BuildConfig.VERSION_NAME, inventory()))
                }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                scope.launch { if (session === active) receive(active, text) }
            }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                scope.launch { disconnect(active, "网关发送了无效的二进制节点消息") }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                scope.launch { disconnect(active, "网关关闭节点连接（$code）") }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                scope.launch {
                    val code = response?.code
                    disconnect(active, if (code == null) "无法连接网关" else "节点连接失败（HTTP $code）", code in listOf(401, 403))
                }
            }
        })
        active.watchdog = scope.launch {
            while (session === active) {
                val remaining = 60_000 - (SystemClock.elapsedRealtime() - active.lastFrame)
                if (remaining <= 0) {
                    disconnect(active, "60 秒未收到网关消息")
                    return@launch
                }
                delay(remaining)
            }
        }
    }

    private fun disconnect(active: Session, reason: String, permanent: Boolean = false) {
        if (session !== active) return
        clear()
        status(Connection.Offline, reason)
        rejected = permanent
        if (!permanent) retry = scope.launch {
            delay(backoff.take())
            if (credentials === active.pairing) connect(active.pairing)
        }
    }

    private fun send(active: Session, message: org.json.JSONObject) {
        if (session === active && !active.wire.send(message.toString())) disconnect(active, "无法发送节点消息")
    }

    private fun receive(active: Session, raw: String) {
        val frame = try { NodeProtocol.decode(raw) } catch (_: Exception) {
            disconnect(active, "网关发送了无效的节点协议消息")
            return
        }
        active.lastFrame = SystemClock.elapsedRealtime()
        if (active.online) database.heartbeat(System.currentTimeMillis())
        when (frame) {
            HubFrame.Rejected -> disconnect(active, "网关拒绝配对，请重新配对", true)
            is HubFrame.Ping -> send(active, NodeProtocol.pong(frame.at))
            is HubFrame.Welcome -> {
                if (active.online) return
                if (frame.userId != active.pairing.userId) {
                    disconnect(active, "网关返回的用户与节点凭证不符", true)
                    return
                }
                active.online = true
                backoff.reset()
                database.heartbeat(System.currentTimeMillis())
                status(Connection.Online, null)
                // A fresh state report also covers changes while the handshake was in flight.
                report()
                database.outbox.acknowledge(frame.sourceAck)
                database.outbox.replay(frame.sourceAck).forEach { send(active, it) }
            }
            else -> if (active.online) when (frame) {
                is HubFrame.Call -> startTool(active, frame)
                is HubFrame.Cancel -> active.calls[frame.id]?.cancel()
                is HubFrame.SourceAck -> database.outbox.acknowledge(frame.seq)
                is HubFrame.SourceGap -> database.outbox.replay((frame.expected - 1).coerceAtLeast(0)).forEach { send(active, it) }
                is HubFrame.Manage -> send(active, json("type" to "adapters.manage.result", "requestId" to frame.id,
                    "ok" to false, "status" to 409, "error" to "Manage the native HIT plugin in the Android node app"))
                else -> Unit
            }
        }
    }

    private fun startTool(active: Session, call: HubFrame.Call) {
        if (call.id in active.calls) return
        if (active.calls.size >= 8) {
            send(active, NodeProtocol.result(call.id, ToolOutput("状态：节点忙。请稍后重试。", true)))
            return
        }
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val output = withTimeoutOrNull(113_000) { runTool(call, active.pairing) }
                    ?: ToolOutput("状态：请求超时。已落库的同步进度可用于下次重试。", true)
                send(active, NodeProtocol.result(call.id, output))
            } catch (e: CancellationException) {
                send(active, NodeProtocol.result(call.id, ToolOutput("状态：请求已取消。", true)))
                throw e
            } finally { active.calls.remove(call.id) }
        }
        active.calls[call.id] = job
        job.start()
    }
}
