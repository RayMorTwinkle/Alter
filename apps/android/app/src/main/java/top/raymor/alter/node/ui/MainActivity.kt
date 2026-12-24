package top.raymor.alter.node.ui

import android.Manifest
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import top.raymor.alter.node.core.NativeNotices
import top.raymor.alter.node.core.Node

class MainActivity : ComponentActivity() {
    override fun onResume() { super.onResume(); NativeNotices.foreground(true); Node.permissionsChanged(this) }
    override fun onPause() { NativeNotices.foreground(false); super.onPause() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= 33) registerForActivityResult(ActivityResultContracts.RequestPermission()) {}.launch(Manifest.permission.POST_NOTIFICATIONS)
        val node = Node.controller(this)
        // Debug builds accept prefilled pairing fields for device tests (adb input mangles text through the IME).
        val prefill = if (top.raymor.alter.node.BuildConfig.DEBUG) intent.getStringExtra("server") to intent.getStringExtra("code") else null to null
        setContent {
            AlterTheme {
                val state by node.state.collectAsState()
                val s = strings(preference = state.locale)
                if (state.paired) HomeScreen(node, s) else PairScreen(node, s, prefill)
            }
        }
    }
}
