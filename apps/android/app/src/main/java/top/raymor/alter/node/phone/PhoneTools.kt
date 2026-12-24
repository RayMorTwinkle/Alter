package top.raymor.alter.node.phone

import android.Manifest
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.CallLog
import android.provider.ContactsContract
import android.provider.Telephony
import android.telecom.TelecomManager
import android.telephony.SmsManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import top.raymor.alter.node.core.HubFrame
import top.raymor.alter.node.core.ToolOutput
import top.raymor.alter.node.core.json
import top.raymor.alter.node.core.string

internal class PhoneTools(private val app: Context) {
    fun contact(number: String): String? {
        if (!PhonePermissions.has(app, Manifest.permission.READ_CONTACTS) || number.isBlank()) return null
        return runCatching {
            app.contentResolver.query(Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number)),
                arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
        }.getOrNull()
    }
    private fun permission(vararg names: String) {
        val missing = names.filterNot { PhonePermissions.has(app, it) }
        require(missing.isEmpty()) { "缺少权限：${missing.joinToString { it.substringAfterLast('.') }}；请在本机设置申请。" }
    }
    private val device = AndroidCallDevice(app)
    fun releaseSpeaker() { runCatching { device.release() } }

    suspend fun execute(call: HubFrame.Call, source: PhoneSource, ai: AiAnswer, enabled: () -> Boolean): ToolOutput = withContext(Dispatchers.IO) {
        try {
            require(enabled()) { "电话短信插件已关闭。" }
            val args = call.args as? JSONObject ?: json()
            val effect = if (call.tool in listOf("phone_sms", "phone_calls", "phone_contacts")) "read" else "irreversible"
            require(call.effect == effect) { "操作效果与审批不一致，请重新审批。" }
            if (call.tool == "phone_ai_answer" || call.tool == "phone_takeover")
                return@withContext withContext(Dispatchers.Main.immediate) {
                    require(enabled())
                    ai.tool(call)
                }
            val result = when (call.tool) {
                "phone_sms" -> { permission(Manifest.permission.READ_SMS); listSms(args) }
                "phone_calls" -> { permission(Manifest.permission.READ_CALL_LOG); listCalls(args) }
                "phone_contacts" -> { permission(Manifest.permission.READ_CONTACTS); listContacts(args) }
                "phone_dial" -> {
                    permission(Manifest.permission.CALL_PHONE)
                    require(args.length() == 1) { "拨号仅支持 number。" }
                    val number = destination(args)
                    require(enabled()) { "插件已关闭，未拨号。" }
                    app.getSystemService(TelecomManager::class.java).placeCall(Uri.fromParts("tel", number, null), Bundle.EMPTY)
                    json("status" to "submitted", "message" to "状态：已请求拨打 $number，通话在手机上进行。")
                }
                "phone_send_sms" -> {
                    permission(Manifest.permission.SEND_SMS)
                    require(args.keys().asSequence().all { it in setOf("number", "text", "subscriptionId") }) { "未知发送参数。" }
                    val number = destination(args)
                    val text = args.string("text").orEmpty()
                    require(text.isNotBlank() && text.length <= 4000) { "短信正文须为 1 至 4000 个字符。" }
                    @Suppress("DEPRECATION")
                    val manager = if (args.has("subscriptionId")) {
                        require(args.opt("subscriptionId") is Number && args.getInt("subscriptionId") >= 0) { "SIM 参数无效。" }
                        SmsManager.getSmsManagerForSubscriptionId(args.getInt("subscriptionId"))
                    } else SmsManager.getDefault()
                    require(manager.subscriptionId >= 0 && manager.subscriptionId != Int.MAX_VALUE) { "没有默认短信 SIM，请指定 subscriptionId。" }
                    require(enabled()) { "插件已关闭，未提交短信。" }
                    val parts = manager.divideMessage(text)
                    // No automatic retry: the modem may have accepted a previous part before an exception.
                    if (parts.size == 1) manager.sendTextMessage(number, null, text, null, null)
                    else manager.sendMultipartTextMessage(number, null, parts, null, null)
                    json("status" to "submitted", "message" to "状态：已提交，不代表已送达。共 ${parts.size} 段短信至 $number。")
                }
                "phone_answer", "phone_silence" -> {
                    require(args.length() == 0) { "接听和静音不接受参数。" }
                    permission(Manifest.permission.READ_PHONE_STATE)
                    val answer = call.tool == "phone_answer"
                    if (answer) permission(Manifest.permission.ANSWER_PHONE_CALLS, Manifest.permission.MODIFY_AUDIO_SETTINGS)
                    if (answer && withContext(Dispatchers.Main.immediate) { ai.take() } &&
                        device.state == android.telephony.TelephonyManager.CALL_STATE_OFFHOOK)
                        return@withContext ToolOutput("AI 已停止，请在手机上通话。")
                    val ring = source.ringId()
                    return@withContext IncomingCall(device).run(answer,
                        current = { enabled() && (ring == null || source.ringId() == ring) },
                        updated = { if (enabled()) source.updateRing(ring, answer) })
                }
                "phone_hangup" -> {
                    permission(Manifest.permission.ANSWER_PHONE_CALLS)
                    @Suppress("DEPRECATION")
                    val ended = withContext(Dispatchers.Main.immediate) {
                        ai.cancel(takeover = true)
                        enabled() && app.getSystemService(TelecomManager::class.java).endCall()
                    }
                    if (ended) json("status" to "ok", "message" to "状态：已请求挂断或拒接当前电话。")
                    else json("status" to "unavailable", "message" to "状态：未挂断。当前无通话，或系统不允许此操作。")
                }
                else -> error("未知电话短信工具。")
            }
            val receipt = if (effect == "read") result.toString() else result.getString("message")
            ToolOutput(receipt, result.optString("status") in setOf("error", "unavailable"))
        } catch (e: CancellationException) { throw e }
        catch (e: SecurityException) { ToolOutput(json("status" to "error", "message" to "状态：系统拒绝访问，请检查电话短信权限或系统拨号器限制。").toString(), true) }
        catch (e: IllegalArgumentException) { ToolOutput(json("status" to "error", "message" to "状态：${e.message}").toString(), true) }
        catch (_: Exception) { ToolOutput(json("status" to "error", "message" to "状态：操作失败；如为发送，提交结果可能不确定，请先检查系统短信，勿自动重发。").toString(), true) }
    }

    private fun destination(args: JSONObject): String {
        val number = args.string("number").orEmpty()
        require(number.matches(Regex("\\+?[0-9][0-9 ()-]{1,30}")) && number.count { it.isDigit() } >= 2) { "请输入完整电话号码。" }
        return number
    }

    private fun listContacts(args: JSONObject): JSONObject {
        require(args.keys().asSequence().all { it in setOf("number", "query", "cursor", "limit") }) { "未知联系人筛选参数。" }
        val limit = if (args.has("limit")) args.getInt("limit") else 30
        require(limit in 1..100) { "limit 须为 1 至 100。" }
        val cursor = args.string("cursor") ?: "0@0"
        require(cursor.matches(Regex("0@[0-9]+")) && cursor.drop(2).toLongOrNull() != null) { "翻页游标无效。" }
        val query = args.string("query").orEmpty()
        val filter = args.string("number").orEmpty()
        val rows = mutableListOf<JSONObject>()
        app.contentResolver.query(Phone.CONTENT_URI, arrayOf(Phone._ID, Phone.DISPLAY_NAME, Phone.NUMBER),
            "_id > ?", arrayOf(cursor.drop(2)), "_id ASC")?.use { c ->
            while (c.moveToNext()) {
                val name = c.getString(1).orEmpty()
                val number = c.getString(2).orEmpty()
                if (number.isBlank() || !number.contains(filter) || (!name.contains(query, true) && !number.contains(query))) continue
                rows += json("id" to c.getString(0), "name" to name, "number" to number)
                if (rows.size > limit) break
            }
        } ?: error("联系人不可用")
        return page(rows, limit)
    }

    private data class Filter(val selection: String, val args: Array<String>, val limit: Int)
    private fun filter(args: JSONObject, numberColumn: String): Filter {
        require(args.keys().asSequence().all { it in setOf("number", "query", "category", "since", "before", "cursor", "limit") }) { "未知筛选参数。" }
        val limit = if (args.has("limit")) args.getInt("limit") else 30
        require(limit in 1..100) { "limit 须为 1 至 100。" }
        val terms = mutableListOf<String>(); val values = mutableListOf<String>()
        for ((name, op) in listOf("since" to ">=", "before" to "<")) if (args.has(name)) {
            require(args.opt(name) is Number && args.getLong(name) >= 0) { "$name 须为毫秒时间戳。" }
            terms += "date $op ?"; values += args.getLong(name).toString()
        }
        args.string("number")?.let { terms += "$numberColumn LIKE ? ESCAPE '\\'"; values += "%${escape(it)}%" }
        args.string("cursor")?.let {
            val parts = it.split('@'); require(parts.size == 2 && parts.all { p -> p.toLongOrNull()?.let { n -> n >= 0 } == true }) { "翻页游标无效。" }
            terms += "(date < ? OR (date = ? AND _id < ?))"; values += listOf(parts[0], parts[0], parts[1])
        }
        return Filter(terms.joinToString(" AND ").ifBlank { "1" }, values.toTypedArray(), limit)
    }
    private fun escape(value: String) = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    private fun listSms(args: JSONObject): JSONObject {
        val f = filter(args, "address")
        val category = args.string("category")
        require(category == null || category in setOf("verification", "marketing", "other")) { "短信类别无效。" }
        val query = args.string("query")
        val rows = mutableListOf<JSONObject>()
        app.contentResolver.query(Telephony.Sms.CONTENT_URI, arrayOf("_id", "address", "body", "date", "type", "read", "sub_id"),
            f.selection, f.args, "date DESC, _id DESC")?.use { c ->
            while (c.moveToNext()) {
                val number = c.getString(1).orEmpty(); val body = c.getString(2).orEmpty()
                val classified = SmsClassifier.classify(number, body)
                if (category != null && category != classified.category) continue
                if (query != null && !body.contains(query, true) && !number.contains(query, true)) continue
                rows += json("id" to c.getString(0), "number" to number, "body" to body.take(16000), "at" to c.getLong(3),
                    "direction" to if (c.getInt(4) == 1) "incoming" else "outgoing", "category" to classified.category,
                    "code" to classified.code, "read" to (c.getInt(5) != 0), "subscriptionId" to c.getInt(6))
                if (rows.size > f.limit) break
            }
        } ?: error("系统记录不可用")
        return page(rows, f.limit)
    }
    private fun listCalls(args: JSONObject): JSONObject {
        val f = filter(args, "number")
        val rows = mutableListOf<JSONObject>(); val query = args.string("query")
        app.contentResolver.query(CallLog.Calls.CONTENT_URI, arrayOf("_id", "number", "date", "type", "duration", "name"),
            f.selection, f.args, "date DESC, _id DESC")?.use { c ->
            while (c.moveToNext()) {
                val number = c.getString(1).orEmpty(); val name = c.getString(5)
                if (query != null && !number.contains(query, true) && name?.contains(query, true) != true) continue
                rows += json("id" to c.getString(0), "number" to number, "at" to c.getLong(2), "category" to callCategory(c.getInt(3)),
                    "duration" to c.getLong(4), "name" to name)
                if (rows.size > f.limit) break
            }
        } ?: error("系统记录不可用")
        return page(rows, f.limit)
    }
    private fun page(rows: List<JSONObject>, limit: Int): JSONObject {
        var budget = 100_000
        val shown = rows.take(limit).takeWhile { budget -= it.toString().length; budget >= 0 }
        val last = shown.lastOrNull()
        return json("status" to if (shown.isEmpty()) "empty" else "ok", "message" to "状态：${if (shown.isEmpty()) "空结果" else "成功"}，共 ${shown.size} 条。",
            "items" to JSONArray(shown), "nextCursor" to if (rows.size > shown.size && last != null) "${last.optLong("at", 0)}@${last.getString("id")}" else null)
    }
}
internal fun callCategory(type: Int) = when (type) {
    1 -> "incoming"; 2 -> "outgoing"; 3 -> "missed"; 4 -> "voicemail"; 5 -> "rejected"; 6 -> "blocked"; else -> "other"
}
