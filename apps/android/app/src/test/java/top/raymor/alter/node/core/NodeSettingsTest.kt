package top.raymor.alter.node.core

import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import top.raymor.alter.node.hit.*
import top.raymor.alter.node.phone.PhoneSettings
import top.raymor.alter.node.phone.phoneSettings
import top.raymor.alter.node.ui.strings
import java.util.Locale

class NodeSettingsTest {
    private val hans = SettingsText(Locale.SIMPLIFIED_CHINESE)
    private val checks = listOf(
        KeepAliveCheck("root", "", true, null, "none"),
        KeepAliveCheck("node.doze", "", false, null, "auto"),
        KeepAliveCheck("node.notifications", "", false, null, "settings"),
        KeepAliveCheck("node.vivo_background", "", false, null, "settings"),
        KeepAliveCheck("node.vivo_autostart", "", false, null, "settings"),
        KeepAliveCheck("hit.doze", "", true, null, "auto"),
        KeepAliveCheck("hit.bucket", "", true, null, "auto"),
        KeepAliveCheck("hit.vivo_background", "", false, null, "settings"),
    )
    private val state = NodeState(name = "平板", connection = Connection.Online, onlineRatio24h = 0.99,
        outages = (4 downTo 1).map { Outage(it * 60_000L, null, "reason $it") },
        plugins = listOf(PluginState(HitInventory.ID, "哈工大", true, "error", "hook error")))

    @Test fun describesReadOnlyConnectionAndEditableSettingsInTheWireShape() {
        val settings = hans.describeWithPlugins(state, checks, setOf("node.vivo_background"))
        assertEquals(listOf("connection", "keepalive", "plugin.hit", "plugin.phone", "device"), settings.groups.map { it.id })
        val connection = settings.groups[0].items
        assertEquals(listOf("connection.status", "connection.online24h", "connection.outage.1",
            "connection.outage.2", "connection.outage.3"), connection.map { it.id })
        assertTrue(connection.all { it.actions.isEmpty() && it.control == null })
        assertEquals("99%", connection[1].detail)
        assertEquals(listOf("reason 4", "reason 3", "reason 2"), connection.drop(2).map { it.detail })
        assertEquals(FIX, settings.item("node.limits")!!.actions.single().id)
        assertTrue(settings.item("node.limits")!!.actions.single().local)
        assertTrue(settings.item("hit.limits")!!.actions.isEmpty())
        assertEquals(OPEN_SETTINGS, settings.item("node.notifications")!!.actions.single().id)
        assertEquals(SettingControl.Toggle(true), settings.item("node.vivo_background")!!.control)
        assertNull(settings.owner("hit.vivo_background"))
        assertEquals("hit", settings.owner(HIT_MIRROR))
        assertEquals("phone", settings.owner("phone.permissions"))
        assertEquals(SettingControl.Toggle(false), settings.item("hit.vivo_background")!!.control)
        assertEquals("error", settings.item("hit.status")!!.state)
        assertEquals("hook error", settings.item("hit.status")!!.detail)
        assertNull(settings.item("hit.source"))
        assertTrue(settings.item(HIT_MIRROR)!!.detail!!.contains("2 个会话 · 6 条消息 · 3 个文件 · 4 KB"))
        assertEquals(SettingControl.Text("平板"), settings.item(DEVICE_NAME)!!.control)

        val wire = NodeProtocol.settingsState(settings)
        assertEquals("settings.state", wire.getString("type"))
        val groups = wire.getJSONObject("settings").getJSONArray("groups").objects()
        assertEquals(listOf("anywhere", "device", "device", "device", "anywhere"), groups.map { it.getString("scope") })
        val plugin = groups[2]
        assertEquals(HitInventory.ID, plugin.getString("pluginId"))
        val enabled = plugin.getJSONArray("items").getJSONObject(0).getJSONObject("control")
        assertEquals("toggle", enabled.getString("type"))
        assertTrue(enabled.getBoolean("value"))
        val clear = plugin.getJSONArray("items").objects().single { it.getString("id") == HIT_MIRROR }
            .getJSONArray("actions").getJSONObject(0)
        assertEquals(CLEAR, clear.getString("id"))
        assertEquals("danger", clear.getString("style"))
        assertFalse(clear.getBoolean("local"))
        assertTrue(clear.getString("confirm").isNotBlank())
    }

