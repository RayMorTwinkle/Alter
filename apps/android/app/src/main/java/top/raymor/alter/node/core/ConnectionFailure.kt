package top.raymor.alter.node.core

import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

internal data class ConnectionFailure(
    val issue: ConnectionIssue,
    val reason: NodeMessage,
    val brain: BrainLink? = null,
    val noNetwork: Boolean = false,
) {
    val permanent: Boolean get() = issue == ConnectionIssue.PairingRejected || issue == ConnectionIssue.ProtocolMismatch
}

internal val deviceOfflineFailure = ConnectionFailure(
    ConnectionIssue.HubUnreachable, NodeMessage("这台设备没有联网", "這台設備沒有聯網"), noNetwork = true,
)

internal fun nodeFailure(
    code: Int?,
    error: Throwable,
    protocolBody: String? = null,
    established: Boolean = false,
    hasValidatedInternet: Boolean = true,
): ConnectionFailure {
    if (code == null && !hasValidatedInternet) return deviceOfflineFailure
    val detail = when {
        code != null -> "HTTP $code"
        error is UnknownHostException -> "DNS"
        error is SocketTimeoutException -> "TIMEOUT"
        error is ConnectException -> "CONNECT"
        error is NoRouteToHostException || error is SocketException -> "SOCKET"
        else -> error.javaClass.simpleName
    }
    return when {
        code == 401 || code == 403 -> ConnectionFailure(ConnectionIssue.PairingRejected,
            NodeMessage("服务器拒绝节点凭证（$detail）", "伺服器拒絕節點憑證（$detail）"))
        code == NodeProtocol.PROTOCOL_MISMATCH_STATUS -> ConnectionFailure(ConnectionIssue.ProtocolMismatch, NodeProtocol.protocolUpgrade(protocolBody))
        code == null && !established && (error is UnknownHostException || error is SocketTimeoutException || error is SocketException) ->
            ConnectionFailure(ConnectionIssue.HubUnreachable, NodeMessage("无法连接服务器（$detail）", "無法連接伺服器（$detail）"))
        else -> ConnectionFailure(ConnectionIssue.Other, NodeMessage("节点连接失败（$detail）", "節點連接失敗（$detail）"))
    }
}
