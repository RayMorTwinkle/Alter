package top.raymor.alter.node.core

import kotlinx.coroutines.CancellationException

internal data class SettingsApplyResult(val error: String? = null, val reconnect: Pairing? = null)

internal suspend fun applyNodeSetting(
    request: HubFrame.SettingsApply,
    settings: NodeSettings,
    text: SettingsText,
    setToggle: suspend (String, Boolean) -> Unit,
    rename: suspend (String) -> Pairing?,
    clearMirror: suspend () -> Unit,
    setText: suspend (String, String) -> Unit = { _, _ -> error("unknown setting") },
): SettingsApplyResult {
    val item = settings.item(request.item)
        ?: return SettingsApplyResult(text.text("找不到设置项", "找不到設置項"))
    val invalid = text.text("设置值或动作无效", "設置值或動作無效")
    return try {
        if (request.action != null) {
            if (request.value != null) return SettingsApplyResult(invalid)
            val action = item.actions.find { it.id == request.action } ?: return SettingsApplyResult(invalid)
            if (action.local) return SettingsApplyResult(text.text("请在这台设备的 Alter App 里操作", "請在這台設備的 Alter App 裡操作"))
            if (item.id != HIT_MIRROR || action.id != CLEAR) return SettingsApplyResult(invalid)
            clearMirror()
        } else when (item.control) {
            is SettingControl.Toggle -> setToggle(item.id, request.value as? Boolean ?: return SettingsApplyResult(invalid))
            is SettingControl.Text -> {
                val name = (request.value as? String)?.trim() ?: return SettingsApplyResult(invalid)
                if (item.id != DEVICE_NAME) {
                    setText(item.id, name)
                    return SettingsApplyResult()
                }
                if (name.isEmpty() || name.length > 128 || name.any { it < ' ' || it == '\u007f' }) {
                    return SettingsApplyResult(text.text("设备名称须为 1 至 128 个字符，且不能包含控制字符",
                        "設備名稱須為 1 至 128 個字元，且不能包含控制字元"))
                }
                return SettingsApplyResult(reconnect = rename(name))
            }
            null -> return SettingsApplyResult(invalid)
        }
        SettingsApplyResult()
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        SettingsApplyResult(text.text("无法保存或执行此设置，请重试", "無法儲存或執行此設置，請重試"))
    }
}
