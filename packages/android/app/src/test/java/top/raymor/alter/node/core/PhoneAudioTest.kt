package top.raymor.alter.node.core

import top.raymor.alter.node.phone.PhoneInventory
import top.raymor.alter.node.phone.AudioSlot
import top.raymor.alter.node.phone.PhonePcm
import okio.ByteString.Companion.toByteString
import org.junit.Assert.*
import org.junit.Test

class PhoneAudioTest {
    private val id = "87dad970-63b3-4712-b9c4-1759d86c015d"
    private val other = id.replaceFirst('8', '9')
    private val start = HubFrame.StreamStart(id, "phone", "audio", PhonePcm.CODEC)

    @Test fun wireFormat() {
        val pcm = ByteArray(PhonePcm.PCM)
        for (i in 0 until PhonePcm.SIZE) { val v = (i * 397 % 60000) - 30000; pcm[2 * i] = v.toByte(); pcm[2 * i + 1] = (v shr 8).toByte() }
        val bytes = PhonePcm.encode(id, pcm)
        assertEquals(197, bytes.size)
        assertEquals("S$id", bytes.substring(0, 37).utf8())
        val decoded = PhonePcm.decode(bytes)!!
        assertEquals(id, decoded.first)
        for (i in 0 until PhonePcm.SIZE) {
            val sent = (pcm[2 * i].toInt() and 0xff) or (pcm[2 * i + 1].toInt() shl 8)
            val got = (decoded.second[2 * i].toInt() and 0xff) or (decoded.second[2 * i + 1].toInt() shl 8)
            // μ-law keeps about 3% relative error, plus a small absolute floor near zero.
            assertTrue("$sent -> $got", kotlin.math.abs(sent - got) <= maxOf(16, kotlin.math.abs(sent) / 16))
        }
    }

    @Test fun ulawMatchesG711() {
        // Reference points from ITU-T G.711 (encoder output after inversion).
        assertEquals(0xff.toByte(), PhonePcm.ulaw(0))
        assertEquals(0x80.toByte(), PhonePcm.ulaw(32767))
        assertEquals(0x00.toByte(), PhonePcm.ulaw(-32768))
        assertEquals(0, PhonePcm.linear(0xff.toByte()))
        assertEquals(32124, PhonePcm.linear(0x80.toByte()))
        assertEquals(-32124, PhonePcm.linear(0x00.toByte()))
    }

    @Test fun rejectInvalidBinary() {
        val valid = PhonePcm.encode(id, ByteArray(PhonePcm.PCM)).toByteArray()
        for (bytes in listOf(valid.copyOf(196), valid.copyOf(198), valid.clone().apply { this[0] = 0 },
            valid.clone().apply { this[9] = 65 }, valid.clone().apply { this[1] = -1 })) {
            assertNull(PhonePcm.decode(bytes.toByteString()))
        }
        assertThrows(IllegalArgumentException::class.java) { PhonePcm.encode(id, ByteArray(PhonePcm.PCM - 1)) }
        assertThrows(IllegalArgumentException::class.java) { PhonePcm.encode("short", ByteArray(PhonePcm.PCM)) }
    }

    @Test fun directToolsDeclarePolicyAndInput() {
        val tools = PhoneInventory.report(true, emptyList()).getJSONArray("tools")
        for (i in 0 until tools.length()) {
            val tool = tools.getJSONObject(i)
            val name = tool.getString("name")
            assertEquals(tool.getString("effect") == "irreversible", tool.getBoolean("explicitApproval"))
            val callers = tool.getJSONArray("directCallers")
            assertEquals("adapter", callers.getString(0))
            assertEquals(name in setOf("phone_answer", "phone_hangup", "phone_silence"), callers.optString(1) == "user")
            val schema = tool.getJSONObject("inputSchema")
            assertFalse(schema.getBoolean("additionalProperties"))
            if (name == "phone_send_sms") {
                val fields = schema.getJSONObject("properties")
                val number = Regex(fields.getJSONObject("number").getString("pattern"))
                assertTrue(number.matches("+12345"))
                assertFalse(number.matches("*123#"))
                assertFalse(Regex(fields.getJSONObject("text").getString("pattern")).containsMatchIn(" "))
            }
        }
    }

    @Test fun inventoryDeclaresStream() {
        val declaration = PhoneInventory.report(true, emptyList()).getJSONArray("streams").getJSONObject(0)
        assertEquals(start.stream, declaration.getString("id"))
        assertEquals(start.codec, declaration.getString("codec"))
        assertEquals("duplex", declaration.getString("direction"))
        assertEquals(PhonePcm.SIZE, declaration.getInt("frameBytes"))
    }

    @Test fun controlFrames() {
        val raw = """{"type":"stream.start","streamId":"$id","codec":"pcmu/8000","pluginId":"phone","stream":"audio"}"""
        assertEquals(start, NodeProtocol.decode(raw))
        assertEquals(HubFrame.StreamStop(id), NodeProtocol.decode("""{"type":"stream.stop","streamId":"$id"}"""))
    }

    @Test fun rejectBeforeReserving() {
        val slot = AudioSlot()
        assertEquals("phone_disabled", slot.reserve(start, false))
        assertEquals("unsupported_codec", slot.reserve(start.copy(codec = "opus"), true))
        assertEquals("invalid_request", slot.reserve(start.copy(stream = "unknown"), true))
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
        assertNull(slot.reserve(start.copy(id = other), true))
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
