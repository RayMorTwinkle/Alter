@file:Suppress("DEPRECATION")
package top.raymor.alter.node.phone

import top.raymor.alter.node.core.nodeHash
import android.content.Context
import android.telecom.TelecomManager
import android.os.SystemClock.elapsedRealtime
import java.util.concurrent.atomic.AtomicLong
import android.telephony.TelephonyManager
import android.util.Base64
import android.util.Log
import kotlinx.coroutines.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import top.raymor.alter.node.core.*

internal class AiAnswer(private val scope: CoroutineScope, private val audio: CallAudio,
                        private val source: PhoneSource, private val paired: () -> Pairing?) {
    private val prefs = audio.app.getSharedPreferences("ai-answer", Context.MODE_PRIVATE)
    private val phone = audio.app.getSystemService(TelephonyManager::class.java)
    private var timer: Job? = null
    private var scheduled: String? = null
    private var active: Job? = null
    private var current: String? = null

    fun enabled() = paired()?.let { prefs.getString("owner", null) == nodeHash(it.token) } == true
    fun greeting() = prefs.getString("phone.greeting", null) ?: "机主现在不方便接听，请问有什么事需要转达？"
    fun instructions() = prefs.getString("phone.instructions", null).orEmpty()
    fun seconds() = prefs.getString("phone.autoSeconds", "0")!!

    fun toggle(key: String, on: Boolean): Boolean {
        if (key != "phone.aiAnswer") return false
        prefs.edit().putString("owner", if (on) nodeHash(requireNotNull(paired()).token) else null).apply()
        if (!on) cancel()
        return true
    }
    fun reset() { cancel(); prefs.edit().clear().apply() }
    fun change(key: String, text: String) {
        when (key) {
            "phone.greeting" -> require(text.length in 1..100)
            "phone.instructions" -> require(text.length <= 500)
            "phone.autoSeconds" -> {
                require(text == "0" || text.toIntOrNull() in 5..60)
                timer?.cancel()
            }
            else -> error("unknown setting")
        }
        prefs.edit().putString(key, text).apply()
    }

    fun ring(ref: String) {
        if (!enabled() || scheduled == ref || seconds() == "0") return
        scheduled = ref
        timer?.cancel()
        timer = scope.launch {
            delay(seconds().toLong() * 1000)
            if (isActive) start(ref)
        }
    }
    fun cancel() {
        timer?.cancel()
        active?.cancel()
    }
    suspend fun take(ref: String? = null): Boolean {
        if (ref != null && ref != current) return false
        timer?.cancel()
        val job = active ?: return false
        job.cancelAndJoin()
        return true
    }

    suspend fun tool(call: HubFrame.Call): ToolOutput {
        val ref = (call.args as? JSONObject)?.optString("ref").orEmpty()
        if (call.effect != "irreversible" || ref.isBlank()) return ToolOutput("无效操作", true)
        return if (call.tool == "phone_takeover") {
            if (take(ref)) ToolOutput("AI 已停止，请在手机上通话。") else ToolOutput("代接已结束", true)
        } else start(ref)
    }

    private suspend fun start(ref: String): ToolOutput {
        val pair = paired()
        if (pair == null || !enabled() || active != null || current != null)
            return ToolOutput("请检查 AI 代接开关或当前通话。", true)
        current = ref
        val ready = CompletableDeferred<ToolOutput>()
        val api = AnswerApi(pair, ref, greeting(), instructions())
        active = scope.launch(start = CoroutineStart.LAZY) {
            var accepted = false
            var started = false
            var routed = false
            var start = System.currentTimeMillis()
            try {
                check(source.ringId() == ref && phone.callState == TelephonyManager.CALL_STATE_RINGING)
                val opening = withTimeout(8000) { api.prepare() }
                check(enabled() && source.ringId() == ref)
                audio.recording?.route(true)
                routed = true
                withContext(Dispatchers.IO) {
                    val lastTurn = AtomicLong(elapsedRealtime())
                    val registered = CompletableDeferred<Unit>()
                    val loop = AnswerPcm(this) { pcm, emit ->
                        lastTurn.set(elapsedRealtime())
                        registered.await()
                        api.turn(pcm, emit)
                    }
                    audio.run(true, loop.playback, privateMic = true, ready = {
                        started = true
                        lastTurn.set(elapsedRealtime())
                        loop.greet(opening)
                        launch {
                            api.control("start")
                            registered.complete(Unit)
                            ready.complete(ToolOutput("AI 代接中"))
                        }
                    }, beforeAnswer = { check(source.ringId() == ref && enabled()) },
                        accepted = {
                            accepted = true
                            start = System.currentTimeMillis()
                        }) { frame ->
                        if (elapsedRealtime() - lastTurn.get() > 75000) throw CallAudio.Failure("idle")
                        loop.rx(frame)
                    }
                }
            } catch (e: Exception) {
                if (isActive) {
                    Log.w(CallAudio.TAG, "AI stopped: ${e.javaClass.simpleName}")
                    if (accepted && e.message != "speaker_active") runCatching {
                        if (phone.callState == TelephonyManager.CALL_STATE_OFFHOOK)
                            audio.app.getSystemService(TelecomManager::class.java).endCall()
                    }
                }
            } finally {
                ready.complete(ToolOutput("未确认代接，请检查通话、权限、网络及语音额度。", true))
                withContext(NonCancellable) {
                    if (routed) runCatching { audio.recording?.route(false) }
                }
                current = null
                active = null
                if (started) scope.launch(Dispatchers.IO) {
                    runCatching { api.control("finish") }
                    while (paired()?.token == pair.token && System.currentTimeMillis() - start < 43200000 &&
                        runCatching { phone.callState }.getOrNull() == TelephonyManager.CALL_STATE_OFFHOOK) delay(1000)
                    val end = System.currentTimeMillis()
                    delay(3500)
                    if (paired()?.token == pair.token)
                        audio.recording?.callId(start, end)?.let { id -> runCatching { api.control("link", id) } }
                }
            }
        }
        active!!.start()
        return ready.await()
    }
}

