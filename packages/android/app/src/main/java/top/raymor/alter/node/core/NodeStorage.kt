package top.raymor.alter.node.core

import android.content.Context
import android.os.Build
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException

internal class Pairing(
    val id: String,
    val server: String,
    val name: String,
    val token: String,
    val cookie: String,
    val brainId: String? = null,
) {
    val userId get() = token.substringBefore('.')

    fun withMetadata(name: String = this.name, brainId: String? = this.brainId) =
        Pairing(id, server, name, token, cookie, brainId)

    fun toJson() = json("server" to server, "name" to name, "token" to token, "cookie" to cookie, "brainId" to brainId)
}

internal val nodeHttp = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .connectTimeout(15, TimeUnit.SECONDS).callTimeout(35, TimeUnit.SECONDS).build()

internal suspend fun <T> Call.await(use: (Response) -> T): T = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)
        override fun onResponse(call: Call, response: Response) {
            response.use {
                if (continuation.isActive) {
                    val result = runCatching { use(it) }
                    continuation.resumeWith(result)
                }
            }
        }
    })
}

internal class InvalidOrigin(val reason: NodeMessage) : IllegalArgumentException(reason.hans)

internal fun origin(input: String): String {
    val trimmed = input.trim()
    val normalized = when {
        trimmed.startsWith("wss://", true) -> "https://" + trimmed.substring(6)
        trimmed.startsWith("ws://", true) -> "http://" + trimmed.substring(5)
        else -> trimmed
    }
    val url = normalized.toHttpUrlOrNull() ?: throw InvalidOrigin(NodeMessage(
        "请输入网关地址，例如 https://alter.example.com", "請輸入網關地址，例如 https://alter.example.com"))
    if (url.encodedUsername.isNotEmpty() || url.encodedPassword.isNotEmpty() || url.encodedPath != "/" ||
        url.query != null || url.fragment != null) {
        throw InvalidOrigin(NodeMessage("网关地址只应包含协议、主机和端口", "網關地址只應包含協議、主機和端口"))
    }
    if (!url.isHttps && url.host !in setOf("127.0.0.1", "::1", "localhost")) {
        throw InvalidOrigin(NodeMessage(
            "明文连接仅允许本机回环地址（127.0.0.1、localhost 或 [::1]），请使用 HTTPS 网关地址重新配对",
            "明文連接僅允許本機回環地址（127.0.0.1、localhost 或 [::1]），請使用 HTTPS 網關地址重新配對"))
    }
    return url.toString().removeSuffix("/")
}

internal data class RecordedOutage(val from: Long, val to: Long?, val reason: NodeMessage?, val issue: ConnectionIssue? = null) {
    fun render(text: SettingsText) = Outage(from, to, reason?.render(text), issue)
}

internal fun MutableList<RecordedOutage>.recordOutage(online: Boolean, reason: NodeMessage?, issue: ConnectionIssue?, now: Long) {
    val open = lastOrNull()?.takeIf { it.to == null }
    when {
        online && open != null -> this[lastIndex] = open.copy(to = maxOf(open.from, now))
        !online && open == null -> add(RecordedOutage(now, null, reason, issue))
        !online && open != null && issue != null && open.issue != null && issue != open.issue -> {
            val at = maxOf(open.from, now)
            this[lastIndex] = open.copy(to = at)
            add(RecordedOutage(at, null, reason, issue))
        }
        !online && open != null && reason != null && (issue != null || open.issue == null) -> {
            this[lastIndex] = open.copy(reason = reason, issue = issue)
        }
    }
}

internal class NodeStorage(context: Context) {
    private val prefs = context.getSharedPreferences("node", Context.MODE_PRIVATE)
    // Reuse the confirmations saved by the native settings page.
    private val uiPrefs = context.getSharedPreferences("ui", Context.MODE_PRIVATE)
    private val identity = prefs.getString("id", null) ?: UUID.randomUUID().toString().also {
        prefs.edit().putString("id", it).apply()
    }
    val locale = NodeLocalePreference(
        { prefs.getString("locale", null) },
        { prefs.edit().putString("locale", it).apply() },
    )
    val outbox = SourceOutbox(
        { prefs.getString("source_outbox", null) },
        { check(prefs.edit().putString("source_outbox", it).commit()) },
        { prefs.edit().putString("source_outbox", it).apply() },
    )

    fun pairing(): Pairing? = prefs.getString("pairing", null)?.let {
        val data = JSONObject(it)
        Pairing(identity, data.getString("server"), data.getString("name"), data.getString("token"),
            data.getString("cookie"), data.string("brainId"))
    }

