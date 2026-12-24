package top.raymor.alter.node.core

import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.net.URI
import java.util.Locale

internal fun nodeWebOrigin(raw: String): String? {
    val uri = runCatching { URI(raw) }.getOrNull() ?: return null
    if (uri.host == null || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null ||
        uri.rawPath !in listOf("", "/") || uri.rawAuthority.endsWith(':')
    ) return null
    return raw.toHttpUrlOrNull()?.toString()?.removeSuffix("/")
}

internal fun isNodeWebSource(server: String, source: String, mainFrame: Boolean): Boolean {
    val expected = nodeWebOrigin(server) ?: return false
    return mainFrame && expected == nodeWebOrigin(source)
}

internal fun WebView.installNodeBridge(server: String, nodeId: String, node: NodeController, scope: CoroutineScope) {
    val origin = nodeWebOrigin(server) ?: return
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
        !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
    ) return
    val origins = setOf(origin)
    val channel = "__alterNodeNative"
    WebViewCompat.addWebMessageListener(this, channel, origins) { _, message, source, mainFrame, reply ->
        val sourceOrigin = source.toString()
        if (!isNodeWebSource(server, sourceOrigin, mainFrame)) return@addWebMessageListener
        val request = runCatching { JSONObject(message.data.orEmpty()) }.getOrNull() ?: return@addWebMessageListener
        if (request.has("locale")) {
            val tag = request.string("locale") ?: return@addWebMessageListener
            scope.launch { node.setLocale(sourceOrigin, nodeId, tag) }
            return@addWebMessageListener
        }
        val id = request.string("id") ?: return@addWebMessageListener
        scope.launch {
            val text = SettingsText(preference = node.state.value.locale)
            val error = try {
                val item = request.string("item")
                val action = request.string("action")
                if (item == null || action == null) text.text("动作参数无效", "動作參數無效")
                else node.runLocalSetting(sourceOrigin, nodeId, item, action)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                text.text("执行动作失败，请重试", "執行動作失敗，請重試")
            }
            runCatching { reply.postMessage(json("id" to id, "error" to (error ?: JSONObject.NULL)).toString()) }
        }
    }
    val simplified = isSimplifiedChinese(node.state.value.locale, Locale.getDefault())
    WebViewCompat.addDocumentStartJavaScript(this, """
        (() => {
            if (window !== window.top || window.location.origin !== ${JSONObject.quote(origin)}) return;
            const native = window.$channel;
            if (!native) return;
            const pending = new Map();
            let serial = 0;
            let simplified = $simplified;
            native.onmessage = ({ data }) => {
                const { id, error } = JSON.parse(data);
                const resolve = pending.get(id);
                if (resolve) {
                    pending.delete(id);
                    resolve(error);
                }
            };
            window.AlterNode = {
                nodeId: ${JSONObject.quote(nodeId)},
                setLocale(tag) {
                    if (tag !== "hant" && tag !== "hans") return;
                    simplified = tag === "hans";
                    native.postMessage(JSON.stringify({ locale: tag }));
                },
                run(item, action) {
                    return new Promise(resolve => {
                        const id = String(++serial);
                        pending.set(id, resolve);
                        try {
                            native.postMessage(JSON.stringify({ id, item, action }));
                        } catch {
                            pending.delete(id);
                            resolve(simplified ? "无法连接原生节点" : "無法連接原生節點");
                        }
                    });
                },
            };
        })();
    """.trimIndent(), origins)
}