    @Test fun localizesTraditionalAndSimplifiedAndHandlesMissingChecks() {
        val noRoot = checks.take(1).map { it.copy(ok = false) } +
            KeepAliveCheck("node.doze", "", false, null, "settings") +
            KeepAliveCheck("hit.installed", "", false, null, "none")
        val hant = SettingsText(Locale.forLanguageTag("zh-Hant-CN"))
        val settings = hant.describeWithPlugins(state, noRoot, emptySet())
        assertEquals("後台保活", settings.groups[1].title)
        assertEquals("近 24 小時在線率", settings.item("connection.online24h")!!.title)
        assertEquals(SettingAction(OPEN_SETTINGS, "去設置", "plain", local = true),
            settings.item("node.limits")!!.actions.single())
        assertEquals("當前 Android 用戶下未安裝", settings.item("hit.limits")!!.detail)
        assertNull(settings.item("node.vivo_background"))
        assertEquals("后台保活", hans.describeWithPlugins(state, null, emptySet()).groups[1].title)
        val unknown = hans.describeWithPlugins(NodeState(), null, emptySet())
        assertEquals("unknown", unknown.item("root")!!.state)
        assertEquals("unknown", unknown.item("node.limits")!!.state)
        assertNotNull(unknown.item("connection.outages"))
    }

    @Test fun webPreferenceOverridesSystemLocaleInSettingsAndNativeUi() {
        fun verify(system: String, preference: String?, expected: String) {
            val locale = Locale.forLanguageTag(system)
            val settings = SettingsText(locale, preference).describeWithPlugins(state, checks, emptySet())
            assertEquals(expected, settings.groups.first().title)
            assertEquals(expected, strings(locale, preference).connection)
        }

        verify("zh-CN", "hant", "連接")
        verify("zh-TW", "hans", "连接")
        verify("en-US", "hans", "连接")
        verify("zh-CN", null, "连接")
        verify("zh-TW", null, "連接")
        verify("zh-Hant-CN", null, "連接")
        verify("zh-Hans-TW", null, "连接")
        verify("zh", null, "连接")
        verify("en-US", null, "連接")
        verify("zh-CN", "invalid", "连接")
    }

    @Test fun localeChangePersistsRefreshesAndRequestsOneFreshSettingsReport() {
        var persisted: String? = null
        var writes = 0
        var current = state
        val reports = mutableListOf<JSONObject>()
        fun openPreference() = NodeLocalePreference({ persisted }, { persisted = it; writes++ })
        val preference = openPreference()

        fun set(tag: String) = preference.update(tag, refresh = { current = current.copy(locale = it) }, reportSettings = {
            assertEquals(persisted, current.locale)
            val text = SettingsText(Locale.SIMPLIFIED_CHINESE, current.locale)
            reports += NodeProtocol.settingsState(text.describeWithPlugins(current, checks, emptySet()))
        })

        set("hant")
        assertEquals("hant", openPreference().tag)
        set("hant")
        set("HANS")
        set("zh-CN")
        set("")
        assertEquals("hant", openPreference().tag)
        assertEquals(1, writes)
        assertEquals(1, reports.size)
        set("hans")
        assertEquals("hans", openPreference().tag)
        assertEquals(2, writes)
        assertEquals(listOf("連接", "连接"), reports.map {
            assertEquals("settings.state", it.getString("type"))
            it.getJSONObject("settings").getJSONArray("groups").getJSONObject(0).getString("title")
        })
    }

