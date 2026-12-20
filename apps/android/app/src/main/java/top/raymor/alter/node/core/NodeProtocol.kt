package top.raymor.alter.node.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal fun json(vararg fields: Pair<String, Any?>): JSONObject =
    JSONObject().apply { fields.forEach { (key, value) -> if (value != null) put(key, value) } }

internal fun JSONObject.string(key: String): String? = (opt(key) as? String)?.takeIf { it.isNotEmpty() }

internal fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }

internal sealed interface HubFrame {
    data class StreamStart(val id: String, val pluginId: String, val stream: String, val iceServers: JSONArray) : HubFrame
    data class Signal(val id: String, val signal: JSONObject) : HubFrame
    data class StreamStop(val id: String) : HubFrame
    data class Welcome(val userId: String, val sourceAck: Long, val nodeId: String) : HubFrame
    data class Notices(val items: JSONArray) : HubFrame
    data class Ping(val at: Number) : HubFrame
    data class Call(val id: String, val adapter: String, val tool: String, val args: Any?, val effect: String?) : HubFrame
    data class Cancel(val id: String) : HubFrame
    data class SourceAck(val seq: Long, val errorCode: String? = null) : HubFrame
    data class SourceGap(val expected: Long) : HubFrame
    data class SettingsApply(val seq: Long, val item: String, val value: Any?, val action: Any?) : HubFrame
    data class Rejected(val protocolMessage: NodeMessage? = null) : HubFrame
    data object Ignored : HubFrame
}

internal object NodeProtocol {
    const val VERSION = 1
    const val CONNECT = "/api/node/connect"
    const val ATTACHMENTS = "/api/node/attachments"
    const val VERSION_HEADER = "x-alter-protocol-version"
    const val PROTOCOL_MISMATCH_STATUS = 426
    const val BRAIN_OFFLINE_CLOSE = 4410
    private const val PROTOCOL_MISMATCH = "PROTOCOL_VERSION_MISMATCH"

    private fun upgradeMessage(upgrade: String?) = when (upgrade) {
        "node" -> NodeMessage("Alter 服务器版本较新，请升级节点", "Alter 服務器版本較新，請升級節點")
        "server" -> NodeMessage("Alter 服务器版本较旧，请升级服务器", "Alter 服務器版本較舊，請升級服務器")
        else -> NodeMessage("Alter 协议版本不兼容", "Alter 協議版本不兼容")
    }

    fun protocolClose(code: Int, reason: String): NodeMessage? {
        if (code != 1008 || reason.substringBefore(':') != PROTOCOL_MISMATCH) return null
        return upgradeMessage(reason.substringAfter(':', ""))
    }

    fun brainClose(code: Int, reason: String): ConnectionFailure? {
        if (code != BRAIN_OFFLINE_CLOSE) return null
        val details = runCatching { JSONObject(reason) }.getOrNull()
        val location = details?.string("location")
        val brain = if (details != null && location in setOf("local", "cloud", "none")) BrainLink(
            requireNotNull(location), details.string("name"), details.string("platform"),
            (details.opt("lastSeenAt") as? Number)?.toLong()?.takeIf { it > 0 },
        ) else null
        return ConnectionFailure(ConnectionIssue.BrainOffline, NodeMessage("Brain 离线", "Brain 離線"), brain)
    }

    fun protocolUpgrade(body: String?): NodeMessage =
        body?.let { runCatching { protocolRejection(JSONObject(it)) }.getOrNull() } ?: upgradeMessage(null)

    private fun protocolRejection(m: JSONObject): NodeMessage? {
        if (m.string("code") != PROTOCOL_MISMATCH) return null
        val upgrade = m.string("upgrade")
        if (upgrade == "node" || upgrade == "server") return upgradeMessage(upgrade)
        // Older hubs supplied only the version numbers.
        val version = (m.opt("serverProtocolVersion") as? Number)?.toDouble()
        return upgradeMessage(when {
            version == null || version < 0 || version > 9_007_199_254_740_991L || version % 1 != 0.0 -> null
            version > VERSION -> "node"
            version < VERSION -> "server"
            else -> null
        })
    }

