package top.raymor.alter.node.hit

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import top.raymor.alter.node.core.json
import top.raymor.alter.node.core.string

/** One native recovery attempt per tool. Bridge IM_NOT_READY is a preflight rejection, so a read can be retried. */
internal class HitImRecovery(
    private val bridge: HistoryBridge,
    private val deadline: Long,
    private val now: () -> Long,
) {
    private var attempted = false
    private var account: String? = null
    var notice: String? = null
        private set

    suspend fun readyAccount(): String {
        val status = withTimeoutOrNull(minOf(5_000L, deadline - now() - 5_000L)) {
            bridge.call("status", json())
        } ?: throw HitFailure("IM_NOT_READY", "未能在工具时限内检查哈工大 IM 状态")
        if (!status.optBoolean("loggedIn")) throw HitFailure("NOT_LOGGED_IN", "哈工大 App 尚未登录")
        account = status.string("account")
        val ready = if (status.optBoolean("ready")) status else reconnect()
        return (ready.string("account") ?: throw HitFailure("IM_NOT_READY", "哈工大 IM 未返回有效账号")).also {
            account = it
        }
    }

    suspend fun <T> read(operation: suspend () -> T): T {
        try { return operation() }
        catch (error: HitFailure) {
            if (error.code != "IM_NOT_READY") throw error
        }
        reconnect()
        return try { operation() } catch (error: HitFailure) {
            if (error.code == "IM_NOT_READY") throw HitFailure("IM_NOT_READY", "IM 重连后再次离线，请重试工具")
            throw error
        }
    }

    private suspend fun reconnect(): JSONObject {
        if (attempted) throw HitFailure("IM_NOT_READY", "IM 已再次离线，本次工具已使用一次重连机会")
        attempted = true
        // Leave time for the recent-chat RPC (up to 27 seconds), then history/file work or a receipt.
        val wait = minOf(HitWire.IM_RECONNECT_MAX_MS, deadline - now() - 35_000L - BRIDGE_GRACE_MS)
        if (wait < 1_000L) throw HitFailure("IM_NOT_READY", "IM 重连失败：本次工具的剩余时间不足，请重试")
        notice = "哈工大 IM 重连未完成，等待已被本次工具时限中断。"
        val restored = try {
            withTimeoutOrNull(wait + BRIDGE_GRACE_MS) {
                bridge.call(HitWire.IM_RECONNECT, json("waitMs" to wait))
            } ?: throw HitFailure("IM_NOT_READY", "IM 重连失败：后台桥接未在等待时限内返回")
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            notice = null
            throw e
        }
        val restoredAccount = restored.string("account")
        if (!restored.optBoolean("ready") || !restored.optBoolean("loggedIn") || restoredAccount == null) {
            notice = null
            throw HitFailure("IM_NOT_READY", "IM 重连失败：哈工大 IM 尚未就绪")
        }
        if (account != null && restoredAccount != account) {
            notice = null
            throw HitFailure("IM_ACCOUNT_CHANGED", "重连期间哈工大账号已切换，请重新调用工具")
        }
        notice = if (restored.optBoolean("reconnected")) "哈工大 IM 已触发重连并恢复。" else "哈工大 IM 在发起重连前已恢复。"
        return restored
    }

    private companion object {
        const val BRIDGE_GRACE_MS = 2_000L
    }
}
