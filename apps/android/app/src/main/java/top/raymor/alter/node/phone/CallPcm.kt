package top.raymor.alter.node.phone

import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import top.raymor.alter.node.rtc.ExternalAudio
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

internal const val RATE = 48000
internal const val FRAME_BYTES = RATE / 100 * 2 // 10 ms mono PCM16
internal const val SIZE = FRAME_BYTES * 2 // 20 ms recorder read

internal class CallPcm : ExternalAudio {
    override val inputRate = RATE
    private val recorded = ArrayBlockingQueue<ByteArray>(8)
    private val silence = ByteArray(FRAME_BYTES)
    val captured = AtomicLong()
    val injected = AtomicLong()
    val underruns = AtomicLong()
    val drops = AtomicLong()
    val rendered = AtomicLong()
    val txDrops = AtomicLong()
    val playback = Channel<ByteArray>(8, BufferOverflow.DROP_OLDEST) { txDrops.incrementAndGet() }
    @Volatile private var sinkRate = 0

    // One recorder producer. The ADM can consume a frame between offer and poll.
    fun enqueue(frame: ByteArray) {
        require(frame.size == SIZE)
        for (offset in frame.indices step FRAME_BYTES) {
            val copy = frame.copyOfRange(offset, offset + FRAME_BYTES)
            captured.incrementAndGet()
            if (!recorded.offer(copy)) {
                if (recorded.poll() != null) drops.incrementAndGet()
                recorded.add(copy)
            }
        }
    }

    override fun capture(buffer: ByteBuffer) {
        val frame = try {
            recorded.poll(90, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            null // ADM shutdown
        }
        if (frame == null) underruns.incrementAndGet() else injected.incrementAndGet()
        buffer.put(frame ?: silence)
    }

    override fun render(buffer: ByteBuffer, sampleRate: Int, channels: Int, frames: Int) {
        sinkRate = sampleRate
        if (sampleRate != RATE || channels !in 1..2 || frames != RATE / 100 ||
            buffer.remaining() < FRAME_BYTES * channels) {
            txDrops.incrementAndGet()
            return
        }
        val frame = ByteArray(FRAME_BYTES)
        if (channels == 1) buffer.get(frame)
        else {
            buffer.order(ByteOrder.LITTLE_ENDIAN)
            val mono = ByteBuffer.wrap(frame).order(ByteOrder.LITTLE_ENDIAN)
            repeat(frames) { mono.putShort(((buffer.short + buffer.short) / 2).toShort()) }
        }
        rendered.incrementAndGet()
        playback.trySend(frame)
    }

    fun counts() = "captured=$captured injected=$injected underruns=$underruns drops=$drops " +
        "rendered=$rendered txDrops=$txDrops admHz=$inputRate sinkHz=$sinkRate"
}