    fun decode(raw: String): HubFrame {
        val m = JSONObject(raw)
        fun required(key: String) = requireNotNull(m.string(key))
        fun number(key: String) = m.get(key) as Number
        return when (required("type")) {
            "welcome" -> {
                require(number("protocol").toDouble() == VERSION.toDouble() && m.optJSONObject("ackSeq") != null)
                HubFrame.Welcome(required("userId"), m.getLong("sourceAckSeq"), required("nodeId"))
            }
            "stream.start" -> HubFrame.StreamStart(required("streamId"), required("pluginId"), required("stream"), m.getJSONArray("iceServers"))
            "rtc.signal" -> HubFrame.Signal(required("streamId"), m.getJSONObject("signal"))
            "stream.stop" -> HubFrame.StreamStop(required("streamId"))
            "notifications.sync" -> HubFrame.Notices(m.getJSONArray("items"))
            "ping" -> HubFrame.Ping(number("at"))
            "tool.call" -> HubFrame.Call(required("callId"), required("adapterId"), required("toolName"), m.opt("args"), m.string("expectedEffect"))
            "tool.cancel" -> HubFrame.Cancel(required("callId"))
            "source.ack" -> HubFrame.SourceAck(number("seq").toLong(), m.optJSONObject("error")?.string("code"))
            "source.error" -> HubFrame.SourceGap(number("expectedSeq").toLong())
            "settings.apply" -> {
                val seq = number("seq")
                val integer = seq.toLong()
                require(integer in 1L..9_007_199_254_740_991L && seq.toDouble() == integer.toDouble())
                HubFrame.SettingsApply(integer, m.string("item").orEmpty(), m.opt("value"), m.opt("action"))
            }
            "rejected" -> HubFrame.Rejected(protocolRejection(m))
            else -> HubFrame.Ignored
        }
    }

    fun hello(id: String, name: String, version: String, plugins: JSONArray, sources: JSONArray = JSONArray()) = json(
        "type" to "hello", "protocol" to VERSION, "nodeId" to id, "name" to name,
        "platform" to "android", "capabilities" to JSONArray(listOf("notifications.sync")), "nodeVersion" to version, "harnesses" to JSONArray(),
        "roots" to JSONArray(), "tasks" to JSONArray(), "plugins" to plugins, "sources" to sources,
    )

    fun pong(at: Number) = json("type" to "pong", "at" to at)

    fun settingsState(settings: NodeSettings) = json("type" to "settings.state", "settings" to settings.toJson())

    fun settingsResult(seq: Long, error: String?) = json("type" to "settings.result", "seq" to seq,
        "ok" to (error == null), "error" to error)

    fun result(id: String, output: ToolOutput) = json(
        "type" to "tool.result", "callId" to id, "ok" to true,
        "content" to output.text, "isError" to output.error,
        "attachmentIds" to output.attachments.takeIf { it.isNotEmpty() }?.let(::JSONArray),
    )
}

internal data class ToolOutput(val text: String, val error: Boolean = false, val attachments: List<String> = emptyList())

internal data class StagedSourceItem(val number: Long, val at: Long, val item: JSONObject)

internal class ReconnectBackoff(private val initial: Long = 1_000L, private val max: Long = 60_000L) {
    private var next = initial
    fun take(): Long = next.also { next = (next * 2).coerceAtMost(max) }
    fun reset() { next = initial }
}

/** The v1 source stream has one cumulative sequence per paired node. Tool RPCs have no replay acknowledgement. */
internal class SourceOutbox(
    private val read: () -> String?,
    private val write: (String) -> Unit,
    private val writeAck: (String) -> Unit = write,
) {
    private fun snapshot() = read()?.let(::JSONObject) ?: json("last" to 0L, "events" to JSONArray())

    suspend fun append(sourceId: String, at: Long, item: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        synchronized(this@SourceOutbox) {
            val state = snapshot()
            val event = append(state, sourceId, at, item)
            write(state.toString())
            event
        }
    }

    // Keep the transfer receipt even after the Brain ACKs. SQLite can retry this handoff
    // if the node stops before deleting the staged rows.
    suspend fun appendStaged(sourceId: String, items: List<StagedSourceItem>) = withContext(Dispatchers.IO) {
        synchronized(this@SourceOutbox) {
            val state = snapshot()
            val transfers = state.optJSONObject("transfers") ?: JSONObject().also { state.put("transfers", it) }
            var last = transfers.optLong(sourceId)
            for (item in items) {
                if (item.number <= last) continue
                append(state, sourceId, item.at, item.item)
                last = item.number
            }
            transfers.put(sourceId, last)
            write(state.toString())
        }
    }

    private fun append(state: JSONObject, sourceId: String, at: Long, item: JSONObject): JSONObject {
        val seq = state.getLong("last") + 1
        val event = json("type" to "source.event", "sourceId" to sourceId, "at" to at, "seq" to seq, "item" to item)
        state.getJSONArray("events").put(event)
        state.put("last", seq)
        return event
    }

    @Synchronized
    fun replay(ack: Long): List<JSONObject> = snapshot().getJSONArray("events").objects()
        .filter { it.getLong("seq") > ack }

    @Synchronized
    fun acknowledge(seq: Long) {
        val state = snapshot()
        val last = state.getLong("last")
        if (seq < 0) return
        val events = state.getJSONArray("events").objects()
        val pending = events.filter { it.getLong("seq") > seq }
        if (events.size != pending.size || seq > last) {
            // Brain 会在重连时重新确认游标，重复发送已确认的事件也会去重。
            state.put("last", maxOf(last, seq)).put("events", JSONArray(pending))
            writeAck(state.toString())
        }
    }
}
