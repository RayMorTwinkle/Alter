@file:Suppress("DEPRECATION")
package top.raymor.alter.node.phone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.SystemClock.elapsedRealtime
import android.telecom.TelecomManager
import android.telephony.TelephonyManager
import android.util.Log
import android.widget.Toast
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import org.json.JSONObject
import top.raymor.alter.node.core.*

internal class AiAnswer(private val scope: CoroutineScope, private val audio: CallAudio,
                        private val source: PhoneSource, private val paired: () -> Pairing?) {
    private val prefs = audio.app.getSharedPreferences("ai-answer", Context.MODE_PRIVATE)
    private val phone = audio.app.getSystemService(TelephonyManager::class.java)
    private var timer: Job? = null
    private val rings = AnswerRings(prefs.getString("attempted", null))
    private var active: Job? = null
    private var current: AnswerState? = null
    private val outbox = audio.app.getSharedPreferences("ai-answer-receipts", Context.MODE_PRIVATE)
    private val receipts = AnswerReceipts(
        { outbox.all.mapValues { it.value as String } },
        { key, value -> check(outbox.edit().putString(key, value).commit()) }
    )
    private var delivery: Job? = null
    private val notices = audio.app.getSystemService(NotificationManager::class.java)
    private val channel = "ai-answer-failures"

    fun enabled() = paired()?.let { prefs.getString("owner", null) == nodeHash(it.token) } == true
    fun greeting() = prefs.getString("phone.greeting", null) ?: "机主现在不方便接听，请问有什么事需要转达？"
    fun instructions() = prefs.getString("phone.instructions", null).orEmpty()
    fun seconds() = prefs.getString("phone.autoSeconds", "0")!!

    fun toggle(key: String, on: Boolean): Boolean {
        if (key != "phone.aiAnswer") return false
        prefs.edit().putString("owner", if (on) nodeHash(requireNotNull(paired()).token) else null).apply()
        if (!on) cancel(takeover = true)
        return true
    }
    fun reset() { cancel(takeover = true); prefs.edit().clear().apply() }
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
        if (!enabled() || seconds() == "0" || !rings.schedule(ref)) return
        timer?.cancel()
        timer = scope.launch {
            delay(seconds().toLong() * 1000)
            if (isActive) start(ref, automatic = true)
        }
    }

    fun cancel(takeover: Boolean = false) {
        timer?.cancel()
        current?.stop(takeover)
        active?.cancel()
    }

    fun newRing() {
        // A second incoming call invalidates ownership of an OFFHOOK call.
        if (current?.accepted == true) cancel(takeover = true)
    }

    suspend fun take(ref: String? = null): Boolean {
        if (ref != null && ref != current?.id) return false
        val job = active
        cancel(takeover = true)
        job?.join()
        return job != null
    }

    suspend fun tool(call: HubFrame.Call): ToolOutput {
        val ref = (call.args as? JSONObject)?.optString("ref").orEmpty()
        if (call.effect != "irreversible" || ref.isBlank()) return ToolOutput("无效操作", true)
        return if (call.tool == "phone_takeover") {
            if (take(ref)) ToolOutput("AI 已停止，请在手机上通话。") else ToolOutput("代接已结束", true)
        } else start(ref)
    }

    private fun notifyFailure(title: String, reason: String) {
        runCatching {
            notices.createNotificationChannel(NotificationChannel(channel, "AI 代接", NotificationManager.IMPORTANCE_DEFAULT))
            check(notices.areNotificationsEnabled() && notices.getNotificationChannel(channel).importance != NotificationManager.IMPORTANCE_NONE)
            notices.notify(channel, 1, Notification.Builder(audio.app, channel)
                .setSmallIcon(android.R.drawable.stat_notify_error).setContentTitle(title)
                .setContentText(reason).setAutoCancel(true).build())
        }.onFailure { Toast.makeText(audio.app, "$title：$reason", Toast.LENGTH_LONG).show() }
    }

    fun flush() {
        val pair = paired() ?: return
        if (delivery?.isActive == true || outbox.all.isEmpty()) return
        delivery = scope.launch(Dispatchers.IO) {
            try {
                val owner = nodeHash(pair.token)
                receipts.drain(owner) { body ->
                    if (paired()?.token != pair.token) throw CancellationException()
                    withTimeout(10000) { AnswerApi(pair, body.getString("id")).control(body) }
                }
            } catch (e: Exception) {
                if (isActive) Log.w(CallAudio.TAG, "Pending AI receipt: ${e.javaClass.simpleName}")
            }
        }
    }

    fun forgetPairing() {
        delivery?.cancel()
        outbox.edit().clear().apply()
        reset()
    }

    private suspend fun queue(pair: Pairing, body: JSONObject) {
        if (paired()?.token != pair.token) return
        try {
            withContext(Dispatchers.IO) { receipts.remember(nodeHash(pair.token), body) }
            flush()
        } catch (e: Exception) {
            Log.w(CallAudio.TAG, "AI receipt unavailable: ${e.javaClass.simpleName}")
        }
    }

    private fun link(pair: Pairing, id: String, start: Long) = scope.launch {
        while (paired()?.token == pair.token && System.currentTimeMillis() - start < 43200000 &&
            runCatching { phone.callState }.getOrNull() == TelephonyManager.CALL_STATE_OFFHOOK) delay(1000)
        val end = System.currentTimeMillis()
        delay(3500)
        if (paired()?.token == pair.token) {
            val call = withContext(Dispatchers.IO) { audio.recording?.callId(start, end) }
            if (call != null) queue(pair, json("op" to "link", "id" to id, "callId" to call))
        }
    }

    private suspend fun start(ref: String, automatic: Boolean = false): ToolOutput {
        val pair = paired()
        if (pair == null || !enabled() || active != null || source.ringId() != ref)
            return ToolOutput("请检查 AI 代接开关或当前来电。", true)
        currentCoroutineContext().ensureActive()
        if (active != null || !enabled() || paired()?.token != pair.token) return ToolOutput("代接不可用。", true)
        if (!automatic) timer?.cancel()
        timer = null
        rings.attempt(ref)
        prefs.edit().putString("attempted", ref).apply()
        val state = AnswerState(UUID.randomUUID().toString())
        current = state
        val ready = CompletableDeferred<ToolOutput>()
        active = scope.launch(start = CoroutineStart.LAZY) {
            val api = AnswerApi(pair, state.id)
            var finishNeeded = false
            var routed = false
            var start = 0L
            val deadline = elapsedRealtime() + 8000
            fun sameCall() = current === state && isActive && paired()?.token == pair.token &&
                runCatching { phone.callState == TelephonyManager.CALL_STATE_OFFHOOK }.getOrDefault(false)

            suspend fun recover(e: Exception, apology: ByteArray?) {
                currentCoroutineContext().ensureActive()
                if (e.message == "call_ended" || e.message == "not_ringing") return
                if (e.message in listOf("speaker_active", "mute_lost")) {
                    state.stop(takeover = true)
                    return
                }
                val fault = AnswerFailure.local(e)
                val action = state.fail(fault, sameCall())
                val title = if (state.accepted) "AI 代接中断" else "AI 未接听"
                ready.complete(ToolOutput("$title：${fault.message}", true))
                notifyFailure(title, fault.message!!)
                if (action != AnswerState.Action.APOLOGIZE) return
                val played = try {
                    apology != null && withTimeoutOrNull(8000) {
                        withContext(Dispatchers.IO) { audio.playApology(apology) }
                        true
                    } == true
                } catch (cancel: CancellationException) { throw cancel }
                catch (_: Exception) { false }
                currentCoroutineContext().ensureActive()
                if (apology != null && runCatching { audio.humanRoute() }.getOrDefault(true)) {
                    state.stop(takeover = true)
                    return
                }
                // No suspension between this last ownership check and Telecom.
                if (state.playbackDone(played, sameCall()) == AnswerState.Action.HANG_UP) {
                    val ended = runCatching { audio.app.getSystemService(TelecomManager::class.java).endCall() }.getOrDefault(false)
                    state.hungUp(ended)
                    if (!ended) notifyFailure(title, "${fault.message}，未能挂断，请检查通话")
                }
            }

            try {
                suspend fun stillRinging() = enabled() && paired()?.token == pair.token && source.ringId() == ref &&
                    phone.callState == TelephonyManager.CALL_STATE_RINGING
                if (!stillRinging()) return@launch
                val prepared = withTimeoutOrNull(deadline - elapsedRealtime()) { api.prepare(ref, greeting(), instructions()) }
                    ?: throw AnswerFailure("prepare", "timeout")
                finishNeeded = true
                if (!stillRinging()) return@launch
                routed = true
                audio.recording?.route(true)
                withContext(Dispatchers.IO) {
                    val last = AtomicLong(elapsedRealtime())
                    val playback = Channel<ByteArray>(4)
                    lateinit var loop: AnswerPcm
                    audio.run(true, playback, privateMic = true, beforeAnswer = {
                        if (!stillRinging()) throw CallAudio.Failure("not_ringing")
                        if (prepared.expires <= System.currentTimeMillis()) throw AnswerFailure("start", "timeout")
                        withTimeoutOrNull(deadline - elapsedRealtime()) {
                            api.start(ref, prepared.token)
                        } ?: throw AnswerFailure("start", "timeout")
                        if (elapsedRealtime() >= deadline || prepared.expires <= System.currentTimeMillis())
                            throw AnswerFailure("start", "timeout")
                        if (state.prepared(stillRinging()) != AnswerState.Action.PICK_UP) throw CallAudio.Failure("not_ringing")
                    }, accepted = {
                        start = System.currentTimeMillis()
                        state.offHook()
                    }, ready = {
                        val number = AtomicInteger()
                        val connected = CompletableDeferred<Unit>()
                        loop = AnswerPcm(this, playback) { voice, emit ->
                            last.set(elapsedRealtime())
                            connected.await()
                            currentCoroutineContext().ensureActive()
                            api.turn(number.incrementAndGet(), voice, emit)
                        }
                        last.set(elapsedRealtime())
                        loop.greet(prepared.greeting)
                        launch {
                            withTimeoutOrNull(8000) { api.connected() } ?: throw AnswerFailure("start", "timeout")
                            connected.complete(Unit)
                            ready.complete(ToolOutput("AI 代接中"))
                        }
                    }, onFailure = { e ->
                        withContext(Dispatchers.Main.immediate) { recover(e, prepared.apology) }
                    }) { frame ->
                        if (elapsedRealtime() - last.get() > 75000) throw CallAudio.Failure("idle")
                        loop.rx(frame)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                recover(e, null)
            } finally {
                ready.complete(ToolOutput("未确认代接，请检查当前通话。", true))
                withContext(NonCancellable) {
                    if (routed) runCatching { audio.recording?.route(false) }
                    if (finishNeeded) queue(pair, state.finish())
                    if (state.accepted) link(pair, state.id, start)
                }
                current = null
                active = null
            }
        }
        active!!.start()
        return ready.await()
    }
}
