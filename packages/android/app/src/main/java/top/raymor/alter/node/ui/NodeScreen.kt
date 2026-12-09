package top.raymor.alter.node.ui

import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import top.raymor.alter.node.core.Connection
import top.raymor.alter.node.core.KeepAliveCheck
import top.raymor.alter.node.core.Node
import top.raymor.alter.node.core.NodeController
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun NodeScreen(node: NodeController, s: Strings) {
    val t = LocalTokens.current
    val state by node.state.collectAsState()
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var checks by remember { mutableStateOf<List<KeepAliveCheck>?>(null) }
    var confirm by remember { mutableStateOf<Triple<String, String, () -> Unit>?>(null) }

    suspend fun recheck() { checks = node.runKeepAliveChecks() }
    LaunchedEffect(Unit) { recheck() }

    fun fix(id: String) = scope.launch {
        if (node.fixKeepAlive(id) != null) runCatching {
            Node.keepAliveSettings(context, id)?.let { context.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
        }
        recheck()
    }

    Column(Modifier.fillMaxSize().background(t.paper).verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(start = Dims.gutter, end = Dims.gutter, bottom = 48.dp)) {
            Section(s.connection) {
                val label = when (state.connection) { Connection.Online -> s.online; Connection.Connecting -> s.connecting; Connection.Offline -> s.offline }
                ListRow(
                    title = state.name ?: "Android",
                    titleSmall = state.server?.removePrefix("https://"),
                    meta = state.lastError?.takeIf { state.connection != Connection.Online } ?: (label + (state.onlineRatio24h?.let { " · " + s.onlineRatio((it * 100).toInt()) } ?: "")),
                    alert = state.connection == Connection.Offline && state.lastError != null,
                    dot = connectionColor(state.connection),
                )
                val recent = state.outages.take(5)
                if (recent.isEmpty()) ListRow(title = s.noOutages, divider = true)
                recent.forEach { o ->
                    val fmt = SimpleDateFormat("MM-dd HH:mm", Locale.getDefault())
                    val dur = o.to?.let { duration(it - o.from) } ?: s.ongoing
                    ListRow(title = s.outage(fmt.format(Date(o.from)), dur), meta = o.reason, divider = true)
                }
            }

            KeepAliveSection(checks, s, onFix = { ids -> scope.launch { ids.forEach { node.fixKeepAlive(it) }; recheck() } }, onSettings = { fix(it) })

            Section(s.plugins) {
                state.plugins.forEachIndexed { i, p ->
                    val status = s.pluginStatus[p.status] ?: p.status
                    ListRow(
                        title = if (p.id == "hit") s.hitName else p.name,
                        meta = listOfNotNull(status, p.detail).joinToString(" · "),
                        dot = when (p.status) { "ok" -> t.ok; "off" -> t.faint; else -> t.accent },
                        alert = p.status == "error" || p.status == "needs_setup",
                        divider = i > 0,
                    ) {
                        Switch(
                            checked = p.enabled,
                            onCheckedChange = { on -> scope.launch { node.setPluginEnabled(p.id, on) } },
                            colors = SwitchDefaults.colors(checkedTrackColor = t.ink, checkedThumbColor = t.onInk, uncheckedTrackColor = t.fillStrong, uncheckedThumbColor = t.surface, uncheckedBorderColor = t.fillStrong),
                        )
                    }
                    p.mirror?.let { m ->
                        ListRow(title = s.mirror(m.chats, m.messages, m.files, bytes(m.bytes)), divider = true) {
                            Btn(s.clearMirror, BtnKind.Text) { confirm = Triple(s.clearMirrorConfirm, s.clearMirror) { scope.launch { node.clearHitMirror() } } }
                        }
                    }
                }
            }

            Spacer(Modifier.size(24.dp))
            Row(Modifier.fillMaxWidth()) {
                Btn(s.unpair, BtnKind.Text) { confirm = Triple(s.unpairConfirm, s.unpair) { scope.launch { node.unpair() } } }
            }
        }
    }

    confirm?.let { (text, label, run) ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            text = { Text(text, style = Type.body, color = t.ink2) },
            confirmButton = { Btn(label, BtnKind.Primary) { confirm = null; run() } },
            dismissButton = { Btn(s.cancel, BtnKind.Text) { confirm = null } },
            containerColor = t.surface,
        )
    }
}