internal class AnswerApi(private val pair: Pairing, private val id: String,
                         private val greeting: String, private val instructions: String) {
    private fun request(op: String, fields: JSONObject) = actionHttp.newCall(
        pair.request(listOf("api", "node", "plugins", PhoneInventory.ID, "upload", "answer"))
            .post(fields.put("op", op).put("id", id).toString().toRequestBody("application/json".toMediaType())).build())

    suspend fun prepare() = request("prepare", json("greeting" to greeting)).await {
        check(it.isSuccessful)
        val source = it.body!!.source()
        check(!source.request(1440001))
        source.readByteArray().also { bytes -> check(bytes.isNotEmpty() && bytes.size % 2 == 0) }
    }

    suspend fun control(op: String, call: String? = null) = request(op, json("greeting" to greeting, "callId" to call))
        .await { check(it.isSuccessful) }

    suspend fun turn(pcm: ByteArray, emit: suspend (ByteArray) -> Unit) {
        val job = currentCoroutineContext().job
        val start = System.nanoTime()
        val fields = json("instructions" to instructions, "pcm" to Base64.encodeToString(pcm, Base64.NO_WRAP))
        request("turn", fields).await {
            check(it.isSuccessful)
            val input = it.body!!.source()
            var first = true
            while (input.request(480)) {
                if (first) {
                    first = false
                    Log.i(CallAudio.TAG, "AI first PCM ms=${(System.nanoTime()-start)/1000000} ${it.header("Server-Timing")}")
                }
                val bytes = input.readByteArray(480)
                runBlocking(job) { emit(bytes) }
            }
            val tail = input.readByteArray()
            if (tail.isNotEmpty()) runBlocking(job) { emit(tail) }
        }
    }
}
