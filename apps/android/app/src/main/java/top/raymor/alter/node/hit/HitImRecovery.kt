package top.raymor.alter.node.hit

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import top.raymor.alter.node.core.json
import top.raymor.alter.node.core.string

/** One native recovery attempt per tool. Bridge IM_NOT_READY is a preflight rejection, so a read can be retried. */
internal class HitImRecovery(
    private val bridge: HistoryBridge,
    private val deadline: Long,
    private val readiness: HitImReadiness,
) {
    private var attempted = false
    private var account: String? = null
    var notice: String? = null
        private set

    suspend fun readyAccount(): String {
        val ready = readiness.await(bridge, deadline)
        account = ready.account
        notice = ready.notice
        attempted = notice != null
        return ready.account
    }

    suspend fun <T> read(operation: suspend () -> T): T {
        try { return operation() }
        catch (error: HitFailure) {
            if (error.code != "IM_NOT_READY") throw error
        }
        if (attempted) throw HitFailure("IM_NOT_READY", "IM 已再次离线，本次工具已使用一次重连机会")
        attempted = true
        notice = readiness.await(bridge, deadline, reconnect = true, expectedAccount = account).notice
        return try { operation() } catch (error: HitFailure) {
            if (error.code == "IM_NOT_READY") throw HitFailure("IM_NOT_READY", "IM 重连后再次离线，请重试工具")
            throw error
        }
    }
}

internal class HitImReadiness(
    private val now: () -> Long,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
) {
    data class Ready(val account: String, val notice: String? = null)
    private data class Failed(val account: String?, val at: Long, val message: String)

    private val lock = Mutex()
    @Volatile private var inFlight: Deferred<Result<Ready>>? = null
    // 只有当前的 Deferred 会读写失败记录。
    private var lastFailure: Failed? = null

    val isChecking: Boolean get() = inFlight?.isCompleted == false

    fun close() = scope.cancel()

    suspend fun await(
        bridge: HistoryBridge, deadline: Long, reconnect: Boolean = false, expectedAccount: String? = null,
    ): Ready {
        val budget = deadline - now() - 5_000L
        if (budget <= 0L) throw tooLittleTime()
        val ready = try {
            withTimeoutOrNull(budget) {
                val pending = lock.withLock {
                    inFlight?.takeUnless { it.isCompleted } ?: scope.async {
                        try {
                            val ready = if (reconnect) restore(bridge, deadline, expectedAccount) else prepare(bridge, deadline)
                            Result.success(ready)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            Result.failure(e)
                        }
                    }.also { inFlight = it }
                }
                pending.await().getOrThrow()
            } ?: throw HitFailure("IM_NOT_READY", "IM 重连失败：工具等待时限已到，请重试")
        } catch (_: CancellationException) {
            currentCoroutineContext().ensureActive()
            throw HitFailure("BRIDGE_LOST", "哈工大 App 的桥接已断开")
        }
        if (expectedAccount != null && expectedAccount != ready.account) throw accountChanged()
        return ready
    }

    private suspend fun prepare(bridge: HistoryBridge, deadline: Long): Ready {
        // 状态查询与重连一起共享，避免第二次查询排在桥接的重连任务后面。
        val status = withTimeoutOrNull(minOf(5_000L, deadline - now() - 5_000L)) {
            bridge.call("status", json())
        } ?: throw HitFailure("IM_NOT_READY", "未能在工具时限内检查哈工大 IM 状态")
        if (!status.optBoolean("loggedIn")) {
            lastFailure = null
            throw HitFailure("NOT_LOGGED_IN", "哈工大 App 尚未登录")
        }
        val account = status.string("account") ?: throw HitFailure("IM_NOT_READY", "IM 未返回有效账号")
        if (!status.optBoolean("ready")) return restore(bridge, deadline, account)
        lastFailure = null
        return Ready(account)
    }

    private suspend fun restore(bridge: HistoryBridge, deadline: Long, account: String?): Ready {
        lastFailure?.takeIf { it.account == account }?.let {
            val elapsed = now() - it.at
            if (elapsed < FAILURE_COOLDOWN_MS) {
                val age = if (elapsed < 1_000L) "不到 1 秒" else "${elapsed / 1_000L} 秒"
                throw HitFailure("IM_NOT_READY", "${it.message}（上次重连于 ${age}前失败）")
            }
        }
        // Leave time for the recent-chat RPC (up to 27 seconds), then history/file work or a receipt.
        val wait = minOf(HitWire.IM_RECONNECT_MAX_MS, deadline - now() - 35_000L - BRIDGE_GRACE_MS)
        if (wait < 1_000L) throw tooLittleTime()
        try {
            val restored = withTimeoutOrNull(wait + BRIDGE_GRACE_MS) {
                bridge.call(HitWire.IM_RECONNECT, json("waitMs" to wait))
            } ?: throw HitFailure("IM_NOT_READY", "IM 重连失败：后台桥接未在等待时限内返回")
            val restoredAccount = restored.string("account")
            if (!restored.optBoolean("ready") || !restored.optBoolean("loggedIn") || restoredAccount == null) {
                throw HitFailure("IM_NOT_READY", "IM 重连失败：哈工大 IM 尚未就绪")
            }
            if (account != null && account != restoredAccount) throw accountChanged()
            lastFailure = null
            val notice = if (restored.optBoolean("reconnected")) "哈工大 IM 已触发重连并恢复。" else "哈工大 IM 在发起重连前已恢复。"
            return Ready(restoredAccount, notice)
        } catch (e: HitFailure) {
            if (e.code == "IM_NOT_READY") lastFailure = Failed(account, now(), e.message)
            throw e
        }
    }

    private fun tooLittleTime() = HitFailure("IM_NOT_READY", "IM 重连失败：本次工具的剩余时间不足，请重试")
    private fun accountChanged() = HitFailure("IM_ACCOUNT_CHANGED", "重连期间哈工大账号已切换，请重新调用工具")

    private companion object {
        const val BRIDGE_GRACE_MS = 2_000L
        const val FAILURE_COOLDOWN_MS = 30_000L
    }
}
