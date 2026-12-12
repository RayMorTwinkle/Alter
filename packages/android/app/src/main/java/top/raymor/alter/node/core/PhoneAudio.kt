package top.raymor.alter.node.core

import kotlinx.coroutines.*
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import top.raymor.alter.node.phone.CallAudio

internal object PhonePcm {
    const val CODEC = "pcm16le/16000"
    const val SIZE = 640
    private const val HEADER = 37
    private val uuid = Regex("[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
    fun valid(id: String) = uuid.matches(id)

    fun encode(id: String, pcm: ByteArray): ByteString {
        require(valid(id) && pcm.size == SIZE)
        val bytes = ByteArray(HEADER + SIZE)
        bytes[0] = 0x53
        id.toByteArray(Charsets.US_ASCII).copyInto(bytes, 1)
        pcm.copyInto(bytes, HEADER)
        return bytes.toByteString()
    }

    fun decode(bytes: ByteString): Pair<String, ByteArray>? {
        if (bytes.size != HEADER + SIZE || bytes[0].toInt() != 0x53) return null
        val id = bytes.substring(1, HEADER).utf8()
        if (!valid(id)) return null
        return id to bytes.substring(HEADER).toByteArray()
    }
}

// Main dispatcher only. Keep the slot until the hardware and audio settings are released.
internal class AudioSlot {
    var id: String? = null
        private set
    var reason: String? = null
        private set
    private var ready = false
    fun reserve(start: HubFrame.AudioStart, enabled: Boolean): String? {
        if (id != null) return "busy"
        if (!enabled) return "phone_disabled"
        if (!PhonePcm.valid(start.id) || start.answer == null) return "invalid_request"
        if (start.codec != PhonePcm.CODEC) return "unsupported_codec"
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

internal class PhoneAudio(private val scope: CoroutineScope, private val device: CallAudio) {
    private val slot = AudioSlot()
    private var job: Job? = null
    private var queue: Channel<ByteArray>? = null

    fun start(request: HubFrame.AudioStart, enabled: Boolean, send: (JSONObject) -> Unit, pcm: (ByteString) -> Boolean) {
        val id = request.id
        fun result(error: String?) = send(json("type" to "phone.audio.started", "streamId" to id,
            "codec" to PhonePcm.CODEC, "ok" to (error == null), "error" to error))
        fun ended(reason: String) = send(json("type" to "phone.audio.ended", "streamId" to id, "reason" to reason))
        slot.reserve(request, enabled)?.let {
            result(it)
            if (slot.id != id) ended(it)
            return
        }
        val input = Channel<ByteArray>(10, BufferOverflow.DROP_OLDEST)
        queue = input
        job = scope.launch(start = CoroutineStart.LAZY) {
            var started = false
            var failure = "stopped"
            try {
                withContext(Dispatchers.IO) {
                    device.run(request.answer!!, input, ready = {
                        withContext(Dispatchers.Main.immediate) {
                            slot.started()
                            started = true
                            result(null)
                        }
                    }) { frame ->
                        if (!pcm(PhonePcm.encode(id, frame))) throw CallAudio.Failure("socket_failed")
                    }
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
                val reason = slot.reason ?: failure
                input.cancel()
                queue = null
                job = null
                slot.release()
                if (!started) result(reason)
                ended(reason)
            }
        }
        job!!.start()
    }

    fun receive(id: String, frame: ByteArray) {
        if (slot.accepts(id)) queue?.trySend(frame)
    }

    fun stop(reason: String, id: String? = slot.id) {
        if (id != null && slot.stop(id, reason)) job?.cancel()
    }
}
