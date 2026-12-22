package top.raymor.alter.node.core

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class PluginFramesTest {
    private fun JSONObject.fields() = keys().asSequence().associateWith { get(it) }

    @Test fun desktopAndAndroidSharePluginFrames() {
        val frames = JSONObject(File("../../../packages/node-protocol/test/fixtures/plugin-frames.json").readText())
        val inventory = frames.getJSONObject("inventory").getJSONArray("plugins")
        val hello = NodeProtocol.hello("device", "Android", "test", inventory)
        val call = NodeProtocol.decode(frames.getJSONObject("call").toString()) as HubFrame.Call
        val plugin = hello.getJSONArray("plugins").getJSONObject(0)
        val tool = plugin.getJSONArray("tools").getJSONObject(0)
        assertEquals(plugin.getString("id"), call.adapter)
        assertEquals(tool.getString("name"), call.tool)
        assertEquals(tool.getString("effect"), call.effect)
        val output = ToolOutput((call.args as JSONObject).getString("text"))
        assertEquals(frames.getJSONObject("result").fields(), NodeProtocol.result(call.id, output).fields())
        val cancel = NodeProtocol.decode(frames.getJSONObject("cancel").toString()) as HubFrame.Cancel
        val cancelled = ToolOutput("状态：请求已取消。如仍需结果，请重新调用。", true)
        assertEquals(frames.getJSONObject("cancelled").fields(), NodeProtocol.result(cancel.id, cancelled).fields())
    }
}
