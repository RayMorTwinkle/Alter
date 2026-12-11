package top.raymor.alter.node.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import top.raymor.alter.node.core.Connection
import top.raymor.alter.node.core.ConnectionIssue
import top.raymor.alter.node.core.NodeController
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Fallback shown when the web app can't be reached: why, recent outages, retry and re-pair.
 * Everything else (keep-alive, plugins, device name) lives in the web app's 設置 → 節點.
 */
@Composable
fun NodeScreen(node: NodeController, s: Strings, loadError: String?, onRetry: () -> Unit) {
    val t = LocalTokens.current
    val state by node.state.collectAsState()
    val scope = rememberCoroutineScope()
    var confirmUnpair by remember { mutableStateOf(false) }
    val offline = state.connection != Connection.Online
    val copy = s.connectionCopy(state, loadError)
    val rePair = state.connectionIssue == ConnectionIssue.PairingRejected

    Column(Modifier.fillMaxSize().background(t.paper).verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(start = Dims.gutter, end = Dims.gutter, top = 32.dp, bottom = 48.dp)) {
            Text(copy.title, style = Type.title, color = t.ink)
            Spacer(Modifier.size(8.dp))
            Text(copy.lead, style = Type.body, color = t.muted)
            state.brain?.lastSeenAt?.let { at ->
                val locale = when (state.locale) { "hans" -> Locale.SIMPLIFIED_CHINESE; "hant" -> Locale.TRADITIONAL_CHINESE; else -> Locale.getDefault() }
                Text(s.lastSeen(at, locale), style = Type.small, color = t.muted)
            }
            Spacer(Modifier.size(20.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (rePair) Btn(s.repair, BtnKind.Primary) { confirmUnpair = true }
                else {
                    Btn(s.retry, BtnKind.Primary) { node.reconnect(); onRetry() }
                    Spacer(Modifier.width(8.dp))
                    Btn(s.repair, BtnKind.Text) { confirmUnpair = true }
                }
            }

            Section(s.connection) {
                val label = s.connectionLabel(state.connection, state.connectionIssue)
                val reason = loadError?.takeIf { !offline } ?: state.lastError?.takeIf { offline }
                ListRow(
                    title = state.name ?: "Android",
                    titleSmall = state.server?.removePrefix("https://")?.removePrefix("http://"),
                    meta = listOfNotNull(reason ?: label, state.onlineRatio24h?.let { s.onlineRatio((it * 100).toInt()) }).joinToString(" · "),
                    alert = reason != null,
                    dot = connectionColor(if (state.connectionIssue != null) Connection.Offline else state.connection),
                )
                val recent = state.outages.take(5)
                if (recent.isEmpty()) ListRow(title = s.noOutages, divider = true)
                val fmt = remember { SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()) }
                recent.forEach { o ->
                    val dur = o.to?.let { duration(it - o.from) } ?: s.ongoing
                    ListRow(title = s.outage(fmt.format(Date(o.from)), dur), meta = o.reason, divider = true)
                }
            }
        }
    }

    if (confirmUnpair) AlertDialog(
        onDismissRequest = { confirmUnpair = false },
        text = { Text(s.unpairConfirm, style = Type.body, color = t.ink2) },
        confirmButton = { Btn(s.repair, BtnKind.Primary) { confirmUnpair = false; scope.launch { node.unpair() } } },
        dismissButton = { Btn(s.cancel, BtnKind.Text) { confirmUnpair = false } },
        containerColor = t.surface,
    )
}

private fun duration(ms: Long): String {
    val m = ms / 60_000
    return when {
        m < 1 -> "${ms / 1000}s"
        m < 60 -> "${m}m"
        else -> "${m / 60}h ${m % 60}m"
    }
}
