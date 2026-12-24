package top.raymor.alter.node.ui

import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import org.json.JSONObject
import top.raymor.alter.node.core.NoticeAction

// A local layout check that does not change device settings or invoke any tool.
class NoticePreviewActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val config = Configuration(resources.configuration)
        val night = if (intent.getBooleanExtra("dark", false)) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
        config.uiMode = (config.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or night
        val density = resources.displayMetrics.widthPixels / intent.getIntExtra("width", 390).coerceIn(320, 720).toFloat()
        fun invoke(id: String, label: String, style: String = "") = NoticeAction(JSONObject(
            """{"id":"$id","type":"invoke","label":"$label","style":"$style","invoke":{"nodeId":"demo","pluginId":"demo","tool":"$id"}}"""))
        val ringing = intent.getBooleanExtra("ringing", false)
        val actions = if (!ringing) listOf(invoke("end", "挂断", "danger")) else listOf(
            NoticeAction(JSONObject("""{"id":"answer","type":"stream","label":"接听","style":"primary",
                "stream":{"nodeId":"demo","pluginId":"demo","streamId":"audio"}}""")),
            invoke("end", "挂断", "danger"), invoke("speaker", "手机免提接听"), invoke("silence", "静音"))
        setContent {
            var muted by remember { mutableStateOf(false) }
            CompositionLocalProvider(LocalConfiguration provides config, LocalDensity provides Density(density)) {
                AlterTheme {
                    NoticeScreen("来电 138****0000", if (ringing) "T508N" else "通话中", actions, !ringing, muted, false,
                        { finish() }, { muted = !muted }, { finish() })
                }
            }
        }
    }
}
