package top.raymor.alter.node.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.raymor.alter.node.phone.CallPcm
import top.raymor.alter.node.phone.FRAME_BYTES
import top.raymor.alter.node.phone.RATE
import top.raymor.alter.node.phone.SIZE
import top.raymor.alter.node.rtc.iceServers
import java.nio.ByteBuffer

class RtcTest {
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

    @Test fun recorderOwnsTimingAndCanReuseItsArray() {
        val bridge = CallPcm()
        val pcm = ByteArray(SIZE) { it.toByte() }
        val copy = pcm.clone()
        bridge.enqueue(pcm)
        pcm.fill(0)
        repeat(2) { bridge.capture(ByteBuffer.wrap(pcm, it * FRAME_BYTES, FRAME_BYTES)) }
        assertArrayEquals(copy, pcm)
        assertEquals(2L, bridge.injected.get())
        bridge.capture(ByteBuffer.wrap(pcm))
        assertArrayEquals(ByteArray(FRAME_BYTES), pcm.copyOf(FRAME_BYTES))
        assertEquals(1L, bridge.underruns.get())
    }

    @Test fun backlogDropsOnlyOldestFramesAndCountsBothDirections() {
        val bridge = CallPcm()
        repeat(5) { index -> bridge.enqueue(ByteArray(SIZE) { index.toByte() }) }
        repeat(10) { index ->
            val frame = ByteArray(FRAME_BYTES) { index.toByte() }
            bridge.render(ByteBuffer.wrap(frame), RATE, 1, RATE / 100)
            frame.fill(0)
        }
        assertEquals(2L, bridge.drops.get())
        assertEquals(2L, bridge.txDrops.get())
        for (index in 2..9) {
            val next = ByteBuffer.allocate(FRAME_BYTES)
            bridge.capture(next)
            assertArrayEquals(ByteArray(FRAME_BYTES) { (index / 2).toByte() }, next.array())
            assertArrayEquals(ByteArray(FRAME_BYTES) { index.toByte() }, bridge.playback.tryReceive().getOrThrow())
        }
    }
}
