package top.raymor.alter.node.phone

import kotlinx.coroutines.*
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import top.raymor.alter.node.core.HubFrame
import top.raymor.alter.node.core.NodeStream
import top.raymor.alter.node.core.json

// The wire carries G.711 μ-law at 8 kHz (160 bytes per 20 ms): a quarter of 16 kHz PCM16, which the hub's
// Cloudflare link could not sustain. On the device the call audio stays PCM16 (PCM bytes per frame).
internal object PhonePcm {
    const val CODEC = "pcmu/8000"
    const val SIZE = 160
    const val PCM = 320
    private const val HEADER = NodeStream.HEADER

    fun encode(id: String, pcm: ByteArray): ByteString {
        require(NodeStream.valid(id) && pcm.size == PCM)
        val bytes = ByteArray(HEADER + SIZE)
        bytes[0] = 0x53
        id.toByteArray(Charsets.US_ASCII).copyInto(bytes, 1)
        for (i in 0 until SIZE) bytes[HEADER + i] = ulaw((pcm[2 * i].toInt() and 0xff) or (pcm[2 * i + 1].toInt() shl 8))
        return bytes.toByteString()
    }

    fun decode(bytes: ByteString): Pair<String, ByteArray>? {
        if (bytes.size != HEADER + SIZE) return null
        val id = NodeStream.frameId(bytes) ?: return null
        val pcm = ByteArray(PCM)
        for (i in 0 until SIZE) {
            val v = linear(bytes[HEADER + i])
            pcm[2 * i] = v.toByte(); pcm[2 * i + 1] = (v shr 8).toByte()
        }
        return id to pcm
    }

    private const val BIAS = 0x84
    fun ulaw(sample: Int): Byte {
        var s = sample.toShort().toInt()
        val sign = if (s < 0) 0x80 else 0
        s = minOf(if (s < 0) -s else s, 32635) + BIAS
        var exponent = 7
        while (exponent > 0 && s and (0x80 shl exponent) == 0) exponent--
        return (sign or (exponent shl 4) or ((s shr (exponent + 3)) and 0x0f)).inv().toByte()
    }
    fun linear(code: Byte): Int {
        val u = code.toInt().inv() and 0xff
        val magnitude = ((((u and 0x0f) shl 3) + BIAS) shl ((u shr 4) and 7)) - BIAS
        return if (u and 0x80 != 0) -magnitude else magnitude
    }
}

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

internal class PhoneAudio(private val scope: CoroutineScope, private val device: CallAudio,
    private val enabled: () -> Boolean) : NodeStream {
    private val slot = AudioSlot()
    override val activeId get() = slot.id
    private var job: Job? = null
    private var queue: Channel<ByteArray>? = null

    override fun start(request: HubFrame.StreamStart, send: (JSONObject) -> Unit, sendFrame: (ByteString) -> Boolean) {
        val id = request.id
        fun result(error: String?) = send(json("type" to "stream.started", "streamId" to id,
            "codec" to PhonePcm.CODEC, "ok" to (error == null), "error" to error))
        fun ended(reason: String) = send(json("type" to "stream.ended", "streamId" to id, "reason" to reason))
        slot.reserve(request, enabled())?.let {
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
                    device.run(true, input, ready = {
                        withContext(Dispatchers.Main.immediate) {
                            slot.started()
                            started = true
                            result(null)
                        }
                    }) { frame ->
                        if (!sendFrame(PhonePcm.encode(id, frame))) throw CallAudio.Failure("socket_failed")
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

    override fun receive(bytes: ByteString): Boolean {
        val (id, frame) = PhonePcm.decode(bytes) ?: return false
        if (slot.accepts(id)) queue?.trySend(frame)
        return true
    }

    override fun stop(reason: String, id: String?) {
        val target = id ?: slot.id ?: return
        if (slot.stop(target, reason)) job?.cancel()
    }
}
