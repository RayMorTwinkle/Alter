package top.raymor.alter.node.core

import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import top.raymor.alter.node.hit.HIT_SOURCE_ID
import top.raymor.alter.node.hit.HitInventory
import top.raymor.alter.node.hit.HitLink

class NodeProtocolTest {
    @Test fun helloAdvertisesAndroidNativeReadToolsAndHitSource() {
        val source = json("id" to HIT_SOURCE_ID, "name" to "哈工大新消息", "adapterId" to HitInventory.ID)
        val hello = NodeProtocol.hello("local-id", "Tablet", "1.2.3",
            HitInventory.report(true, HitLink(), "等待哈工大桥接"), JSONArray().put(source))
        val decoded = JSONObject(hello.toString())
        assertEquals("hello", decoded.getString("type"))
        assertEquals(1, decoded.getInt("protocol"))
        assertEquals("android", decoded.getString("platform"))
        listOf("harnesses", "roots", "tasks").forEach { assertEquals(0, decoded.getJSONArray(it).length()) }
        val declared = decoded.getJSONArray("sources").getJSONObject(0)
        for (key in listOf("id", "name", "adapterId")) assertEquals(source.getString(key), declared.getString(key))
        val plugin = decoded.getJSONArray("plugins").getJSONObject(0)
        assertEquals(HitInventory.ID, plugin.getString("id"))
        assertFalse(decoded.has("adapters"))
        assertEquals("connecting", plugin.getString("state"))
        assertEquals("等待哈工大桥接", plugin.getString("detail"))
        assertEquals("error", HitInventory.report(true, HitLink(kind = "hook_error"), "自检失败").getJSONObject(0).getString("state"))
        assertEquals(listOf("hit_chats", "hit_messages", "hit_search", "hit_files", "hit_download"),
            plugin.getJSONArray("tools").objects().map { it.getString("name") })
        assertTrue(plugin.getJSONArray("tools").objects().all { it.getString("effect") == "read" &&
            it.getString("defaultEffect") == "read" && it.getJSONObject("inputSchema").getString("type") == "object" })
        val download = plugin.getJSONArray("tools").objects().single { it.getString("name") == "hit_download" }
            .getJSONObject("inputSchema")
        assertFalse(download.has("oneOf"))
        assertEquals(0, download.getJSONArray("required").length())
        val properties = download.getJSONObject("properties")
        assertEquals(setOf("files", "chat", "type", "since", "query"), properties.keys().asSequence().toSet())
        assertEquals("array", properties.getJSONObject("files").getString("type"))
        assertEquals("string", properties.getJSONObject("chat").getString("type"))
    }

    @Test fun decodesWelcomePingAndCallsAndEncodesReplies() {
        assertEquals(HubFrame.Welcome("u", 4, "brain-id"), NodeProtocol.decode("""{"type":"welcome","protocol":1,"userId":"u","ackSeq":{},"sourceAckSeq":4,"nodeId":"brain-id"}"""))
        val ping = NodeProtocol.decode("""{"type":"ping","at":1788888888000}""") as HubFrame.Ping
        assertEquals(1788888888000, NodeProtocol.pong(ping.at).getLong("at"))
        val call = NodeProtocol.decode("""{"type":"tool.call","callId":"c","adapterId":"hit","toolName":"hit_messages","expectedEffect":"read","args":{"chat":"42"}}""") as HubFrame.Call
        assertEquals("42", (call.args as JSONObject).getString("chat"))
        assertEquals("read", call.effect)
        assertEquals(HubFrame.Cancel(call.id), NodeProtocol.decode("""{"type":"tool.cancel","callId":"c"}"""))
        assertEquals(HubFrame.SourceAck(3), NodeProtocol.decode("""{"type":"source.ack","seq":3}"""))
        assertEquals(HubFrame.SourceAck(3, "source_disabled"),
            NodeProtocol.decode("""{"type":"source.ack","seq":3,"error":{"code":"source_disabled"}}"""))
        assertEquals(HubFrame.SourceGap(4), NodeProtocol.decode("""{"type":"source.error","expectedSeq":4}"""))
        val result = NodeProtocol.result(call.id, ToolOutput("status", attachments = listOf("attachment")))
        assertTrue(result.getBoolean("ok"))
        assertFalse(result.getBoolean("isError"))
        assertEquals("attachment", result.getJSONArray("attachmentIds").getString(0))
        assertFalse(NodeProtocol.result("c", ToolOutput("failure", true)).has("attachmentIds"))
    }

