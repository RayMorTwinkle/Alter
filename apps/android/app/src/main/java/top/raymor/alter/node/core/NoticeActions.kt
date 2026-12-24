package top.raymor.alter.node.core

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

internal class NoticeAction(val declaration: JSONObject) {
    val id = declaration.getString("id")
    val label = declaration.getString("label")
    val style = declaration.optString("style")
    val enabled = !declaration.optBoolean("disabled")
    val keepOpen = declaration.optBoolean("keepOpen")
    val stream = declaration.getString("type") == "stream"
    private val target = declaration.getJSONObject(if (stream) "stream" else "invoke")
    val path = if (stream) listOf("api", "nodes", target.getString("nodeId"), "streams",
        target.getString("pluginId"), target.getString("streamId"))
    else listOf("api", "nodes", target.getString("nodeId"), "plugins", target.getString("pluginId"),
        "tools", target.getString("tool"))

    init {
        require(declaration.getString("type") in listOf("stream", "invoke"))
        require(path.none { it.isBlank() || it == "." || it == ".." })
    }

    suspend fun invoke(pair: Pairing) {
        check(!stream && enabled)
        val body = target.optJSONObject("args") ?: JSONObject()
        val request = pair.request(path).post(body.toString().toRequestBody("application/json".toMediaType())).build()
        actionHttp.newCall(request).await { check(it.isSuccessful) }
    }
}

internal val actionHttp = nodeHttp.newBuilder().retryOnConnectionFailure(false)
    .pingInterval(15, java.util.concurrent.TimeUnit.SECONDS).build()

internal fun Pairing.request(path: List<String>): Request.Builder {
    val url = origin(server).toHttpUrl().newBuilder().apply { path.forEach { addPathSegment(it) } }.build()
    return Request.Builder().url(url).header("Authorization", "Bearer $token")
}

internal fun JSONObject.actions() = optJSONArray("actions")?.objects().orEmpty()
    .mapNotNull { runCatching { NoticeAction(it) }.getOrNull() }
