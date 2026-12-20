package top.raymor.alter.node.core

import org.json.JSONArray
import org.json.JSONObject
import top.raymor.alter.node.hit.HitInventory
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

internal data class NodeSettings(val groups: List<SettingGroup>) {
    fun item(id: String): SettingItem? = groups.firstNotNullOfOrNull { group -> group.items.find { it.id == id } }

    fun toJson() = json("groups" to JSONArray(groups.map { it.toJson() }))
}

internal enum class SettingScope(val wire: String) {
    Anywhere("anywhere"), Device("device"),
}

internal data class SettingGroup(
    val id: String,
    val title: String,
    val items: List<SettingItem>,
    val scope: SettingScope = SettingScope.Anywhere,
    val pluginId: String? = null,
) {
    fun toJson() = json("id" to id, "title" to title, "scope" to scope.wire, "pluginId" to pluginId,
        "items" to JSONArray(items.map { it.toJson() }))
}

internal data class SettingItem(
    val id: String,
    val title: String,
    val titleSmall: String? = null,
    val detail: String? = null,
    val state: String? = null,
    val control: SettingControl? = null,
    val actions: List<SettingAction> = emptyList(),
) {
    fun toJson() = json("id" to id, "title" to title, "titleSmall" to titleSmall, "detail" to detail,
        "state" to state, "control" to control?.toJson(),
        "actions" to actions.takeIf { it.isNotEmpty() }?.let { JSONArray(it.map(SettingAction::toJson)) })
}

internal sealed interface SettingControl {
    fun toJson(): JSONObject

    data class Toggle(val value: Boolean) : SettingControl {
        override fun toJson() = json("type" to "toggle", "value" to value)
    }

    data class Text(val value: String, val placeholder: String? = null) : SettingControl {
        override fun toJson() = json("type" to "text", "value" to value, "placeholder" to placeholder)
    }
}

internal data class SettingAction(
    val id: String,
    val label: String,
    val style: String? = null,
    val confirm: String? = null,
    val local: Boolean = false,
) {
    fun toJson() = json("id" to id, "label" to label, "style" to style, "confirm" to confirm, "local" to local)
}

internal const val HIT_ENABLED = "hit.enabled"
internal const val HIT_MIRROR = "hit.mirror"
internal const val DEVICE_NAME = "device.name"
internal const val FIX = "fix"
internal const val OPEN_SETTINGS = "open-settings"
internal const val CLEAR = "clear"
internal val vivoSettingKeys = setOf("vivo_background", "vivo_autostart")

internal class SettingsText(private val locale: Locale = Locale.getDefault(), preference: String? = null) {
    private val simplified = isSimplifiedChinese(preference, locale)

    fun text(hans: String, hant: String) = if (simplified) hans else hant

    fun describe(node: NodeState, checks: List<KeepAliveCheck>?, confirmedVivo: Set<String>): NodeSettings =
        NodeSettings(listOf(connection(node), keepAlive(checks, confirmedVivo), plugin(node), phone(node, checks), device(node)))

    private fun connection(node: NodeState): SettingGroup {
        val (status, state) = when {
            node.connectionIssue != null -> (node.lastError ?: text("离线", "離線")) to "warn"
            node.connection == Connection.Online -> text("在线", "在線") to "ok"
            node.connection == Connection.Connecting -> text("连接中", "連接中") to "unknown"
            else -> text("离线", "離線") to "warn"
        }
        val items = buildList {
            add(SettingItem("connection.status", text("在线状态", "在線狀態"), state = state,
                detail = status))
            add(SettingItem("connection.online24h", text("近 24 小时在线率", "近 24 小時在線率"),
                detail = node.onlineRatio24h?.let { "${(it * 100).toInt()}%" } ?: text("暂无统计", "暫無統計")))
            val format = SimpleDateFormat("MM-dd HH:mm", locale)
            val outages = node.outages.take(3)
            if (outages.isEmpty()) add(SettingItem("connection.outages", text("最近断线", "最近斷線"),
                detail = text("近 24 小时没有断线记录", "近 24 小時沒有斷線記錄")))
            outages.forEachIndexed { index, outage ->
                val from = format.format(Date(outage.from))
                val to = outage.to?.let { format.format(Date(it)) } ?: text("至今", "至今")
                add(SettingItem("connection.outage.${index + 1}", text("最近断线", "最近斷線"),
                    titleSmall = "$from → $to", detail = outage.reason))
            }
        }
        return SettingGroup("connection", text("连接", "連接"), items)
    }

