package top.raymor.alter.node.phone

import org.json.JSONArray
import org.json.JSONObject
import top.raymor.alter.node.core.json

internal object PhoneInventory {
    const val ID = "phone"
    const val AUDIO = "audio"
    const val SOURCE = "phone-messages"
    private fun string(description: String) = json("type" to "string", "description" to description)
    private fun tool(name: String, description: String, effect: String, properties: JSONObject, vararg required: String) = json(
        "name" to name, "description" to description, "effect" to effect, "defaultEffect" to effect,
        "explicitApproval" to (effect == "irreversible"),
        "directCallers" to JSONArray(if (name in setOf("phone_ai_answer", "phone_takeover", "phone_answer", "phone_silence", "phone_hangup"))
            listOf("adapter", "user") else listOf("adapter")),
        "inputSchema" to json("type" to "object", "properties" to properties, "additionalProperties" to false,
            "required" to JSONArray(required.toList())))
    private fun destination() = string("Destination phone number.").put("pattern", "^\\+?[0-9](?=[ ()-]*[0-9])[0-9 ()-]{1,30}$")
    private fun filter(description: String) = string(description).put("minLength", 1).put("maxLength", 512)
    private fun filters(contacts: Boolean = false) = json(
        "number" to filter("Phone number substring."), "query" to filter("Text substring."),
        "since" to json("type" to "integer", "minimum" to 0, "maximum" to 9007199254740991L, "description" to "Inclusive Unix milliseconds."),
        "before" to json("type" to "integer", "minimum" to 0, "maximum" to 9007199254740991L, "description" to "Exclusive Unix milliseconds."),
        "cursor" to filter("Exact nextCursor returned by the previous page; preserve filters.")
            .put("pattern", if (contacts) "^0@[0-9]+$" else "^[0-9]+@[0-9]+$"),
        "limit" to json("type" to "integer", "minimum" to 1, "maximum" to 100, "default" to 30))
    fun report(enabled: Boolean, missing: List<String>) = json(
        "id" to ID, "name" to "电话短信", "enabled" to enabled,
        // Keep reads available with partial permissions; each operation checks exactly what it needs.
        "state" to when { !enabled -> "off"; missing.isNotEmpty() -> "error"; else -> "ok" }, "detail" to detail(enabled, missing) + AudioAdapters.current.run {
            " 音频适配器 $name（" + (if (verified) "已验证远程接听" else "此设备未验证") + "）。"
        },
        "streams" to JSONArray().put(json("id" to AUDIO, "kind" to "audio", "direction" to "duplex")),
        "tools" to JSONArray(listOf(
            tool("phone_sms", "List/search this Android device's SMS, newest first. Categories: verification (with extracted code), marketing, other. Filters and nextCursor apply to the device SMS store.", "read",
                filters().put("category", json("type" to "string", "enum" to JSONArray(listOf("verification", "marketing", "other"))))),
            tool("phone_send_sms", "Send SMS from this Android device. Always requires approval for the exact number and text. Optional subscriptionId selects a SIM; a multi-SIM device without a default SMS SIM requires it. Receipt confirms submission only, not delivery. Never retry automatically after an uncertain result.", "irreversible",
                json("number" to destination(), "text" to string("Complete SMS text.").put("pattern", "\\S").put("maxLength", 4000),
                    "subscriptionId" to json("type" to "integer", "minimum" to 0, "maximum" to 2147483646)), "number", "text"),
            tool("phone_contacts", "Search phone contacts by name or number. One row per phone number.", "read",
                filters(contacts = true).apply { remove("since"); remove("before") }),
            tool("phone_dial", "Place a call directly on this Android phone. Requires approval for this number. Audio stays on the phone. Never retry automatically.", "irreversible",
                json("number" to destination()), "number"),
            tool("phone_calls", "List/search call history on this Android device, newest first. Includes incoming/outgoing/missed/rejected categories and duration in seconds.", "read", filters()),
            tool("phone_ai_answer", "Let the AI assistant answer this ring. Requires approval.", "irreversible",
                json("ref" to filter("Current ring ID.")), "ref"),
            tool("phone_takeover", "Stop AI and return this call to the phone. Requires approval.", "irreversible",
                json("ref" to filter("Active session ID.")), "ref"),
            tool("phone_answer", "Answer the ringing call on this phone and enable speakerphone. Audio stays on the phone. Requires approval. Never retry automatically.", "irreversible", json()),
            tool("phone_silence", "Silence only the current ringtone without rejecting the call. May use a root volume key fallback. Requires approval.", "irreversible", json()),
            tool("phone_hangup", "Reject the ringing call or hang up the current call on this Android device. Requires approval. Returns an explicit unsupported/error result if the system disallows it.", "irreversible", json()),
        )))
    fun detail(enabled: Boolean, missing: List<String>) = when {
        !enabled -> "电话短信插件已关闭。"
        missing.isNotEmpty() -> "缺少权限：${missing.joinToString { it.substringAfterLast('.') }}。请在本机申请权限；有 root 可尝试修复。"
        else -> "电话短信已就绪。模型发送短信、拨号、接听、静音和挂断须审批。"
    }
}
