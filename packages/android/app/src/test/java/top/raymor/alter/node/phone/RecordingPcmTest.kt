package top.raymor.alter.node.phone

import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.*

class RecordingPcmTest {
    @Test fun bothTonesSurviveWithoutChangingWebRtcInput() {
        fun tone(hz: Int) = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN).apply {
            repeat(SIZE / 2) { putShort((30000 * sin(it * 2 * PI * hz / RATE)).toInt().toShort()) }
        }.array()
        val mix = RecordingPcm()
        tone(550).asList().chunked(FRAME_BYTES).forEach { mix.offer(it.toByteArray()) }
        val rx = tone(950)
        val samples = ByteBuffer.wrap(mix.mix(rx)).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        for (hz in listOf(550, 950)) {
            val power = (0 until SIZE / 2).sumOf { samples[it] * sin(it * 2 * PI * hz / RATE) }
            assertTrue(power * 4 / SIZE > 14000)
        }
        assertArrayEquals(tone(950), rx)
        assertArrayEquals(rx, mix.mix(rx))
    }
}
