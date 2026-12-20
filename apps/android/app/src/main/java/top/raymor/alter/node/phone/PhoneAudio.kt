package top.raymor.alter.node.phone

import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import top.raymor.alter.node.rtc.AudioPeer
import org.json.JSONObject
import top.raymor.alter.node.core.HubFrame
import top.raymor.alter.node.core.NodeStream
import top.raymor.alter.node.core.json

// Main dispatcher only. Keep the slot until the hardware and audio settings are released.
internal class AudioSlot {
    var id: String? = null
        private set
    var reason: String? = null
        private set
    private var ready = false
    fun reserve(start: HubFrame.StreamStart, enabled: Boolean): String? {
        if (id != null) return "busy"
        if (!enabled) return "phone_disabled"
        if (!NodeStream.valid(start.id) || start.pluginId != PhoneInventory.ID || start.stream != PhoneInventory.AUDIO) return "invalid_request"
        id = start.id
        return null
    }
    fun started() { check(id != null && reason == null); ready = true }
    fun accepts(stream: String) = ready && id == stream && reason == null
    fun stop(stream: String, why: String): Boolean {
        if (id != stream || reason != null) return false
        reason = why
        return true
    }
    fun release() { id = null; ready = false; reason = null }
}

internal class PhoneAudio(private val scope: CoroutineScope, private val device: CallAudio,
    private val ai: AiAnswer, private val enabled: () -> Boolean) : NodeStream {
    private val slot = AudioSlot()
    override val activeId get() = slot.id
    private var job: Job? = null
    private var signals: Channel<JSONObject>? = null

    override fun start(request: HubFrame.StreamStart, send: (JSONObject) -> Unit) {
        val id = request.id
        fun result(error: String?) = send(json("type" to "stream.started", "streamId" to id,
            "ok" to (error == null), "error" to error))
        fun ended(reason: String) = send(json("type" to "stream.ended", "streamId" to id, "reason" to reason))
        slot.reserve(request, enabled())?.let {
            result(it)
            if (slot.id != id) ended(it)
            return
        }
        val incoming = Channel<JSONObject>(128)
        signals = incoming
        job = scope.launch(start = CoroutineStart.LAZY) {
            var started = false
            var failure = "stopped"
            try {
                ai.take()
                device.recording?.route(true)
                withContext(Dispatchers.IO) {
                    val audio = CallPcm()
                    // Build the native peer while Telephony answers. Do not negotiate until both routes pass.
                    val routed = CompletableDeferred<Unit>()
                    launch {
                        AudioPeer(device.app, audio).run(false, request.iceServers, incoming, ready = {
                            routed.await()
                            withContext(Dispatchers.Main.immediate) {
                                slot.started()
                                started = true
                                result(null)
                            }
                        }) { signal ->
                            withContext(Dispatchers.Main.immediate) {
                                if (slot.accepts(id)) send(json("type" to "rtc.signal", "streamId" to id, "signal" to signal))
                            }
                        }
                    }
                    device.run(true, audio.playback, ready = {
                        routed.complete(Unit)
                    }, counts = audio::counts, downlink = audio::enqueue)
                }
            } catch (e: CallAudio.Failure) {
                failure = e.message!!
            } catch (e: SecurityException) {
                failure = "permission_denied"
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failure = "audio_error"
            } finally {
                withContext(NonCancellable) { device.recording?.route(false) }
                val reason = slot.reason ?: failure
                incoming.cancel()
                signals = null
                job = null
                slot.release()
                if (!started) result(reason)
                ended(reason)
            }
        }
        job!!.start()
    }

    override fun signal(frame: HubFrame.Signal) {
        if (slot.accepts(frame.id) && signals?.trySend(frame.signal)?.isSuccess != true)
            stop("signal_overflow", frame.id)
    }

    override fun stop(reason: String, id: String?) {
        val target = id ?: slot.id ?: return
        if (slot.stop(target, reason)) job?.cancel()
    }
}