private fun duration(ms: Long): String {
    val m = ms / 60_000
    return when {
        m < 1 -> "${ms / 1000}s"
        m < 60 -> "${m}m"
        else -> "${m / 60}h ${m % 60}m"
    }
}

private fun bytes(n: Long): String = when {
    n >= 1L shl 30 -> String.format(Locale.US, "%.1f GB", n / (1L shl 30).toDouble())
    n >= 1L shl 20 -> String.format(Locale.US, "%.1f MB", n / (1L shl 20).toDouble())
    else -> "${n / 1024} KB"
}

private val limitKeys = listOf("doze", "RUN_ANY_IN_BACKGROUND", "RUN_IN_BACKGROUND", "bucket", "battery")

/** Groups raw checks per app in plain words: one aggregated "system limits" row, notifications, vivo manual items. */
@Composable
private fun KeepAliveSection(checks: List<KeepAliveCheck>?, s: Strings, onFix: (List<String>) -> Unit, onSettings: (String) -> Unit) {
    val t = LocalTokens.current
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("ui", android.content.Context.MODE_PRIVATE) }
    var confirmed by remember { mutableStateOf(prefs.getStringSet("vivo_confirmed", emptySet())!!.toSet()) }
    fun confirm(id: String) {
        confirmed = confirmed + id
        prefs.edit().putStringSet("vivo_confirmed", confirmed).apply()
    }
    val byId = checks.orEmpty().associateBy { it.id }
    val root = byId["root"]?.ok == true
    val allFixable = checks.orEmpty().filter { !it.ok && it.fix == "auto" }.map { it.id }

    Section(s.keepAlive, s.keepAliveHint, action = if (allFixable.size > 1) {
        { Btn(s.fixAll, BtnKind.Text) { onFix(allFixable) } }
    } else null) {
        if (checks == null) { ListRow(title = s.checking); return@Section }
        ListRow(title = s.rootTitle, meta = if (root) s.rootOk else s.rootMissing, dot = if (root) t.ok else t.accent, alert = !root)
        for ((key, label) in listOf("node" to s.appName, "hit" to s.hitName)) {
            byId["$key.installed"]?.let { ListRow(title = label, meta = it.detail, dot = t.accent, alert = true, divider = true); continue }
            val limits = limitKeys.mapNotNull { byId["$key.$it"] }
            val bad = limits.filter { !it.ok }
            ListRow(
                title = s.limits, titleSmall = label, divider = true,
                meta = when { bad.isEmpty() -> s.limitsOk; root -> s.limitsBad(bad.size); else -> s.limitsNoRoot },
                dot = if (bad.isEmpty()) t.ok else t.accent, alert = bad.isNotEmpty(),
            ) {
                val auto = bad.filter { it.fix == "auto" }.map { it.id }
                if (auto.isNotEmpty()) Btn(s.fix) { onFix(auto) }
                else bad.firstOrNull { it.fix == "settings" }?.let { c -> Btn(s.openSettings) { onSettings(c.id) } }
            }
            if (key == "node") byId["node.notifications"]?.let { c ->
                ListRow(title = s.notifications, titleSmall = label, divider = true, dot = if (c.ok) t.ok else t.accent, alert = !c.ok) {
                    if (!c.ok) Btn(s.openSettings) { onSettings(c.id) }
                }
            }
            for ((suffix, title) in listOf("vivo_background" to s.vivoBackground, "vivo_autostart" to s.vivoAutostart)) {
                val c = byId["$key.$suffix"] ?: continue
                val ok = c.id in confirmed
                ListRow(title = title, titleSmall = label, divider = true, meta = if (ok) s.vivoConfirmed else s.vivoHint, dot = if (ok) t.ok else t.faint) {
                    Btn(s.openSettings, if (ok) BtnKind.Text else BtnKind.Plain) { onSettings(c.id) }
                    if (!ok) Btn(s.confirm, BtnKind.Text) { confirm(c.id) }
                }
            }
        }
    }
}
