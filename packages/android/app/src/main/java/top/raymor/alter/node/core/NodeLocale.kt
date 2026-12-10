package top.raymor.alter.node.core

import java.util.Locale

internal fun isSimplifiedChinese(preference: String?, systemLocale: Locale): Boolean = when (preference) {
    "hans" -> true
    "hant" -> false
    else -> systemLocale.language == "zh" && when (systemLocale.script) {
        "Hans" -> true
        "Hant" -> false
        else -> systemLocale.country in setOf("", "CN", "SG")
    }
}

internal data class NodeMessage(val hans: String, val hant: String) {
    fun render(text: SettingsText): String = text.text(hans, hant)
}

internal class NodeLocalePreference(private val read: () -> String?, private val write: (String) -> Unit) {
    val tag: String? get() = read()

    fun update(tag: String, refresh: (String) -> Unit, reportSettings: () -> Unit) {
        if ((tag != "hans" && tag != "hant") || tag == this.tag) return
        write(tag)
        refresh(tag)
        reportSettings()
    }
}
