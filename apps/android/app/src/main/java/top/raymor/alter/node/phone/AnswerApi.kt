package top.raymor.alter.node.phone

import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSource
import org.json.JSONException
import org.json.JSONObject
import top.raymor.alter.node.core.*

internal data class Prepared(val token: String, val expires: Long, val greeting: ByteArray, val apology: ByteArray)

internal class AnswerFailure(val stage: String, val code: String, detail: String? = null,
                            val status: Int? = null) : Exception(detail ?: describe(stage, code)) {
    fun json() = json("stage" to stage, "code" to code, "retryable" to false, "message" to message)

    companion object {
        private val stages = mapOf("prepare" to "准备", "start" to "接听", "asr" to "语音识别", "model" to "模型",
            "greeting" to "开场合成", "apology" to "道歉语合成", "tts" to "语音合成", "transport" to "网络",
            "playback" to "通话音频", "finish" to "收尾")
        private val codes = mapOf("revoked" to "未授权或已停用", "quota" to "额度已用完", "timeout" to "超时",
            "invalid" to "请求或响应无效", "unavailable" to "暂不可用", "upstream" to "上游服务出错")
        private fun describe(stage: String, code: String) = stages.getValue(stage) + "：" + codes.getValue(code)

        // Never surface arbitrary gateway text, including HTML or credential-bearing errors.
        fun remote(error: JSONObject?, status: Int? = null): AnswerFailure {
            val stage = error?.optString("stage")?.takeIf { it in stages } ?: "transport"
            val code = error?.optString("code")?.takeIf { it in codes } ?: when (status) {
                401, 403 -> "revoked"
                429 -> "quota"
                408, 504 -> "timeout"
                503 -> "unavailable"
                in 400..499 -> "invalid"
                else -> "upstream"
            }
            return AnswerFailure(stage, code, status = status)
        }

        fun local(e: Exception) = when (e) {
            is AnswerFailure -> e
            is SecurityException -> AnswerFailure("playback", "revoked")
            is InterruptedIOException -> AnswerFailure("transport", "timeout")
            is IOException -> AnswerFailure("transport", "unavailable")
            else -> AnswerFailure("playback", if (e.message == "idle") "timeout" else "unavailable", when (e.message) {
                "busy" -> "通话音频正在使用"
                "mute_failed" -> "无法确认麦克风静音"
                "capture_failed", "capture_stalled", "capture_silenced", "rx_route_lost" -> "无法读取通话音频"
                "idle" -> "75 秒未收到新的语句"
                "answer_timeout" -> "未能确认电话已接通"
                else -> "本机通话音频通路不可用"
            })
        }
    }
}

private fun pcm(data: String, stage: String): ByteArray {
    val bytes = try { Base64.getDecoder().decode(data) }
        catch (_: IllegalArgumentException) { throw AnswerFailure(stage, "invalid") }
    if (bytes.isEmpty() || bytes.size % 2 != 0 || Base64.getEncoder().encodeToString(bytes) != data)
        throw AnswerFailure(stage, "invalid")
    return bytes
}

internal fun prepared(body: JSONObject, id: String): Prepared {
    fun audio(key: String): ByteArray {
        val part = body.optJSONObject(key) ?: throw AnswerFailure(key, "invalid")
        if (part.opt("encoding") != "pcm_s16le" || part.opt("sampleRate") != 24000 || part.opt("channels") != 1)
            throw AnswerFailure(key, "invalid")
        return pcm(part.string("data") ?: throw AnswerFailure(key, "invalid"), key)
    }
    val token = body.string("preparationId")
    if (body.opt("ok") != true || body.opt("id") != id || token.isNullOrBlank()) throw AnswerFailure("prepare", "invalid")
    return Prepared(token, body.optLong("expiresAt", 0), audio("greeting"), audio("apology"))
}

