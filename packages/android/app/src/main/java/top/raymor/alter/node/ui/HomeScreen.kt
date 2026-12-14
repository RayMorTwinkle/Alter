package top.raymor.alter.node.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.net.Uri
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceResponse
import android.webkit.WebResourceRequest
import android.webkit.WebView
import top.raymor.alter.node.BuildConfig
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import top.raymor.alter.node.core.Connection
import top.raymor.alter.node.core.ConnectionIssue
import top.raymor.alter.node.core.NodeController
import top.raymor.alter.node.core.installNodeBridge
import top.raymor.alter.node.core.nodeWebOrigin

/**
 * Paired home: a slim native bar over the web app. The pill switches the web app to 設置 → 節點 (no reload);
 * the native diagnostics page only appears when the web app can't be reached (or on demand while offline).
 */
@Composable
fun HomeScreen(node: NodeController, s: Strings) {
    val t = LocalTokens.current
    val state by node.state.collectAsState()
    var manual by remember { mutableStateOf(false) }
    var stale by remember { mutableStateOf(false) }
    var retryPageOnRecovery by remember { mutableStateOf(false) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var web by remember { mutableStateOf<WebView?>(null) }
    val online = state.connection == Connection.Online

    // A short blip shouldn't cover the page; only a connection that stays down does.
    LaunchedEffect(online) {
        if (online) {
            stale = false
            if (loadError != null || retryPageOnRecovery) web?.reload()
            retryPageOnRecovery = false
        } else {
            delay(15_000)
            stale = true
        }
    }
    LaunchedEffect(state.connectionIssue) {
        if (state.connectionIssue == ConnectionIssue.BrainOffline) retryPageOnRecovery = true
    }
    val showNode = manual || stale || loadError != null || state.connectionIssue in setOf(
        ConnectionIssue.BrainOffline, ConnectionIssue.PairingRejected, ConnectionIssue.ProtocolMismatch,
    )

    BackHandler(enabled = manual || web?.canGoBack() == true) {
        if (manual) manual = false else web?.goBack()
    }

    Column(Modifier.fillMaxSize().background(t.paper).systemBarsPadding()) {
        Row(Modifier.fillMaxWidth().height(44.dp).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            if (manual) {
                Btn("‹ " + s.back, BtnKind.Text) { manual = false }
                Spacer(Modifier.weight(1f))
            } else {
                // The web app already shows "Alter"; the bar names this device instead.
                Text(state.name ?: s.appName, style = Type.small, color = t.muted)
                Spacer(Modifier.weight(1f))
                val label = s.connectionLabel(state.connection, state.connectionIssue)
                val stuck = state.plugins.firstOrNull { it.enabled && it.status != "ok" }
                val shownConnection = if (state.connectionIssue != null) Connection.Offline else state.connection
                val attention = shownConnection == Connection.Offline || stuck != null
                val text = if (online && stuck != null)
                    s.needsAttention(if (stuck.id == "hit") s.hitName else stuck.name) else s.node + " · " + label
                Row(
                    Modifier.clip(RoundedCornerShape(Dims.radiusS)).background(if (attention) t.accentSoft else t.fill)
                        .clickable {
                            // Navigate inside the page: a reload would drop live notices and any call running in it.
                            if (online && loadError == null && web != null) web?.evaluateJavascript(
                                "dispatchEvent(new CustomEvent('alter-open',{detail:{view:'settings',section:'nodes'}}))", null)
                            else manual = true
                        }.padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(7.dp).clip(CircleShape).background(connectionColor(shownConnection)))
                    Spacer(Modifier.width(6.dp))
                    Text(text, style = Type.small, color = if (attention) t.accent else t.ink2)
                }
            }
        }
        Box(Modifier.fillMaxSize()) {
            val server = state.server
            if (server != null) key(server, state.nodeId) {
                WebApp(server, node.webSession(), state.nodeId, node, onLoad = { loadError = it }) { web = it }
            }
            if (showNode) Box(Modifier.fillMaxSize().background(t.paper)) {
                NodeScreen(node, s, loadError) { manual = false; if (loadError != null) web?.reload() }
            }
        }
    }
}

