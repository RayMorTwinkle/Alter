package top.raymor.alter.node.phone

import top.raymor.alter.node.core.*

internal data class PhoneSettings(
    val recording: Boolean, val aiAnswer: Boolean, val greeting: String,
    val instructions: String, val autoSeconds: String,
)

internal fun SettingsText.phoneSettings(phone: PluginState?, checks: List<KeepAliveCheck>?, values: PhoneSettings): SettingGroup {
    return SettingGroup("plugin.phone", text("电话短信", "電話簡訊"), listOf(
        SettingItem("phone.enabled", text("启用插件", "啟用插件"), control = SettingControl.Toggle(phone?.enabled == true)),
        AudioAdapters.current.setting(this),
        SettingItem("phone.recording", text("通话录音与在线转写", "通話錄音與線上轉寫"),
            detail = text("须先启用插件并取得双方同意。手机暂存最多一天，上传后按 Brain 保留期保存，交在线服务转写、总结。关闭清空待传录音。",
                "須先啟用插件並取得雙方同意。手機暫存最多一天，上傳後按 Brain 保留期儲存，交線上服務轉寫、總結。關閉清空待傳錄音。"),
            control = SettingControl.Toggle(values.recording)),
        SettingItem("phone.aiAnswer", text("AI 代接", "AI 代接"),
            detail = text("须双方同意在线转写和合成。代接文字按 Brain 保留期保存。准备失败不接听，通话中断或闲置 75 秒会尝试播放道歉语后挂断。",
                "須雙方同意線上轉寫和合成。代接文字按 Brain 保留期儲存。準備失敗不接聽，通話中斷或閒置 75 秒會嘗試播放道歉語後掛斷。"),
            control = SettingControl.Toggle(values.aiAnswer)),
        SettingItem("phone.greeting", text("AI 身份声明后的开场白", "AI 身分聲明後的開場白"),
            control = SettingControl.Text(values.greeting)),
        SettingItem("phone.instructions", text("代接说明", "代接說明"),
            control = SettingControl.Text(values.instructions)),
        SettingItem("phone.autoSeconds", text("自动代接等待秒数（0 关闭，5–60）", "自動代接等待秒數（0 關閉，5–60）"),
            control = SettingControl.Text(values.autoSeconds)),
        SettingItem("phone.status", text("插件状态", "插件狀態"), detail = phone?.detail,
            state = if (phone?.status == "ok") "ok" else if (phone?.enabled == true) "warn" else "unknown"),
        SettingItem("phone.permissions", text("电话短信权限", "電話簡訊權限"),
            detail = text("在本机申请；系统限制短信和通话记录时可用 root 兜底。", "在本機申請；系統限制簡訊和通話記錄時可用 root 修復。"),
            actions = listOfNotNull(SettingAction("request-permissions", text("申请权限", "申請權限"), local = true),
                SettingAction("grant-permissions", text("Root 授权", "Root 授權"), local = true)
                    .takeIf { checks.orEmpty().any { check -> check.id == "root" && check.ok } })),
    ), scope = SettingScope.Device, pluginId = "phone")
}