    private fun keepAlive(checks: List<KeepAliveCheck>?, confirmedVivo: Set<String>): SettingGroup {
        val byId = checks.orEmpty().associateBy { it.id }
        val root = byId["root"]?.ok
        val items = buildList {
            add(SettingItem("root", text("Root 权限", "Root 權限"), state = checkState(root),
                detail = when (root) {
                    true -> text("已授权", "已授權")
                    false -> text("在 KernelSU 管理器里给 Alter 授予超级用户", "在 KernelSU 管理器裡給 Alter 授予超級用戶")
                    null -> text("正在检查…", "正在檢查…")
                }))
            for ((key, label) in listOf("node" to "Alter", "hit" to "哈工大")) {
                val missing = byId["$key.installed"]?.ok == false
                val limits = keepAliveLimitChecks(key, checks.orEmpty())
                val failed = limits.count { !it.ok }
                val (detail, state, action) = when {
                    missing -> Triple(text("当前 Android 用户下未安装", "當前 Android 用戶下未安裝"), "warn", null)
                    checks == null || limits.isEmpty() -> Triple(text("正在检查…", "正在檢查…"), "unknown", null)
                    failed == 0 -> Triple(text("已解除", "已解除"), "ok", null)
                    root == true -> Triple(text("还有 $failed 项限制，可能被系统杀掉", "還有 $failed 項限制，可能被系統殺掉"),
                        "warn", SettingAction(FIX, text("修复", "修復"), "primary", local = true))
                    else -> Triple(text("需要 root 才能检查和解除所有限制", "需要 root 才能檢查和解除所有限制"),
                        "warn", openSettings())
                }
                add(SettingItem("$key.limits", text("系统后台限制", "系統後台限制"), label, detail, state,
                    actions = listOfNotNull(action)))
                if (key == "node") {
                    val notifications = byId["node.notifications"]?.ok
                    add(SettingItem("node.notifications", text("通知权限", "通知權限"), label,
                        detail = when (notifications) {
                            true -> text("已允许", "已允許")
                            false -> text("未允许", "未允許")
                            null -> text("正在检查…", "正在檢查…")
                        },
                        state = checkState(notifications),
                        actions = if (notifications == false) listOf(openSettings()) else emptyList()))
                }
                for (suffix in vivoSettingKeys) {
                    val id = "$key.$suffix"
                    if (id !in byId) continue
                    val confirmed = id in confirmedVivo
                    val setting = if (suffix == "vivo_background") text("vivo 后台高耗电", "vivo 後台高耗電")
                        else text("vivo 自启动", "vivo 自啟動")
                    // vivo keeps this state private, so the toggle records the user's own confirmation.
                    add(SettingItem(id, setting, label,
                        detail = if (confirmed) text("你已确认打开", "你已確認打開")
                            else text("系统读不到这项；在设置里打开后，把开关打开确认", "系統讀不到這項；在設置裡打開後，把開關打開確認"),
                        state = if (confirmed) "ok" else "unknown",
                        control = SettingControl.Toggle(confirmed), actions = listOf(openSettings())))
                }
            }
        }
        return SettingGroup("keepalive", text("后台保活", "後台保活"), items, scope = SettingScope.Device)
    }

