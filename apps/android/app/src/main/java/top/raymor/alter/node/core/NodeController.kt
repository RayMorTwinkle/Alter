package top.raymor.alter.node.core

import kotlinx.coroutines.flow.StateFlow

/** Boundary between node logic (core/, hit/) and the UI (ui/). The UI only talks to this. */
interface NodeController {
    val state: StateFlow<NodeState>

    /** Pair with a code from the web page 設置 → 我的電腦. Returns the error message on failure. */
    suspend fun pair(server: String, code: String, name: String): String?
    suspend fun unpair()
    /** Drops the current connection and dials again now instead of waiting for the backoff. */
    fun reconnect()

    /** Cookie for the embedded web app (from pairing), applied to the WebView before loading [NodeState.server]. */
    fun webSession(): String?
    suspend fun setLocale(sourceOrigin: String, nodeId: String, tag: String)
    suspend fun runLocalSetting(sourceOrigin: String, nodeId: String, item: String, action: String): String?

    suspend fun runKeepAliveChecks(): List<KeepAliveCheck>
    /** Applies a fix that needs no user action (root whitelists), or returns an Intent-able settings action id. */
    suspend fun fixKeepAlive(id: String): String?

    suspend fun setPluginEnabled(id: String, enabled: Boolean)
    suspend fun clearHitMirror()
}

data class NodeState(
    val paired: Boolean = false,
    val server: String? = null,
    val name: String? = null,
    val connection: Connection = Connection.Offline,
    val lastError: String? = null,
    /** Recent disconnects, newest first, for the keep-alive card. */
    val outages: List<Outage> = emptyList(),
    val onlineRatio24h: Double? = null,
    val plugins: List<PluginState> = emptyList(),
    val nodeId: String? = null,
    val locale: String? = null,
    val connectionIssue: ConnectionIssue? = null,
    val brain: BrainLink? = null,
    val noNetwork: Boolean = false,
)

enum class Connection { Offline, Connecting, Online }
enum class ConnectionIssue { HubUnreachable, BrainOffline, PairingRejected, ProtocolMismatch, Other }
data class BrainLink(val location: String, val name: String?, val platform: String?, val lastSeenAt: Long?)

data class Outage(val from: Long, val to: Long?, val reason: String?, val issue: ConnectionIssue? = null)

data class PluginState(
    val id: String,
    val name: String,
    val enabled: Boolean,
    /** ok | needs_setup | error | off */
    val status: String,
    val detail: String?,
    /** HIT: messages and files in the local mirror. */
    val mirror: MirrorStats? = null,
    val recording: Boolean = false,
    val aiAnswer: Boolean = false,
    val greeting: String = "",
    val instructions: String = "",
    val autoSeconds: String = "0",
)

data class MirrorStats(val chats: Int, val messages: Int, val files: Int, val bytes: Long)

data class KeepAliveCheck(
    val id: String,
    val title: String,
    val ok: Boolean,
    val detail: String?,
    /** auto: fixKeepAlive applies it with root; settings: fixKeepAlive returns a settings action; none: informational */
    val fix: String,
)
