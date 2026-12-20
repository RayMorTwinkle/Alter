package top.raymor.alter.node.ui

import top.raymor.alter.node.core.isSimplifiedChinese
import top.raymor.alter.node.core.BrainLink
import top.raymor.alter.node.core.Connection
import top.raymor.alter.node.core.ConnectionIssue
import top.raymor.alter.node.core.NodeState
import java.text.DateFormat
import java.util.Date
import java.util.Locale

data class ConnectionCopy(val title: String, val lead: String)

/** All UI text. hant first, hans second; change both together (docs/DESIGN.md). */
class Strings(
    val appName: String,
    val pairTitle: String,
    val pairLead: String,
    val server: String,
    val code: String,
    val codeHint: String,
    val deviceName: String,
    val pair: String,
    val pairing: String,
    val online: String,
    val connecting: String,
    val offline: String,
    val node: String,
    val back: String,
    val connection: String,
    val onlineRatio: (Int) -> String,
    val noOutages: String,
    val outage: (String, String) -> String,
    val ongoing: String,
    val cancel: String,
    val unpair: String,
    val unpairConfirm: String,
    val hitName: String,
    val needsAttention: (String) -> String,
    val hubUnreachable: ConnectionCopy,
    val noNetwork: ConnectionCopy,
    val brainOffline: String,
    val brainLead: (BrainLink?) -> String,
    val pairingRejected: ConnectionCopy,
    val protocolMismatch: ConnectionCopy,
    val connectionFailed: ConnectionCopy,
    val loadFailed: ConnectionCopy,
    val brainLastSeen: (String) -> String,
    val retry: String,
    val repair: String,
)

private val Hant = Strings(
    appName = "Alter",
    pairTitle = "連接你的 Alter",
    pairLead = "在網頁的「節點」頁添加節點，把配對碼填在下面；配對後這台設備會成為一個節點，常駐後台。",
    server = "服務器地址",
    code = "配對碼",
    codeHint = "ABCD-EFGH",
    deviceName = "設備名稱",
    pair = "配對",
    pairing = "正在配對…",
    online = "在線",
    connecting = "連接中",
    offline = "離線",
    node = "節點",
    back = "返回",
    connection = "連接",
    onlineRatio = { "近 24 小時在線 $it%" },
    noOutages = "近 24 小時沒有斷線",
    outage = { from, dur -> "$from 斷線 $dur" },
    ongoing = "至今",
    cancel = "取消",
    unpair = "斷開配對",
    unpairConfirm = "斷開後這台設備不再是節點，需要重新配對。",
    hitName = "哈工大",
    needsAttention = { "$it 需要處理" },
    hubUnreachable = ConnectionCopy("無法連接 Hub", "檢查這台設備的網路和 Hub 地址，再試一次。"),
    noNetwork = ConnectionCopy("這台設備沒有聯網", "連上 Wi-Fi 或熱點後會自動重連。"),
    brainOffline = "Brain 離線",
    brainLead = { brain -> brainLead(brain, false) },
    pairingRejected = ConnectionCopy("配對已失效", "Hub 或 Brain 已拒絕這台設備的憑證，請重新配對。"),
    protocolMismatch = ConnectionCopy("Alter 協議版本不兼容", "按提示升級節點或伺服器，然後重試。"),
    connectionFailed = ConnectionCopy("節點連接失敗", "查看下方的錯誤資訊，然後重試。"),
    loadFailed = ConnectionCopy("網頁打不開", "查看下方的網頁錯誤，然後重試。"),
    brainLastSeen = { "最後在線 $it" },
    retry = "重試",
    repair = "重新配對",
)

