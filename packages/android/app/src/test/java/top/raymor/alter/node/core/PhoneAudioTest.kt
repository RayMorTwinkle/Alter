package top.raymor.alter.node.core

import top.raymor.alter.node.phone.PhoneInventory
import top.raymor.alter.node.phone.AudioSlot
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class PhoneAudioTest {
    private val id = "87dad970-63b3-4712-b9c4-1759d86c015d"
    private val other = id.replaceFirst('8', '9')
    private val start = HubFrame.StreamStart(id, "phone", "audio", JSONArray())

    @Test fun directToolsDeclarePolicyAndInput() {
        val tools = PhoneInventory.report(true, emptyList()).getJSONArray("tools")
        for (i in 0 until tools.length()) {
            val tool = tools.getJSONObject(i)
            val name = tool.getString("name")
            assertEquals(tool.getString("effect") == "irreversible", tool.getBoolean("explicitApproval"))
            val callers = tool.getJSONArray("directCallers")
            assertEquals("adapter", callers.getString(0))
            assertEquals(name in setOf("phone_ai_answer", "phone_takeover", "phone_answer", "phone_hangup", "phone_silence"), callers.optString(1) == "user")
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
        assertEquals("audio", declaration.getString("kind"))
        assertEquals("duplex", declaration.getString("direction"))
        assertEquals(3, declaration.length())
    }

    @Test fun controlFrames() {
        val raw = """{"type":"stream.start","streamId":"$id","iceServers":[],"pluginId":"phone","stream":"audio"}"""
        val request = NodeProtocol.decode(raw) as HubFrame.StreamStart
        assertEquals(0, request.iceServers.length())
        assertEquals(start.copy(iceServers = request.iceServers), request)
        val signal = NodeProtocol.decode("""{"type":"rtc.signal","streamId":"$id","signal":{"type":"candidate","candidate":null}}""") as HubFrame.Signal
        assertEquals(id, signal.id)
        assertTrue(signal.signal.isNull("candidate"))
        assertEquals(HubFrame.StreamStop(id), NodeProtocol.decode("""{"type":"stream.stop","streamId":"$id"}"""))
    }

    @Test fun rejectBeforeReserving() {
        val slot = AudioSlot()
        assertEquals("phone_disabled", slot.reserve(start, false))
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
