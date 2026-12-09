package top.raymor.alter.node.ui

import android.annotation.SuppressLint
import android.net.Uri
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import top.raymor.alter.node.core.Connection
import top.raymor.alter.node.core.NodeController

/** Paired home: a slim native bar (connection + 節點) over the web app. */
@Composable
fun HomeScreen(node: NodeController, s: Strings) {
    val t = LocalTokens.current
    val state by node.state.collectAsState()
    var showNode by remember { mutableStateOf(false) }
    var web by remember { mutableStateOf<WebView?>(null) }

    BackHandler(enabled = showNode || web?.canGoBack() == true) {
        if (showNode) showNode = false else web?.goBack()
    }

    Column(Modifier.fillMaxSize().background(t.paper).systemBarsPadding()) {
        Row(Modifier.fillMaxWidth().height(44.dp).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            if (showNode) {
                Btn("‹ " + s.back, BtnKind.Text) { showNode = false }
                Spacer(Modifier.weight(1f))
                Text(s.node, style = Type.strong, color = t.ink)
                Spacer(Modifier.weight(1f))
                Spacer(Modifier.width(64.dp))
            } else {
                // The web app already shows "Alter"; the bar names this device instead.
                Text(state.name ?: s.appName, style = Type.small, color = t.muted)
                Spacer(Modifier.weight(1f))
                val label = when (state.connection) { Connection.Online -> s.online; Connection.Connecting -> s.connecting; Connection.Offline -> s.offline }
                val stuck = state.plugins.firstOrNull { it.enabled && it.status != "ok" }
                val attention = state.connection == Connection.Offline || stuck != null
                val text = if (state.connection == Connection.Online && stuck != null)
                    s.needsAttention(if (stuck.id == "hit") s.hitName else stuck.name) else s.node + " · " + label
                Row(
                    Modifier.clip(RoundedCornerShape(Dims.radiusS)).background(if (attention) t.accentSoft else t.fill)
                        .clickable { showNode = true }.padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(7.dp).clip(CircleShape).background(connectionColor(state.connection)))
                    Spacer(Modifier.width(6.dp))
                    Text(text, style = Type.small, color = if (attention) t.accent else t.ink2)
                }
            }
        }
        Box(Modifier.fillMaxSize()) {
            val server = state.server
            if (server != null) WebApp(server, node.webSession()) { web = it }
            if (showNode) Box(Modifier.fillMaxSize().background(t.paper)) { NodeScreen(node, s) }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun WebApp(server: String, cookie: String?, onReady: (WebView) -> Unit) {
    var pending by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        pending?.onReceiveValue(uris.toTypedArray()); pending = null
    }
    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
            val cookies = CookieManager.getInstance()
            cookies.setAcceptCookie(true)
            cookie?.split(";")?.map { it.trim() }?.filter { it.contains('=') }?.forEach { cookies.setCookie(server, it) }
            cookies.flush()
            WebView(ctx).apply {
                // wrap_content makes Chromium size the page to its content, so `height: 100%` collapses to 0.
                layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.mediaPlaybackRequiresUserGesture = false
                webViewClient = WebViewClient()
                webChromeClient = object : WebChromeClient() {
                    override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                        pending?.onReceiveValue(null)
                        pending = callback
                        picker.launch(params.acceptTypes.firstOrNull { it.isNotBlank() } ?: "*/*")
                        return true
                    }
                }
                cookies.setAcceptThirdPartyCookies(this, true)
                loadUrl(server)
                onReady(this)
            }
        },
    )
}
