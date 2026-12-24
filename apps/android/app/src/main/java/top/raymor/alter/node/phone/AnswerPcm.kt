package top.raymor.alter.node.phone

import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Single Rx producer. 20 ms frames, 100 ms lookback, 60 ms onset, 300 ms hangover. */
internal class AnswerPcm(private val scope: CoroutineScope,
                         val playback: Channel<ByteArray> = Channel(4),
                         private val respond: suspend (ByteArray, suspend (ByteArray) -> Unit) -> Unit) {
    private val recent = ArrayDeque<ByteArray>()
    private val sentence = ByteArrayOutputStream()
    private var voiced = 0
    private var quiet = 0
    private var reply: Job? = null

    fun greet(audio: ByteArray) {
        reply = scope.launch { emit(audio) }
    }

    // Cancel the HTTP reader and any suspended channel send. Empty packet tells Tx to flush hardware.
    private fun interrupt() {
        reply?.cancel()
        while (playback.tryReceive().isSuccess) Unit
        playback.trySend(ByteArray(0))
    }

    private suspend fun emit(audio: ByteArray) {
        upsample(audio) { playback.send(it) }
    }

    fun rx(frame: ByteArray) {
        require(frame.size == SIZE)
        val input = ByteBuffer.wrap(frame).order(ByteOrder.LITTLE_ENDIAN)
        val pcm = ByteBuffer.allocate(SIZE / 3).order(ByteOrder.LITTLE_ENDIAN)
        var energy = 0L
        while (input.hasRemaining()) {
            val sample = (input.short.toInt() + input.short + input.short) / 3
            energy += sample * sample
            pcm.putShort(sample.toShort())
        }
        val speech = energy > 320L * 500 * 500
        if (sentence.size() == 0) {
            recent.addLast(pcm.array())
            if (recent.size > 5) recent.removeFirst()
            voiced = if (speech) voiced + 1 else 0
            if (voiced < 3) return
            interrupt()
            recent.forEach { sentence.write(it) }
            recent.clear()
        } else sentence.write(pcm.array())
        quiet = if (speech) 0 else quiet + 1
        if (quiet >= 15 || sentence.size() >= 640000) {
            val audio = sentence.toByteArray()
            sentence.reset()
            voiced = 0
            quiet = 0
            reply = scope.launch { respond(audio, ::emit) }
        }
    }
}

internal suspend fun upsample(audio: ByteArray, send: suspend (ByteArray) -> Unit) {
    require(audio.size % 2 == 0)
    val input = ByteBuffer.wrap(audio).order(ByteOrder.LITTLE_ENDIAN)
    while (input.hasRemaining()) {
        currentCoroutineContext().ensureActive()
        val frame = ByteBuffer.allocate(minOf(FRAME_BYTES, input.remaining() * 2)).order(ByteOrder.LITTLE_ENDIAN)
        while (frame.hasRemaining()) {
            val sample = input.short
            frame.putShort(sample).putShort(sample)
        }
        send(frame.array())
    }
}