private val Hans = Strings(
    appName = "Alter",
    pairTitle = "连接你的 Alter",
    pairLead = "在网页的「节点」页添加节点，把配对码填在下面；配对后这台设备会成为一个节点，常驻后台。",
    server = "服务器地址",
    code = "配对码",
    codeHint = "ABCD-EFGH",
    deviceName = "设备名称",
    pair = "配对",
    pairing = "正在配对…",
    online = "在线",
    connecting = "连接中",
    offline = "离线",
    node = "节点",
    back = "返回",
    connection = "连接",
    onlineRatio = { "近 24 小时在线 $it%" },
    noOutages = "近 24 小时没有断线",
    outage = { from, dur -> "$from 断线 $dur" },
    ongoing = "至今",
    cancel = "取消",
    unpair = "断开配对",
    unpairConfirm = "断开后这台设备不再是节点，需要重新配对。",
    hitName = "哈工大",
    needsAttention = { "$it 需要处理" },
    hubUnreachable = ConnectionCopy("无法连接 Hub", "检查这台设备的网络和 Hub 地址，再试一次。"),
    noNetwork = ConnectionCopy("这台设备没有联网", "连上 Wi-Fi 或热点后会自动重连。"),
    brainOffline = "Brain 离线",
    brainLead = { brain -> brainLead(brain, true) },
    pairingRejected = ConnectionCopy("配对已失效", "Hub 或 Brain 已拒绝这台设备的凭证，请重新配对。"),
    protocolMismatch = ConnectionCopy("Alter 协议版本不兼容", "按提示升级节点或服务器，然后重试。"),
    connectionFailed = ConnectionCopy("节点连接失败", "查看下方的错误信息，然后重试。"),
    loadFailed = ConnectionCopy("网页打不开", "查看下方的网页错误，然后重试。"),
    brainLastSeen = { "最后在线 $it" },
    retry = "重试",
    repair = "重新配对",
)

fun strings(locale: Locale = Locale.getDefault(), preference: String? = null): Strings =
    if (isSimplifiedChinese(preference, locale)) Hans else Hant

fun Strings.connectionLabel(connection: Connection, issue: ConnectionIssue?) = when (issue) {
    ConnectionIssue.BrainOffline -> brainOffline
    ConnectionIssue.PairingRejected -> pairingRejected.title
    ConnectionIssue.ProtocolMismatch -> protocolMismatch.title
    ConnectionIssue.HubUnreachable, ConnectionIssue.Other -> offline
    null -> when (connection) { Connection.Online -> online; Connection.Connecting -> connecting; Connection.Offline -> offline }
}

fun Strings.connectionCopy(state: NodeState, loadError: String?) = when (state.connectionIssue) {
    ConnectionIssue.HubUnreachable -> if (state.noNetwork) noNetwork else hubUnreachable
    ConnectionIssue.BrainOffline -> ConnectionCopy(brainOffline, brainLead(state.brain))
    ConnectionIssue.PairingRejected -> pairingRejected
    ConnectionIssue.ProtocolMismatch -> protocolMismatch
    ConnectionIssue.Other -> connectionFailed
    null -> if (loadError != null) loadFailed else if (state.connection == Connection.Connecting) {
        ConnectionCopy(connecting, hubUnreachable.lead)
    } else connectionFailed
}

fun Strings.lastSeen(at: Long, locale: Locale): String = brainLastSeen(DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT, locale).format(Date(at)))

private fun brainLead(brain: BrainLink?, hans: Boolean): String {
    val reachable = "Hub " + if (hans) "已连通。" else "已連通。"
    if (brain?.location == "none") return reachable + if (hans) "请先为此账号设置 Brain。" else "請先為此帳號設置 Brain。"
    if (brain?.location == "cloud") return reachable + if (hans) "云端 Brain 暂时不可用，请稍后重试。" else "雲端 Brain 暫時不可用，請稍後重試。"
    val platform = when (brain?.platform) { "darwin" -> "Mac"; "win32" -> "Windows"; "linux" -> "Linux"; else -> null }
    val target = when {
        brain?.name != null -> "「${brain.name}」" + (platform?.let { "（$it）" } ?: "")
        platform != null -> platform
        brain?.location == "local" -> if (hans) "运行 Brain 的电脑" else "執行 Brain 的電腦"
        else -> return reachable + if (hans) "请检查此账号的 Brain 是否正在运行。" else "請檢查此帳號的 Brain 是否正在執行。"
    }
    return reachable + if (hans) "请打开${target}上的 Alter。" else "請開啟${target}上的 Alter。"
}
