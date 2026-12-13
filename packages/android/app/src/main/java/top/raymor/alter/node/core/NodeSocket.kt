package top.raymor.alter.node.core

import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import top.raymor.alter.node.BuildConfig
import top.raymor.alter.node.hit.HIT_SOURCE_LOG
import java.util.concurrent.TimeUnit

internal interface NodeStream {
    companion object {
        const val HEADER = 37
        private val uuid = Regex("[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
        fun valid(id: String) = uuid.matches(id)
        fun frameId(bytes: ByteString): String? {
            if (bytes.size <= HEADER || bytes[0].toInt() != 0x53) return null
            return bytes.substring(1, HEADER).utf8().takeIf(::valid)
        }
    }
    val activeId: String?
    fun start(request: HubFrame.StreamStart, send: (JSONObject) -> Unit, sendFrame: (ByteString) -> Boolean)
    fun receive(bytes: ByteString): Boolean
    fun stop(reason: String, id: String? = null)
}

/** All session mutations and listener callbacks run on the controller's main dispatcher. */
internal class NodeSocket(
    private val scope: CoroutineScope,
    private val database: NodeStorage,
    private val inventory: () -> JSONArray,
    private val sources: () -> JSONArray,
    private val status: (Connection, ConnectionFailure?) -> Unit,
    private val settings: () -> NodeSettings,
    private val applySettings: suspend (HubFrame.SettingsApply, Pairing) -> SettingsApplyResult,
    private val onNodeId: (Pairing, String) -> Unit,
    private val hasValidatedInternet: () -> Boolean,
    private val notices: NativeNotices,
    private val streams: Map<Pair<String, String>, NodeStream>,
    private val runTool: suspend (HubFrame.Call, Pairing) -> ToolOutput,
) {
    private val http = nodeHttp.newBuilder().callTimeout(0, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    private val backoff = ReconnectBackoff()
    private var credentials: Pairing? = null
    private var session: Session? = null
    private var retry: Job? = null
    private var rejected = false

    private class Session(val pairing: Pairing) {
        lateinit var wire: WebSocket
        var opened = false
        var online = false
        var pluginReports = false
        var lastFrame = SystemClock.elapsedRealtime()
        var watchdog: Job? = null
        val calls = mutableMapOf<String, Job>()
        var lastSettings: NodeSettings? = null
        var settingsReport: Job? = null
        var forceSettingsReport = false
        var settingsWorker: Job? = null
        var applyingSettings = false
        var renaming = false
        var sourceDeclaration: String? = null
        var sentSourceSeq = 0L
        val settingsRequests = Channel<HubFrame.SettingsApply>(16)
    }

    fun configure(pairing: Pairing?) {
        clear()
        credentials = pairing
        rejected = false
        backoff.reset()
        if (pairing != null) connect(pairing)
    }

    fun networkChanged(defaultChanged: Boolean) {
        val pairing = credentials ?: return
        if (rejected) return
        if (!defaultChanged && session?.let { it.online || it.renaming } == true) return
        clear()
        backoff.reset()
        connect(pairing)
    }

    fun networkLost() {
        if (credentials == null || rejected) return
        val active = session
        if (active != null) disconnect(active, deviceOfflineFailure) else status(Connection.Offline, deviceOfflineFailure)
    }

    fun report() {
        session?.takeIf { it.online && it.pluginReports }?.let { send(it, json("type" to "plugins.state", "plugins" to inventory())) }
    }

    val sourceReady: Boolean
        get() = session?.let { it.online && !it.renaming && it.sourceDeclaration == sources().toString() &&
            it.sourceDeclaration != "[]" && (it.pluginReports || !database.hitSourceWasDisabled) } == true

    fun flushSources() {
        if (sourceReady) session?.let { replaySources(it, it.sentSourceSeq) }
    }

    private fun replaySources(active: Session, after: Long) {
        if (!sourceReady || session !== active) return
        for (event in database.outbox.replay(after)) {
            send(active, event)
            if (active !== session) break
            active.sentSourceSeq = event.getLong("seq")
        }
    }

    fun settingsChanged(force: Boolean = false, immediate: Boolean = false) {
        val active = session?.takeIf { it.online } ?: return
        if (active.applyingSettings) return // Its result is followed by a fresh snapshot.
        active.forceSettingsReport = active.forceSettingsReport || force
        active.settingsReport?.cancel()
        if (immediate) {
            active.settingsReport = null
            val forceReport = active.forceSettingsReport
            active.forceSettingsReport = false
            reportSettings(active, force = forceReport)
            return
        }
        active.settingsReport = scope.launch {
            delay(1_000)
            active.settingsReport = null
            val forceReport = active.forceSettingsReport
            active.forceSettingsReport = false
            reportSettings(active, force = forceReport)
        }
    }

    private fun reportSettings(active: Session, force: Boolean = false) {
        if (session !== active) return
        val snapshot = settings()
        if (force || snapshot != active.lastSettings) {
            active.lastSettings = snapshot
            send(active, NodeProtocol.settingsState(snapshot))
        }
    }

    fun cancelTools() { session?.calls?.values?.toList()?.forEach { it.cancel() } }

    private fun clear() {
        retry?.cancel()
        retry = null
        val prior = session
        session = null
        streams.values.forEach { it.stop("disconnected") }
        prior?.let {
            it.watchdog?.cancel()
            it.calls.values.toList().forEach(Job::cancel)
            it.settingsReport?.cancel()
            it.settingsWorker?.cancel()
            it.settingsRequests.cancel()
            it.wire.cancel()
        }
    }

    private fun connect(pairing: Pairing) {
        val server = try { origin(pairing.server) } catch (e: InvalidOrigin) {
            // 旧版本可能保存过明文远程地址。连接前沿用桌面节点的 TLS 或回环限制。
            rejected = true
            status(Connection.Offline, ConnectionFailure(ConnectionIssue.Other, e.reason))
            return
        }
        status(Connection.Connecting, null)
        val active = Session(pairing)
        session = active
        val request = Request.Builder().url(server + NodeProtocol.CONNECT)
            .header("Authorization", "Bearer ${pairing.token}")
            .header(NodeProtocol.VERSION_HEADER, NodeProtocol.VERSION.toString()).build()
        active.wire = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                scope.launch {
                    if (session !== active) return@launch
                    active.opened = true
                    active.lastFrame = SystemClock.elapsedRealtime()
                    val declared = sources()
                    active.sourceDeclaration = declared.toString()
                    send(active, NodeProtocol.hello(pairing.id, pairing.name, BuildConfig.VERSION_NAME, inventory(), declared))
                }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                scope.launch { if (session === active) receive(active, text) }
            }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                scope.launch {
                    if (session !== active || !active.online) return@launch
                    val id = NodeStream.frameId(bytes)
                    // A delayed frame for a released stream must never reach its successor.
                    if (id == null || streams.values.find { it.activeId == id }?.receive(bytes) == false) {
                        disconnect(active, NodeMessage("无效二进制消息", "無效二進制訊息"))
                        return@launch
                    }
                    active.lastFrame = SystemClock.elapsedRealtime()
                }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                scope.launch {
                    val mismatch = NodeProtocol.protocolClose(code, reason)
                    val failure = NodeProtocol.brainClose(code, reason) ?: mismatch?.let {
                        ConnectionFailure(ConnectionIssue.ProtocolMismatch, it)
                    } ?: ConnectionFailure(ConnectionIssue.Other, NodeMessage("网关关闭节点连接（$code）", "網關關閉節點連接（$code）"))
                    disconnect(active, failure)
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val code = response?.code
                val internetAvailable = code != null || hasValidatedInternet()
                val body = if (code == NodeProtocol.PROTOCOL_MISMATCH_STATUS) {
                    runCatching { response.peekBody(2048).string() }.getOrNull()
                } else null
                scope.launch {
                    disconnect(active, nodeFailure(code, t, body, active.opened, hasValidatedInternet = internetAvailable))
                }
            }
        })
        active.watchdog = scope.launch {
            while (session === active) {
                val remaining = 60_000 - (SystemClock.elapsedRealtime() - active.lastFrame)
                if (remaining <= 0) {
                    disconnect(active, NodeMessage("60 秒未收到网关消息", "60 秒未收到網關消息"))
                    return@launch
                }
                delay(remaining)
            }
        }
    }

    private fun disconnect(active: Session, reason: NodeMessage, issue: ConnectionIssue = ConnectionIssue.Other) =
        disconnect(active, ConnectionFailure(issue, reason))

    private fun disconnect(active: Session, failure: ConnectionFailure) {
        if (session !== active) return
        if (active.renaming) {
            finishRename(active)
            return
        }
        clear()
        status(Connection.Offline, failure)
        rejected = failure.permanent
        val pairing = credentials ?: return
        if (!rejected) retry = scope.launch {
            val wait = backoff.take()
            delay(if (failure.issue == ConnectionIssue.BrainOffline) wait.coerceAtMost(5_000) else wait)
            if (credentials === pairing) connect(pairing)
        }
    }

    private fun send(active: Session, message: org.json.JSONObject) {
        if (session === active && !active.renaming && !active.wire.send(message.toString())) {
            disconnect(active, NodeMessage("无法发送节点消息", "無法發送節點消息"))
        }
    }

    private fun receive(active: Session, raw: String) {
        val frame = try { NodeProtocol.decode(raw) } catch (_: Exception) {
            disconnect(active, NodeMessage("网关发送了无效的节点协议消息", "網關發送了無效的節點協議消息"))
            return
        }
        if (active.renaming && frame !is HubFrame.SourceAck) return
        active.lastFrame = SystemClock.elapsedRealtime()
        if (active.online) database.heartbeat(System.currentTimeMillis())
        when (frame) {
            is HubFrame.Rejected -> disconnect(active, frame.protocolMessage
                ?: NodeMessage("网关拒绝配对，请重新配对", "網關拒絕配對，請重新配對"),
                if (frame.protocolMessage != null) ConnectionIssue.ProtocolMismatch else ConnectionIssue.PairingRejected)
            is HubFrame.Ping -> send(active, NodeProtocol.pong(frame.at))
            is HubFrame.Welcome -> {
                if (active.online) return
                if (frame.userId != active.pairing.userId) {
                    disconnect(active, NodeMessage("网关返回的用户与节点凭证不符", "網關返回的用戶與節點憑證不符"), ConnectionIssue.PairingRejected)
                    return
                }
                active.pluginReports = frame.pluginReports
                active.online = true
                backoff.reset()
                database.heartbeat(System.currentTimeMillis())
                status(Connection.Online, null)
                frame.nodeId?.let { onNodeId(active.pairing, it) }
                // A fresh state report also covers changes while the handshake was in flight.
                report()
                reportSettings(active, force = true)
                if (session !== active) return
                active.settingsWorker = scope.launch {
                    for (request in active.settingsRequests) {
                        handleSettings(active, request)
                        if (active.renaming) break
                    }
                }
                database.outbox.acknowledge(frame.sourceAck)
                active.sentSourceSeq = frame.sourceAck
                flushSources()
            }
            else -> if (frame is HubFrame.SourceAck && (active.online || active.renaming)) {
                database.outbox.acknowledge(frame.seq)
                val code = frame.errorCode
                if (code == null) Log.i(HIT_SOURCE_LOG, "Brain ACK seq=${frame.seq}")
                else Log.w(HIT_SOURCE_LOG, "Brain ACK seq=${frame.seq} [${code.take(48)}]")
            } else if (active.online) when (frame) {
                is HubFrame.StreamStart -> streams[frame.pluginId to frame.stream]?.start(frame, { send(active, it) }) { bytes ->
                    // OkHttp is thread-safe. Drop stale frames under backpressure.
                    active.wire.queueSize() > 16_384 || active.wire.send(bytes)
                } ?: send(active, json("type" to "stream.started", "streamId" to frame.id,
                    "ok" to false, "error" to "unknown_stream", "codec" to frame.codec))
                is HubFrame.StreamStop -> streams.values.find { it.activeId == frame.id }?.stop("stopped", frame.id)
                is HubFrame.Notices -> notices.sync(frame.items)
                is HubFrame.Call -> startTool(active, frame)
                is HubFrame.Cancel -> active.calls[frame.id]?.cancel()
                is HubFrame.SourceGap -> replaySources(active, (frame.expected - 1).coerceAtLeast(0))
                is HubFrame.SettingsApply -> if (!active.settingsRequests.trySend(frame).isSuccess) {
                    send(active, NodeProtocol.settingsResult(frame.seq, text("节点忙，请重试", "節點忙，請重試")))
                    reportSettings(active, force = true)
                }
                else -> Unit
            }
        }
    }

    private suspend fun handleSettings(active: Session, request: HubFrame.SettingsApply) {
        active.settingsReport?.cancel()
        active.settingsReport = null
        active.forceSettingsReport = false
        active.applyingSettings = true
        val result = try { applySettings(request, active.pairing) } finally { active.applyingSettings = false }
        if (session !== active) return
        val reconnect = result.reconnect
        if (reconnect != null) credentials = reconnect
        send(active, NodeProtocol.settingsResult(request.seq, result.error))
        reportSettings(active, force = true)
        if ((reconnect != null || active.sourceDeclaration != sources().toString()) && session === active) {
            // Wait for the peer's close so the result and state reach it before the new hello.
            streams.values.forEach { it.stop("reconnecting") }
            active.renaming = true
            active.online = false
            if (active.wire.close(1000, null)) {
                retry = scope.launch {
                    delay(2_000)
                    finishRename(active)
                }
            } else finishRename(active)
        }
    }

    private fun finishRename(active: Session) {
        val pairing = credentials ?: return
        if (session !== active) return
        clear()
        backoff.reset()
        connect(pairing)
    }

    private fun text(hans: String, hant: String) = SettingsText(preference = database.locale.tag).text(hans, hant)

    private fun startTool(active: Session, call: HubFrame.Call) {
        if (call.id in active.calls) return
        if (active.calls.size >= 8) {
            send(active, NodeProtocol.result(call.id, ToolOutput("状态：节点忙。请稍后重试。", true)))
            return
        }
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val output = withTimeoutOrNull(113_000) { runTool(call, active.pairing) }
                    ?: ToolOutput("状态：请求超时。已有的同步进度会保留，请重试同一请求。", true)
                send(active, NodeProtocol.result(call.id, output))
            } catch (e: CancellationException) {
                send(active, NodeProtocol.result(call.id, ToolOutput("状态：请求已取消。如仍需结果，请重新调用。", true)))
                throw e
            } finally { active.calls.remove(call.id) }
        }
        active.calls[call.id] = job
        job.start()
    }
}