internal fun readTurn(input: BufferedSource, turn: Int, emit: (ByteArray) -> Unit) {
    var seq = 0
    while (true) {
        val line = try { input.readUtf8LineStrict(2000000) } catch (e: EOFException) {
            if (input.buffer.size >= 2000000) throw AnswerFailure("tts", "invalid")
            throw e
        }
        val frame = try { JSONObject(line) } catch (_: JSONException) { throw AnswerFailure("tts", "invalid") }
        when (frame.opt("type")) {
            "audio" -> {
                if (frame.opt("seq") != seq++) throw AnswerFailure("tts", "invalid")
                emit(pcm(frame.string("data") ?: throw AnswerFailure("tts", "invalid"), "tts"))
            }
            "end" -> {
                if (seq == 0 || frame.opt("turn") != turn) throw AnswerFailure("tts", "invalid")
                return
            }
            "error" -> throw AnswerFailure.remote(frame.optJSONObject("error"))
            else -> throw AnswerFailure("tts", "invalid")
        }
    }
}

// Only a lost connection before any PCM allows a resend. The same immutable request is reused.
internal suspend fun receiveTurn(turn: Int, emit: suspend (ByteArray) -> Unit,
                                request: suspend ((Int, BufferedSource) -> Unit) -> Unit) {
    val job = currentCoroutineContext().job
    var audio = false
    repeat(2) { attempt ->
        try {
            job.ensureActive()
            request { status, input ->
                if (status != 204) readTurn(input, turn) { bytes ->
                    job.ensureActive()
                    audio = true
                    runBlocking(job) { emit(bytes) }
                }
            }
            return
        } catch (e: Exception) {
            job.ensureActive() // A newer utterance or takeover invalidates even a late HTTP 409.
            if (e !is IOException || audio || attempt != 0) throw AnswerFailure.local(e)
        }
    }
}

internal class AnswerApi(private val pair: Pairing, val id: String) {
    private companion object {
        val http = actionHttp.newBuilder().connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS).callTimeout(65, TimeUnit.SECONDS).build()
    }

    private suspend fun <T> post(body: JSONObject, consume: (Response) -> T): T {
        val request = pair.request(listOf("api", "node", "plugins", PhoneInventory.ID, "answer"))
            .header("Cache-Control", "no-store")
            .post(body.toString().toRequestBody("application/json".toMediaType())).build()
        return http.newCall(request).await { response ->
            if (response.code != 200 && !(response.code == 204 && body.optString("op") == "turn")) {
                val error = runCatching { JSONObject(response.peekBody(8192).string()).optJSONObject("error") }.getOrNull()
                throw AnswerFailure.remote(error, response.code)
            }
            consume(response)
        }
    }

    suspend fun prepare(ref: String, greeting: String, instructions: String) =
        post(json("id" to id, "op" to "prepare", "ringRef" to ref, "greeting" to greeting, "instructions" to instructions)) {
            val input = it.body!!.source()
            if (input.request(4000001)) throw AnswerFailure("prepare", "invalid")
            try { prepared(JSONObject(input.readUtf8()), id) }
            catch (_: JSONException) { throw AnswerFailure("prepare", "invalid") }
        }

    suspend fun control(body: JSONObject) = post(body) {
        val reply = runCatching { JSONObject(it.peekBody(8192).string()) }.getOrNull()
        if (reply?.opt("ok") != true) throw AnswerFailure("transport", "invalid")
    }

    suspend fun start(ref: String, token: String) =
        control(json("op" to "start", "id" to id, "ringRef" to ref, "preparationId" to token))
    suspend fun connected() = control(json("op" to "connected", "id" to id))

    suspend fun turn(turn: Int, voice: ByteArray, emit: suspend (ByteArray) -> Unit) {
        require(voice.size in 2..640000 && voice.size % 2 == 0)
        val body = json("op" to "turn", "id" to id, "turn" to turn, "pcm" to Base64.getEncoder().encodeToString(voice))
        receiveTurn(turn, emit) { read ->
            post(body) {
                if (it.code == 200 && it.header("Content-Type")?.substringBefore(';')?.trim() != "application/x-ndjson")
                    throw AnswerFailure("tts", "invalid")
                read(it.code, it.body!!.source())
            }
        }
    }
}
