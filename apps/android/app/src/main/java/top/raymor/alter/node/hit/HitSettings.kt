package top.raymor.alter.node.hit

import top.raymor.alter.node.core.*

internal const val HIT_ENABLED = "hit.enabled"
internal const val HIT_MIRROR = "hit.mirror"
internal const val CLEAR = "clear"

internal fun SettingsText.hitSettings(hit: PluginState?, stats: MirrorStats?): SettingGroup {
    val (status, state) = when (hit?.status) {
        "ok" -> "正常" to "ok"
        "error" -> text("出错", "出錯") to "error"
        "needs_setup" -> text("需要设置", "需要設置") to "warn"
        "off" -> text("已关闭", "已關閉") to "unknown"
        else -> text("等待状态", "等待狀態") to "unknown"
    }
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