internal fun allowsWebMicrophone(server: String, source: String, resources: Array<String>): Boolean {
    val expected = nodeWebOrigin(server) ?: return false
    return resources.singleOrNull() == PermissionRequest.RESOURCE_AUDIO_CAPTURE && nodeWebOrigin(source) == expected
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun WebApp(server: String, cookie: String?, nodeId: String?, node: NodeController, onLoad: (String?) -> Unit, onReady: (WebView) -> Unit) {
    val scope = rememberCoroutineScope()
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        scope.launch { node.runKeepAliveChecks() }
    }
    var microphone by remember { mutableStateOf<PermissionRequest?>(null) }
    // Cancellation by WebView does not cancel the Activity permission dialog.
    var asking by remember { mutableStateOf(false) }
    fun eligible(request: PermissionRequest): Boolean {
        val current = node.state.value
        return current.server == server && current.nodeId == nodeId &&
            allowsWebMicrophone(server, request.origin.toString(), request.resources)
    }
    fun denyPending() {
        val request = microphone
        microphone = null
        request?.deny()
    }
    val askMicrophone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        asking = false
        val request = microphone
        microphone = null
        if (request != null) {
            if (granted && eligible(request)) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
            else request.deny()
        }
    }
    var pending by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        pending?.onReceiveValue(uris.toTypedArray()); pending = null
    }
    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
            val cookies = CookieManager.getInstance()
            cookies.setAcceptCookie(true)
            cookie?.let { cookies.setCookie(server, it) }
            cookies.flush()
            if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
            WebView(ctx).apply {
                // wrap_content makes Chromium size the page to its content, so `height: 100%` collapses to 0.
                layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                // Honor index.html's width=device-width, initial-scale=1 at the screen density.
                // Overview mode can shrink the entire page to fit overflowing content.
                settings.useWideViewPort = true
                settings.loadWithOverviewMode = false
                setInitialScale(0)
                settings.textZoom = (resources.configuration.fontScale * 100).toInt().coerceIn(100, 120)
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.mediaPlaybackRequiresUserGesture = false
                webViewClient = object : WebViewClient() {
                    private var failed: String? = null
                    override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                        denyPending()
                        failed = null
                    }
                    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                        if (request.isForMainFrame) failed = "${error.description} (${error.errorCode})"
                    }
                    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                        // The Hub serves an HTML fallback with this status. Reload it when the node recovers.
                        if (request.isForMainFrame && errorResponse.statusCode == 503) failed = "HTTP 503"
                    }
                    override fun onPageFinished(view: WebView, url: String?) { onLoad(failed) }
                }
                webChromeClient = object : WebChromeClient() {
                    override fun onPermissionRequest(request: PermissionRequest) {
                        when {
                            !eligible(request) || asking -> request.deny()
                            ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED ->
                                request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                            else -> {
                                microphone = request
                                asking = true
                                try {
                                    askMicrophone.launch(Manifest.permission.RECORD_AUDIO)
                                } catch (_: IllegalStateException) {
                                    asking = false
                                    denyPending()
                                }
                            }
                        }
                    }

                    override fun onPermissionRequestCanceled(request: PermissionRequest) {
                        if (microphone === request) microphone = null
                    }

                    override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                        pending?.onReceiveValue(null)
                        pending = callback
                        picker.launch(params.acceptTypes.firstOrNull { it.isNotBlank() } ?: "*/*")
                        return true
                    }
                }
                cookies.setAcceptThirdPartyCookies(this, true)
                if (nodeId != null) installNodeBridge(server, nodeId, node, scope)
                loadUrl(server)
                onReady(this)
            }
        },
        onRelease = { denyPending(); it.destroy() },
    )
}
