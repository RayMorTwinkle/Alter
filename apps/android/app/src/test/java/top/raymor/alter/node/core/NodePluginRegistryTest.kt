package top.raymor.alter.node.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NodePluginRegistryTest {
    private class Fake(override val id: String) : NodePlugin {
        override val name = id
        private var on = true
        override val enabled get() = on
        val events = mutableListOf<String>()
        val stream = object : NodeStream {
            override val activeId: String? = null
            override fun start(request: HubFrame.StreamStart, send: (JSONObject) -> Unit) {}
            override fun signal(frame: HubFrame.Signal) {}
            override fun stop(reason: String, id: String?) {}
        }
        override val streams = mapOf("audio" to stream)
        override val source get() = json("id" to "$id-events", "adapterId" to id)
        override fun report() = json("id" to id, "enabled" to enabled)
        override fun state() = PluginState(id, name, enabled, "ok", null)
        override fun settings(text: SettingsText, checks: List<KeepAliveCheck>?) =
            SettingGroup("plugin.$id", name, emptyList(), pluginId = id)
        override suspend fun apply(request: HubFrame.SettingsApply) = error("unexpected setting")
        override suspend fun execute(call: HubFrame.Call, pair: Pairing): ToolOutput {
            events += call.tool
            return ToolOutput(id)
        }
        override suspend fun start(scope: CoroutineScope) { events += "start" }
        override suspend fun setEnabled(enabled: Boolean) { on = enabled; events += "enabled=$enabled" }
        override suspend fun poll() { events += "poll" }
        override fun online() { events += "online" }
        override fun stop() { events += "stop" }
    }

    @Test fun routesByAdapterAndRejectsUnknownIds() = runTest {
        val a = Fake("a")
        val b = Fake("b")
        val registry = NodePluginRegistry(listOf(a, b))
        assertEquals(a.stream, registry.streams["a" to "audio"])
        assertEquals(b.stream, registry.streams["b" to "audio"])
        val pair = Pairing("device", "https://alter.test", "node", "user.token", "")
        val call = HubFrame.Call("1", "b", "read", null, "read")
        assertEquals("b", registry.execute(call, pair).text)
        assertTrue(registry.execute(call.copy(adapter = "unknown"), pair).error)
        assertTrue(a.events.isEmpty())
        assertEquals(listOf("read"), b.events)
        assertTrue(runCatching { NodePluginRegistry(listOf(a, Fake("a"))) }.isFailure)
    }

    @Test fun disabledPluginStaysInInventoryButDoesNotPollOrReceiveOnline() = runTest {
        val a = Fake("a")
        val b = Fake("b")
        val registry = NodePluginRegistry(listOf(a, b))
        registry.start(this)
        assertEquals(listOf("b-events", "a-events"), registry.sources().objects().map { it.getString("id") })
        registry.setEnabled("a", false)
        assertEquals(listOf("a", "b"), registry.inventory().objects().map { it.getString("id") })
        assertEquals("b-events", registry.sources().objects().single().getString("id"))
        registry.poll()
        registry.online()
        registry.setEnabled("a", true)
        registry.poll()
        registry.stop()
        assertEquals(listOf("start", "enabled=false", "enabled=true", "poll", "stop"), a.events)
        assertEquals(listOf("start", "poll", "online", "poll", "stop"), b.events)
    }
}