    @Test fun rejectsMalformedProtocolFrames() {
        assertThrows(IllegalArgumentException::class.java) {
            NodeProtocol.decode("""{"type":"welcome","protocol":2,"userId":"u","ackSeq":{}}""")
        }
        assertThrows(IllegalArgumentException::class.java) {
            NodeProtocol.decode("""{"type":"welcome","protocol":1,"userId":"u","ackSeq":[]}""")
        }
        assertEquals(HubFrame.Ignored, NodeProtocol.decode("""{"type":"task.start"}"""))
        // Android does not advertise or consume host sync. New Brain frames are safely ignored.
        assertEquals(HubFrame.Ignored, NodeProtocol.decode("""{"type":"host.snapshot","callId":"sync-1","snapshot":{"version":1,"documents":{}}}"""))
        assertEquals(0, NodeProtocol.hello("n", "test", "1", JSONArray()).getJSONArray("plugins").length())
    }

    @Test fun protocolRejectionTellsTheStatusLineWhichSideToUpgrade() {
        val node = NodeMessage("Alter 服务器版本较新，请升级节点", "Alter 服務器版本較新，請升級節點")
        val server = NodeMessage("Alter 服务器版本较旧，请升级服务器", "Alter 服務器版本較舊，請升級服務器")
        assertEquals(HubFrame.Rejected(node), NodeProtocol.decode(
            """{"type":"rejected","code":"PROTOCOL_VERSION_MISMATCH","upgrade":"node"}"""))
        assertEquals(HubFrame.Rejected(server), NodeProtocol.decode(
            """{"type":"rejected","code":"PROTOCOL_VERSION_MISMATCH","upgrade":"server"}"""))
        assertEquals(HubFrame.Rejected(node), NodeProtocol.decode(
            """{"type":"rejected","code":"PROTOCOL_VERSION_MISMATCH","serverProtocolVersion":2}"""))
        assertEquals(HubFrame.Rejected(), NodeProtocol.decode("""{"type":"rejected","reason":"Invalid node token"}"""))
        assertEquals(server, NodeProtocol.protocolClose(1008, "PROTOCOL_VERSION_MISMATCH:server"))
        assertEquals(null, NodeProtocol.protocolClose(1008, ""))
    }

    @Test fun backoffCapsAndResetsOnWelcome() {
        val backoff = ReconnectBackoff()
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 60_000L, 60_000L),
            List(8) { backoff.take() })
        backoff.reset()
        assertEquals(1_000L, backoff.take())
    }

    @Test fun outboxReplaysAfterRestartAndDoesNotReuseAcknowledgedSequences() = runTest {
        var disk: String? = null
        fun open() = SourceOutbox({ disk }, { disk = it })
        fun item(id: Int) = json("id" to "$id", "title" to "title $id")
        val first = open()
        assertEquals(1L, first.append("source", 10, item(1)).getLong("seq"))
        first.append("source", 11, item(2))
        val reopened = open()
        assertEquals(listOf(2L), reopened.replay(1).map { it.getLong("seq") })
        reopened.acknowledge(1)
        reopened.acknowledge(0)
        assertEquals(listOf(2L), open().replay(0).map { it.getLong("seq") })
        reopened.acknowledge(2)
        assertTrue(open().replay(0).isEmpty())
        assertEquals(3L, open().append("source", 12, item(3)).getLong("seq"))
    }

    @Test fun stagedHandoffIsIdempotentAfterAnAckAndNodeRestart() = runTest {
        var disk: String? = null
        fun open() = SourceOutbox({ disk }, { disk = it })
        fun row(number: Long) = StagedSourceItem(number, 10, json("id" to "$number", "title" to "HIT"))
        open().acknowledge(40)
        open().appendStaged(HIT_SOURCE_ID, listOf(row(50), row(51)))
        assertEquals(listOf(41L, 42L), open().replay(40).map { it.getLong("seq") })
        open().acknowledge(42)
        open().appendStaged(HIT_SOURCE_ID, listOf(row(50), row(51), row(52)))
        val replay = open().replay(0).single()
        assertEquals(43L, replay.getLong("seq"))
        assertEquals("52", replay.getJSONObject("item").getString("id"))
    }
}