    suspend fun exchange(server: String, code: String, name: String): Pairing {
        val s = SettingsText(preference = locale.tag)
        val base = origin(server)
        val device = name.trim().ifEmpty { Build.MODEL }
        val request = Request.Builder().url("$base/gateway/device/pair").post(
            json("code" to code.trim(), "name" to device).toString().toRequestBody("application/json".toMediaType()),
        ).build()
        return nodeHttp.newCall(request).await { response ->
            if (!response.isSuccessful) error(when (response.code) {
                400 -> s.text("配对码无效、已过期或已使用，请在网页重新生成", "配對碼無效、已過期或已使用，請在網頁重新生成")
                429 -> s.text("配对尝试过多，请稍后再试", "配對嘗試過多，請稍後再試")
                else -> s.text("网关配对失败（HTTP ${response.code}）", "網關配對失敗（HTTP ${response.code}）")
            })
            val result = JSONObject(response.body?.string().orEmpty())
            val token = result.string("nodeToken") ?: error(s.text("网关未发放节点令牌，请先完成 Brain 初始化",
                "網關未發放節點令牌，請先完成 Brain 初始化"))
            val user = result.optJSONObject("user")?.string("id")
            require(user != null && token.substringBefore('.') == user && token.substringAfter('.', "").isNotEmpty()) {
                s.text("网关返回的节点凭证无效", "網關返回的節點憑證無效")
            }
            val cookie = response.headers("Set-Cookie").firstOrNull { value ->
                value.substringBefore(';').substringAfter('=', "") == result.string("sessionToken")
            } ?: error(s.text("网关未返回网页会话 Cookie", "網關未返回網頁會話 Cookie"))
            val responseOrigin = origin(result.getString("server"))
            require(!base.startsWith("https://") || responseOrigin.startsWith("https://")) {
                s.text("网关返回了降级的协议", "網關返回了降級的協議")
            }
            Pairing(identity, responseOrigin, device, token, cookie, result.string("nodeId"))
        }
    }

    fun save(pairing: Pairing?) {
        val edit = prefs.edit().remove("source_outbox").remove("outages").remove("tracked_at").remove("heartbeat_at")
        if (pairing == null) edit.remove("pairing")
        else edit.putString("pairing", pairing.toJson().toString())
        check(edit.commit())
    }

    fun saveMetadata(pairing: Pairing) {
        prefs.edit().putString("pairing", pairing.toJson().toString()).apply()
    }

    val confirmedVivo: Set<String> get() = uiPrefs.getStringSet(VIVO_CONFIRMED, emptySet()).orEmpty()

    fun setVivoConfirmed(id: String, confirmed: Boolean) {
        val next = if (confirmed) confirmedVivo + id else confirmedVivo - id
        uiPrefs.edit().putStringSet(VIVO_CONFIRMED, next).apply()
    }

    fun observeVivoConfirmations(onChange: () -> Unit): () -> Unit {
        val listener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            if (key == VIVO_CONFIRMED) onChange()
        }
        uiPrefs.registerOnSharedPreferenceChangeListener(listener)
        return { uiPrefs.unregisterOnSharedPreferenceChangeListener(listener) }
    }

    var phoneEnabled: Boolean
        get() = prefs.getBoolean("phone_enabled", false)
        set(value) { check(prefs.edit().putBoolean("phone_enabled", value).commit()) }

    var hitEnabled: Boolean
        get() = prefs.getBoolean("hit_enabled", true)
        set(value) {
            if (hitEnabled == value) return
            val edit = prefs.edit().putBoolean("hit_enabled", value)
            if (!value) edit.putLong("hit_source_generation", hitSourceGeneration + 1)
            check(edit.commit())
        }

    // Carry forward the old opt-out as a default. The Brain owns subsequent source changes.
    val hitSourceWasDisabled: Boolean get() = !prefs.getBoolean("hit_source_enabled", true)
    val hitSourceGeneration: Long get() = prefs.getLong("hit_source_generation", 0)

    fun updateOutages(online: Boolean, reason: NodeMessage?, now: Long = System.currentTimeMillis(), issue: ConnectionIssue? = null): Pair<List<RecordedOutage>, Double?> {
        // Tracking starts at the first successful connection; connecting before that is not an outage.
        if (!prefs.contains("tracked_at") && !online) return emptyList<RecordedOutage>() to null
        val since = prefs.getLong("tracked_at", now)
        val cutoff = maxOf(since, now - 86_400_000L)
        val outages = JSONArray(prefs.getString("outages", "[]")).objects()
            .map {
                val reasonText = it.string("reason")?.let { hans -> NodeMessage(hans, it.string("reason_hant") ?: hans) }
                RecordedOutage(it.getLong("from"), if (it.has("to")) it.getLong("to") else null, reasonText,
                    ConnectionIssue.entries.firstOrNull { kind -> kind.name == it.string("issue") })
            }
            .toMutableList()
        outages.recordOutage(online, reason, issue, now)
        prefs.edit().putLong("tracked_at", since).putString("outages", JSONArray(outages.map {
            json("from" to it.from, "to" to it.to, "issue" to it.issue?.name, "reason" to it.reason?.hans,
                "reason_hant" to it.reason?.hant?.takeIf { hant -> hant != it.reason.hans })
        }).toString()).apply()
        val duration = now - cutoff
        val downtime = outages.sumOf { ((it.to ?: now) - maxOf(cutoff, it.from)).coerceAtLeast(0) }
        return outages.asReversed().filter { it.to == null || it.to > cutoff } to if (duration < 60_000) null else (1.0 - downtime.toDouble() / duration).coerceIn(0.0, 1.0)
    }

    fun wasOnlineAt(): Long = prefs.getLong("heartbeat_at", 0)
    fun heartbeat(at: Long) { prefs.edit().putLong("heartbeat_at", at).apply() }

    private companion object {
        const val VIVO_CONFIRMED = "vivo_confirmed"
    }
}
