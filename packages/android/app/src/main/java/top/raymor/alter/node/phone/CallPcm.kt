package top.raymor.alter.node.phone

import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import top.raymor.alter.node.rtc.ExternalAudio
import java.nio.ByteBuffer
import java.nio.ByteOrder

// The recorder reuses its 20 ms array. ADM pulls 10 ms at a time on its own thread.
internal class CallPcm : ExternalAudio {
    private val recorded = Channel<ByteArray>(2, BufferOverflow.DROP_OLDEST)
    val playback = Channel<ByteArray>(2, BufferOverflow.DROP_OLDEST)
    private var second: ByteArray? = null
    private var output = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN)

    fun enqueue(frame: ByteArray) { recorded.trySend(frame.copyOf()) }

    override fun capture(buffer: ByteBuffer) {
        val previous = second
        if (previous != null) {
            buffer.put(previous, SIZE / 2, SIZE / 2)
            second = null
        } else {
            second = recorded.tryReceive().getOrNull()
            second?.let { buffer.put(it, 0, SIZE / 2) }
        }
    }

    override fun render(buffer: ByteBuffer, sampleRate: Int, channels: Int, frames: Int) {
        // Opus decoder sink is before the device resampler. Average each 8 kHz interval.
        val step = sampleRate / 8000
        if (step < 1 || sampleRate % 8000 != 0 || channels !in 1..2 || buffer.remaining() < frames * channels * 2) return
        buffer.order(ByteOrder.LITTLE_ENDIAN)
        repeat(frames / step) {
            var sum = 0
            repeat(step * channels) { sum += buffer.short }
            output.putShort((sum / (step * channels)).toShort())
            if (!output.hasRemaining()) {
                playback.trySend(output.array())
                output = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN)
            }
        }
    }
}
