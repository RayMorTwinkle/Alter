package top.raymor.alter.node.phone

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.sin
import kotlinx.coroutines.*
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class AnswerPcmTest {
    @Test fun detectsEndAndCancelsStreamingPlaybackOnSpeechAndTakeover() = runTest {
        val tone = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN).apply {
            repeat(SIZE / 2) { putShort((8000 * sin(it * PI / 24)).toInt().toShort()) }
        }.array()
        val silence = ByteArray(SIZE)
        val owner = Job()
        var cancelled = 0
        var turns = 0
        val loop = AnswerPcm(CoroutineScope(coroutineContext + owner)) { voice, emit ->
            turns++
            assertTrue(voice.any { it != 0.toByte() })
            assertEquals(0, voice.size % 640)
            try {
                emit(tone)
                awaitCancellation()
            } finally { cancelled++ }
        }
        loop.greet(tone)
        val tx = loop.playback.receive()
        assertEquals(FRAME_BYTES, tx.size)
        for (i in tx.indices step 4) assertArrayEquals(tx.copyOfRange(i, i + 2), tx.copyOfRange(i + 2, i + 4))
        repeat(2) { turn ->
            repeat(20) { loop.rx(silence) }
            repeat(2) { loop.rx(tone) }
            loop.rx(silence)
            repeat(10) { loop.rx(tone) }
            assertTrue(loop.playback.receive().isEmpty())
            repeat(14) { loop.rx(silence) }
            yield()
            assertEquals(turn, turns)
            assertEquals(turn, cancelled)
            loop.rx(silence)
            assertArrayEquals(tx, loop.playback.receive())
        }
        owner.cancelAndJoin()
        assertEquals(2, cancelled)
    }
}