    private fun plugin(node: NodeState): SettingGroup {
        val hit = node.plugins.find { it.id == HitInventory.ID }
        val (status, state) = when (hit?.status) {
            "ok" -> "正常" to "ok"
            "error" -> text("出错", "出錯") to "error"
            "needs_setup" -> text("需要设置", "需要設置") to "warn"
            "off" -> text("已关闭", "已關閉") to "unknown"
            else -> text("等待状态", "等待狀態") to "unknown"
        }
        val stats = hit?.mirror
        val detail = if (stats == null) text("暂无统计", "暫無統計") else {
            val size = when {
                stats.bytes >= 1L shl 30 -> String.format(locale, "%.1f GB", stats.bytes / (1L shl 30).toDouble())
                stats.bytes >= 1L shl 20 -> String.format(locale, "%.1f MB", stats.bytes / (1L shl 20).toDouble())
                else -> "${stats.bytes / 1024} KB"
            }
            text("${stats.chats} 个会话 · ${stats.messages} 条消息 · ${stats.files} 个文件 · $size",
                "${stats.chats} 個會話 · ${stats.messages} 條消息 · ${stats.files} 個文件 · $size")
        }
        return SettingGroup("plugin.hit", "哈工大插件", listOf(
            SettingItem(HIT_ENABLED, text("启用插件", "啟用插件"), control = SettingControl.Toggle(hit?.enabled == true)),
            SettingItem("hit.status", text("插件状态", "插件狀態"), status, hit?.detail, state),
            SettingItem(HIT_MIRROR, text("本地记录", "本地記錄"), detail = detail, actions = listOf(
                SettingAction(CLEAR, text("清空本地记录", "清空本地記錄"), "danger",
                    confirm = text("清空后下次读取会重新从服务器拉取。", "清空後下次讀取會重新從服務器拉取。")))),
        ), scope = SettingScope.Device, pluginId = HitInventory.ID)
    }

    private fun phone(node: NodeState, checks: List<KeepAliveCheck>?): SettingGroup {
        val phone = node.plugins.find { it.id == "phone" }
        return SettingGroup("plugin.phone", text("电话短信", "電話簡訊"), listOf(
            SettingItem("phone.enabled", text("启用插件", "啟用插件"), control = SettingControl.Toggle(phone?.enabled == true)),
            top.raymor.alter.node.phone.AudioAdapters.current.setting(this),
            SettingItem("phone.recording", text("通话录音与在线转写", "通話錄音與線上轉寫"),
                detail = text("须先启用插件并取得双方同意。手机暂存最多一天，上传 Brain 保存 30 天，交在线服务转写、总结。关闭清空待传录音。",
                    "須先啟用插件並取得雙方同意。手機暫存最多一天，上傳 Brain 保存 30 天，交線上服務轉寫、總結。關閉清空待傳錄音。"),
                control = SettingControl.Toggle(phone?.recording == true)),
            SettingItem("phone.aiAnswer", text("AI 代接", "AI 代接"),
                detail = text("须双方同意在线转写和合成。关闭录音也会保留代接文字 30 天。75 秒无新语句或服务失败会尝试挂断。",
                    "須雙方同意線上轉寫和合成。關閉錄音也會保留代接文字 30 天。75 秒無新語句或服務失敗會嘗試掛斷。"),
                control = SettingControl.Toggle(phone?.aiAnswer == true)),
            SettingItem("phone.greeting", text("AI 身份声明后的开场白", "AI 身分聲明後的開場白"),
                control = SettingControl.Text(phone?.greeting.orEmpty())),
            SettingItem("phone.instructions", text("代接说明", "代接說明"),
                control = SettingControl.Text(phone?.instructions.orEmpty())),
            SettingItem("phone.autoSeconds", text("自动代接等待秒数（0 关闭，5–60）", "自動代接等待秒數（0 關閉，5–60）"),
                control = SettingControl.Text(phone?.autoSeconds ?: "0")),
            SettingItem("phone.status", text("插件状态", "插件狀態"), detail = phone?.detail,
                state = if (phone?.status == "ok") "ok" else if (phone?.enabled == true) "warn" else "unknown"),
            SettingItem("phone.permissions", text("电话短信权限", "電話簡訊權限"),
                detail = text("在本机申请；系统限制短信和通话记录时可用 root 兜底。", "在本機申請；系統限制簡訊和通話記錄時可用 root 修復。"),
                actions = listOfNotNull(SettingAction("request-permissions", text("申请权限", "申請權限"), local = true),
                    SettingAction("grant-permissions", text("Root 授权", "Root 授權"), local = true)
                        .takeIf { checks.orEmpty().any { check -> check.id == "root" && check.ok } })),
        ), scope = SettingScope.Device, pluginId = "phone")
    }

    private fun device(node: NodeState) = SettingGroup("device", text("设备", "設備"), listOf(
        SettingItem(DEVICE_NAME, text("设备名称", "設備名稱"), control = SettingControl.Text(node.name.orEmpty())),
    ))

    private fun openSettings() = SettingAction(OPEN_SETTINGS, text("去设置", "去設置"), "plain", local = true)

    private fun checkState(ok: Boolean?) = when (ok) {
        true -> "ok"
        false -> "warn"
        null -> "unknown"
    }
}
