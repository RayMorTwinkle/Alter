package top.raymor.alter.node.core

import okio.ByteString.Companion.toByteString
import org.junit.Assert.*
import org.junit.Test

class PhoneAudioTest {
    private val id = "87dad970-63b3-4712-b9c4-1759d86c015d"
    private val other = id.replaceFirst('8', '9')
    private val start = HubFrame.AudioStart(id, PhonePcm.CODEC, true)

    @Test fun wireFormat() {
        val samples = ByteArray(640) { it.toByte() }
        val bytes = PhonePcm.encode(id, samples)
        assertEquals(677, bytes.size)
        assertEquals("S$id", bytes.substring(0, 37).utf8())
        val decoded = PhonePcm.decode(bytes)!!
        assertEquals(id, decoded.first)
        assertArrayEquals(samples, decoded.second)
        assertArrayEquals(samples, bytes.substring(37).toByteArray())
    }

    @Test fun rejectInvalidBinary() {
        val valid = PhonePcm.encode(id, ByteArray(640)).toByteArray()
        for (bytes in listOf(valid.copyOf(676), valid.copyOf(678), valid.clone().apply { this[0] = 0 },
            valid.clone().apply { this[9] = 65 }, valid.clone().apply { this[1] = -1 })) {
            assertNull(PhonePcm.decode(bytes.toByteString()))
        }
        assertThrows(IllegalArgumentException::class.java) { PhonePcm.encode(id, ByteArray(639)) }
        assertThrows(IllegalArgumentException::class.java) { PhonePcm.encode("short", ByteArray(640)) }
    }

    @Test fun controlFrames() {
        for (answer in listOf(true, false)) {
            val raw = """{"type":"phone.audio.start","streamId":"$id","codec":"pcm16le/16000","answer":$answer}"""
            assertEquals(start.copy(answer = answer), NodeProtocol.decode(raw))
        }
        assertEquals(HubFrame.AudioStop(id), NodeProtocol.decode("""{"type":"phone.audio.stop","streamId":"$id"}"""))
    }

    @Test fun rejectBeforeReserving() {
        val slot = AudioSlot()
        assertEquals("phone_disabled", slot.reserve(start, false))
        assertEquals("unsupported_codec", slot.reserve(start.copy(codec = "opus"), true))
        assertEquals("invalid_request", slot.reserve(start.copy(answer = null), true))
        assertEquals("invalid_request", slot.reserve(start.copy(id = "bad"), true))
        assertNull(slot.id)
    }

    @Test fun exclusiveThroughTeardown() {
        val slot = AudioSlot()
        assertNull(slot.reserve(start, true))
        assertFalse(slot.accepts(id))
        assertEquals("busy", slot.reserve(start.copy(id = other), true))
        slot.started()
        assertFalse(slot.stop(other, "stopped"))
        assertFalse(slot.accepts(other))
        assertTrue(slot.accepts(id))
        assertTrue(slot.stop(id, "call_ended"))
        assertFalse(slot.accepts(id))
        assertFalse(slot.stop(id, "stopped"))
        assertEquals("call_ended", slot.reason)
        assertEquals("busy", slot.reserve(start, true))
        slot.release()
        assertNull(slot.reserve(start.copy(id = other, answer = false), true))
        slot.started()
        assertFalse(slot.accepts(id))
        assertTrue(slot.accepts(other))
    }

    @Test fun stopDuringStartup() {
        val slot = AudioSlot()
        assertNull(slot.reserve(start, true))
        assertTrue(slot.stop(id, "disconnected"))
        assertThrows(IllegalStateException::class.java) { slot.started() }
        slot.release()
        assertNull(slot.reserve(start, true))
    }
}