    @Test fun appliesControlsAndRemoteActionAndPreservesThePairingIdentityOnRename() = runTest {
        val pairing = Pairing("device-id", "https://alter.test", "平板", "user.token", "session=abc", "brain-id")
        val settings = hans.describeWithPlugins(state, checks, emptySet())
        val toggles = mutableMapOf<String, Boolean>()
        var cleared = 0
        suspend fun apply(raw: String) = applyNodeSetting(NodeProtocol.decode(raw) as HubFrame.SettingsApply, settings, hans,
            setToggle = { item, value -> toggles[item] = value },
            rename = { pairing.withMetadata(name = it) },
            runAction = { _, _ -> cleared++ })

        assertNull(apply("""{"type":"settings.apply","seq":1,"item":"hit.enabled","value":false}""").error)
        assertNull(apply("""{"type":"settings.apply","seq":2,"item":"node.vivo_autostart","value":true}""").error)
        assertNotNull(apply("""{"type":"settings.apply","seq":5,"item":"hit.source","value":false}""").error)
        assertEquals(mapOf("hit.enabled" to false, "node.vivo_autostart" to true), toggles)
        assertNull(apply("""{"type":"settings.apply","seq":3,"item":"hit.mirror","action":"clear"}""").error)
        assertEquals(1, cleared)
        val result = apply("""{"type":"settings.apply","seq":4,"item":"device.name","value":" 我的平板 "}""")
        val renamed = result.reconnect!!
        assertNull(result.error)
        assertEquals("我的平板", renamed.name)
        assertEquals(pairing.id, renamed.id)
        assertEquals(pairing.brainId, renamed.brainId)
        assertEquals(pairing.token, renamed.token)
        assertEquals(pairing.cookie, renamed.cookie)
    }

    @Test fun rejectsRemoteLocalActionsReadOnlySettingsAndMalformedChanges() = runTest {
        val settings = hans.describeWithPlugins(state, checks, emptySet())
        val invalid = listOf(
            HubFrame.SettingsApply(1, "node.limits", null, FIX),
            HubFrame.SettingsApply(2, "node.notifications", null, OPEN_SETTINGS),
            HubFrame.SettingsApply(3, "hit.mirror", false, CLEAR),
            HubFrame.SettingsApply(4, "hit.enabled", "true", null),
            HubFrame.SettingsApply(5, "device.name", "   ", null),
            HubFrame.SettingsApply(6, "device.name", "x".repeat(129), null),
            HubFrame.SettingsApply(7, "device.name", "x\ny", null),
            HubFrame.SettingsApply(8, "connection.status", true, null),
            HubFrame.SettingsApply(9, "missing", true, null),
            HubFrame.SettingsApply(10, "hit.mirror", null, true),
        )
        for (request in invalid) {
            val result = applyNodeSetting(request, settings, hans,
                setToggle = { _, _ -> throw AssertionError("unexpected toggle") },
                rename = { throw AssertionError("unexpected rename") },
                runAction = { _, _ -> throw AssertionError("unexpected clear") })
            assertNotNull(result.error)
            val reply = NodeProtocol.settingsResult(request.seq, result.error)
            assertEquals("settings.result", reply.getString("type"))
            assertEquals(request.seq, reply.getLong("seq"))
            assertFalse(reply.getBoolean("ok"))
            assertEquals(result.error, reply.getString("error"))
        }
        val success = NodeProtocol.settingsResult(11, null)
        assertTrue(success.getBoolean("ok"))
        assertFalse(success.has("error"))
    }

    @Test fun reportsPersistenceFailures() = runTest {
        val settings = hans.describeWithPlugins(state, checks, emptySet())
        val result = applyNodeSetting(HubFrame.SettingsApply(1, HIT_ENABLED, false, null), settings, hans,
            setToggle = { _, _ -> error("write failed") },
            rename = { throw AssertionError("unexpected rename") },
            runAction = { _, _ -> throw AssertionError("unexpected clear") })
        assertNotNull(result.error)
    }
}

private fun SettingsText.describeWithPlugins(node: NodeState, checks: List<KeepAliveCheck>?, confirmed: Set<String>) =
    describe(node, checks, confirmed, listOf(
        hitSettings(node.plugins.find { it.id == HitInventory.ID }, MirrorStats(2, 6, 3, 4096)),
        phoneSettings(null, checks, PhoneSettings(false, false, "", "", "0")),
    ), mapOf(HitInventory.ID to "哈工大"))
