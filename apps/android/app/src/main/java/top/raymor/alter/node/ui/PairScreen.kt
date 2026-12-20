package top.raymor.alter.node.ui

import android.os.Build
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import top.raymor.alter.node.core.NodeController

@Composable
fun PairScreen(node: NodeController, s: Strings, prefill: Pair<String?, String?> = null to null) {
    val t = LocalTokens.current
    val scope = rememberCoroutineScope()
    var server by remember { mutableStateOf(prefill.first ?: "https://alter.raymor.top") }
    var code by remember { mutableStateOf(prefill.second ?: "") }
    var name by remember { mutableStateOf(Build.MODEL ?: "Android") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    Column(
        Modifier.fillMaxSize().background(t.paper).systemBarsPadding().imePadding().verticalScroll(rememberScrollState()),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(Modifier.widthIn(max = 480.dp).fillMaxWidth().padding(horizontal = Dims.gutter, vertical = 48.dp)) {
            Text(s.pairTitle, style = Type.title, color = t.ink)
            Text(s.pairLead, style = Type.body, color = t.muted, modifier = Modifier.padding(top = 8.dp, bottom = 12.dp))
            Field(s.code, code, { code = it.uppercase() }, s.codeHint, mono = true,
                keyboard = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, keyboardType = KeyboardType.Ascii))
            Field(s.deviceName, name, { name = it })
            Field(s.server, server, { server = it.trim() }, mono = true, keyboard = KeyboardOptions(keyboardType = KeyboardType.Uri))
            if (error != null) Text(error!!, style = Type.small, color = t.accent, modifier = Modifier.padding(top = 14.dp))
            Spacer(Modifier.size(24.dp))
            Btn(if (busy) s.pairing else s.pair, BtnKind.Primary, enabled = !busy && code.isNotBlank() && server.isNotBlank(), modifier = Modifier.fillMaxWidth()) {
                busy = true; error = null
                scope.launch {
                    error = node.pair(server.trimEnd('/'), code.trim(), name.trim().ifEmpty { "Android" })
                    busy = false
                }
            }
        }
    }
}
