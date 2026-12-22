package top.raymor.alter.node.core

import android.content.Context
import android.content.Intent
import kotlinx.coroutines.CoroutineScope
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

internal fun nodeHash(value: String): String = MessageDigest.getInstance("SHA-256")
    .digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

internal interface PluginHost {
    val app: Context
    val scope: CoroutineScope
    val pairing: Pairing?
    val running: Boolean
    fun text(): SettingsText
    fun report()
    suspend fun refreshPlugins()
    fun cancelTools()
    fun pluginEnabled(id: String, default: Boolean): Boolean
    suspend fun storeEnabled(id: String, enabled: Boolean, invalidateSource: Boolean = false)
    fun sourceGeneration(id: String): Long
    suspend fun drain(source: String, active: () -> Boolean,
        pending: suspend () -> List<StagedSourceItem>, delivered: suspend (Long) -> Unit)
}

internal interface NodePlugin {
    val id: String
    val name: String
    val enabled: Boolean
    val keepAlivePackage: String? get() = null
    val streams: Map<String, NodeStream> get() = emptyMap()
    val source: JSONObject? get() = null
    fun report(): JSONObject
    fun state(): PluginState
    suspend fun execute(call: HubFrame.Call, pair: Pairing): ToolOutput
    fun settings(text: SettingsText, checks: List<KeepAliveCheck>?): SettingGroup
    suspend fun apply(request: HubFrame.SettingsApply)
    suspend fun localAction(action: String): String? = error("Unknown local action")

    /** Service lifetime includes disabled plugins. Child jobs in this scope end on service stop. */
    suspend fun start(scope: CoroutineScope)
    suspend fun setEnabled(enabled: Boolean)
    suspend fun poll() {}
    fun stop() {}
    suspend fun refresh() {}
    suspend fun pairingChanged() {}
    fun online() {}
    fun refreshPermissions(force: Boolean) {}
    suspend fun watchdog() {}
    fun debug(scope: CoroutineScope, intent: Intent) {}
}

internal class NodePluginRegistry(private val plugins: List<NodePlugin>) {
    private val byId = plugins.associateBy { it.id }
    init { require(byId.size == plugins.size) { "Duplicate node plugin id" } }

    operator fun get(id: String) = byId.getValue(id)
    val streams = plugins.flatMap { plugin ->
        plugin.streams.map { (key, stream) -> (plugin.id to key) to stream }
    }.toMap()
    val packages = plugins.mapNotNull { p -> p.keepAlivePackage?.let { p.id to it } }.toMap()
    val labels = plugins.filter { it.id in packages }.associate { it.id to it.name }

    fun inventory() = JSONArray(plugins.map { it.report() })
    // Wire order for source declarations is the reverse of the inventory order.
    fun sources() = JSONArray(plugins.asReversed().filter { it.enabled }.mapNotNull { it.source })
    fun states() = plugins.map { it.state() }
    fun settings(text: SettingsText, checks: List<KeepAliveCheck>?) = plugins.map { it.settings(text, checks) }

    // Each plugin checks its enabled state during execution and supplies its own disabled result.
    suspend fun execute(call: HubFrame.Call, pair: Pairing): ToolOutput =
        byId[call.adapter]?.execute(call, pair) ?: ToolOutput("状态：未知插件。", true)

    suspend fun setEnabled(id: String, enabled: Boolean) = byId.getValue(id).setEnabled(enabled)

    suspend fun start(scope: CoroutineScope) = plugins.forEach { it.start(scope) }
    fun stop() = plugins.forEach { it.stop() }
    suspend fun poll() {
        // Check external grants before a slow source read can suspend the poll loop.
        plugins.forEach { if (it.enabled) it.refreshPermissions(force = false) }
        plugins.forEach { if (it.enabled) it.poll() }
    }
    suspend fun refresh() = plugins.forEach { it.refresh() }
    suspend fun pairingChanged() = plugins.forEach { it.pairingChanged() }
    fun online() = plugins.forEach { if (it.enabled) it.online() }
    fun permissionsChanged() = plugins.forEach { it.refreshPermissions(force = true) }
    suspend fun watchdog() = plugins.forEach { if (it.enabled) it.watchdog() }
    fun debug(scope: CoroutineScope, intent: Intent) = plugins.forEach { it.debug(scope, intent) }
}
