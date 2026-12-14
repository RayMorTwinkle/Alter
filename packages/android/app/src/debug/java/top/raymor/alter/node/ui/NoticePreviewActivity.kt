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
        val action = NoticeAction(JSONObject("""{"id":"end","type":"invoke","label":"挂断","style":"danger",
            "invoke":{"nodeId":"demo","pluginId":"demo","tool":"end"}}"""))
        setContent {
            var muted by remember { mutableStateOf(false) }
            CompositionLocalProvider(LocalConfiguration provides config, LocalDensity provides Density(density)) {
                AlterTheme {
                    NoticeScreen("测试来电", "通话中", listOf(action), true, muted, false,
                        { finish() }, { muted = !muted }, { finish() })
                }
            }
        }
    }
}
