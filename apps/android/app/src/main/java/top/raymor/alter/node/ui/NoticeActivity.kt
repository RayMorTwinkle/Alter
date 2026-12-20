package top.raymor.alter.node.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.*
import top.raymor.alter.node.core.*
import top.raymor.alter.node.rtc.StreamClient

class NoticeActivity : ComponentActivity() {
    private lateinit var noticeId: String
    private lateinit var pairing: Pairing
    private var pending: String? = null
    private var session: StreamClient? = null
    private var status by mutableStateOf("")
    private var busy by mutableStateOf(false)
    private var joining by mutableStateOf(false)
    private var connected by mutableStateOf(false)
    private var ended by mutableStateOf(false)
    private var muted by mutableStateOf(false)
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val action = pending
        pending = null
        if (granted && action != null) select(action) else status = "需要麦克风权限才能加入"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        val ids = intent.data?.pathSegments.orEmpty()
        noticeId = ids.firstOrNull() ?: return finish()
        val notice = NativeNotices.lookup(noticeId) ?: return finish()
        pairing = NodeStorage(applicationContext).pairing() ?: return finish()
        val actions = notice.actions()
        setContent {
            AlterTheme {
                NoticeScreen(notice.getString("title"), status.ifEmpty { notice.optString("body") },
                    if (ended) emptyList() else if (joining) actions.filter { !it.stream && it.style == "danger" } else actions,
                    connected, muted, busy, { select(it.id) }, {
                        muted = !muted
                        session?.mute(muted)
                    }, { finish() })
            }
        }
        // Never replay an irreversible action on recreation.
        if (savedInstanceState == null) ids.getOrNull(1)?.let(::select)
    }

    private fun select(id: String) {
        if (busy || ended) return
        val action = NativeNotices.lookup(noticeId)?.actions()?.find { it.id == id }
            ?: retained?.find { it.id == id }
        if (action == null || !action.enabled || NodeStorage(applicationContext).pairing()?.token != pairing.token) {
            status = "动作已失效"
            return
        }
        if (!action.stream) {
            busy = true
            lifecycleScope.launch {
                try {
                    action.invoke(pairing)
                    if (!action.keepOpen) finish() else status = "操作已提交"
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { status = "操作未确认，请检查设备状态" }
                finally { busy = false }
            }
            return
        }
        if (joining) return
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pending = id
            permission.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        retained = NativeNotices.lookup(noticeId)?.actions()?.filter { it.style == "danger" && !it.stream }
        joining = true
        status = "正在连接…"
        val client = StreamClient(applicationContext)
        session = client
        lifecycleScope.launch {
            try {
                client.join(pairing, action) {
                    launch(Dispatchers.Main) { connected = true; status = "通话中" }
                }
                status = "通话已结束"
            } catch (_: TimeoutCancellationException) { status = "连接超时，请检查设备状态" }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { status = "连接中断，请检查设备状态" }
            finally { connected = false; ended = true; session = null; retained = null }
        }
    }

    private var retained: List<NoticeAction>? = null
}

@Composable
internal fun NoticeScreen(title: String, status: String, actions: List<NoticeAction>, connected: Boolean,
                          muted: Boolean, busy: Boolean, select: (NoticeAction) -> Unit,
                          mute: () -> Unit, leave: () -> Unit) {
    val t = LocalTokens.current
    // Same layout as the web card: declared primary/danger actions share the main row, the rest are text links.
    val (main, more) = actions.partition { it.style == "primary" || it.style == "danger" }
    fun kind(action: NoticeAction) = when (action.style) {
        "danger" -> BtnKind.Danger
        "primary" -> BtnKind.Primary
        else -> BtnKind.Text
    }
    Column(Modifier.fillMaxSize().background(t.paper).safeDrawingPadding().padding(Dims.gutter)) {
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
            horizontalAlignment = Alignment.CenterHorizontally) {
            Text(title, style = Type.title, color = t.ink, textAlign = TextAlign.Center)
            if (status.isNotEmpty()) Text(status, style = Type.body, textAlign = TextAlign.Center,
                color = if (connected) t.ok else t.muted)
        }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (connected) Btn(if (muted) "取消静音" else "麦克风静音", modifier = Modifier.fillMaxWidth(), onClick = mute)
            if (main.isNotEmpty()) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (action in main) Btn(action.label, kind(action), action.enabled && !busy, Modifier.weight(1f)) { select(action) }
            }
            if (more.isNotEmpty()) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                for (action in more) Btn(action.label, BtnKind.Text, action.enabled && !busy) { select(action) }
            }
            Btn(if (connected) "离开" else "关闭", BtnKind.Text, modifier = Modifier.fillMaxWidth(), onClick = leave)
        }
    }
}
