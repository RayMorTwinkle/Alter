package top.raymor.alter.node.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.raymor.alter.node.phone.CallPcm
import top.raymor.alter.node.rtc.CaptureClock
import top.raymor.alter.node.rtc.iceServers
import java.nio.ByteBuffer
import java.nio.ByteOrder

class RtcTest {
    @Test fun externalCapturePacesTenMillisecondFramesWithoutCatchUpBursts() {
        val clock = CaptureClock()
        assertEquals(0L, clock.next(0L))
        assertEquals(10_000_000L, clock.next(75_000L))
        assertEquals(20_000_000L, clock.next(10_900_000L))
        assertEquals(65_000_000L, clock.next(65_000_000L))
        assertEquals(75_000_000L, clock.next(65_100_000L))
    }

    @Test fun iceUrls() {
        val list = iceServers(JSONArray("""[{"urls":"stun:example.org"},{"urls":["turn:a","turn:b"],"username":"a","credential":"b"}]"""))
        assertEquals(listOf("stun:example.org"), list.first().urls)
        assertEquals(listOf("turn:a", "turn:b"), list.last().urls)
        assertEquals("a", list.last().username)
        assertEquals("b", list.last().password)
    }

    @Test fun notices() {
        val actions = JSONObject("""{"actions":[
            {"type":"stream","id":"join","label":"Join","stream":{"nodeId":"a","pluginId":"b","streamId":"audio"}},
            {"type":"invoke","id":"end","label":"End","disabled":true,"style":"danger","invoke":{"nodeId":"a","pluginId":"b","tool":"stop"}},
            {"type":"invoke","id":"bad","label":"Bad","invoke":{"nodeId":"a","pluginId":"..","tool":"stop"}}
        ]}""").actions()
        assertEquals(2, actions.size)
        assertEquals("api/nodes/a/streams/b/audio", actions.first().path.joinToString("/"))
        assertEquals("api/nodes/a/plugins/b/tools/stop", actions.last().path.joinToString("/"))
        assertFalse(actions.last().enabled)
    }

    @Test fun bridgeOwnsRecorderDataAndReassemblesPlayback() {
        val bridge = CallPcm()
        val pcm = ByteArray(320) { it.toByte() }
        bridge.enqueue(pcm)
        val copy = pcm.clone()
        pcm.fill(0)
        repeat(2) { bridge.capture(ByteBuffer.wrap(pcm, it * 160, 160)) }
        assertArrayEquals(copy, pcm)
        repeat(2) {
            val frame = ByteBuffer.allocate(960).order(ByteOrder.LITTLE_ENDIAN)
            repeat(480) { frame.putShort(1234) }
            bridge.render(frame.apply { flip() }, 48000, 1, 480)
        }
        val output = ByteBuffer.wrap(bridge.playback.tryReceive().getOrThrow()).order(ByteOrder.LITTLE_ENDIAN)
        repeat(160) { assertEquals(1234, output.short.toInt()) }
    }
}
