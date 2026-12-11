package top.raymor.alter.node.hit

import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject
import top.raymor.alter.node.bridge.IHitBridge
import top.raymor.alter.node.bridge.INodeHost
import top.raymor.alter.node.core.json
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.coroutines.resumeWithException

internal data class HitLink(
    val bridge: IHitBridge? = null,
    val version: String? = null,
    val kind: String? = null,
    val detail: String? = null,
    val readiness: HitImReadiness? = null,
)

internal object HitConnection {
    private val lock = Any()
    private val mutable = kotlinx.coroutines.flow.MutableStateFlow(HitLink())
    val state: kotlinx.coroutines.flow.StateFlow<HitLink> = mutable
    private var death: IBinder.DeathRecipient? = null

    fun register(bridge: IHitBridge, version: String) = synchronized(lock) {
        clear()
        val binding = bridge.asBinder()
        val recipient = IBinder.DeathRecipient { synchronized(lock) { if (mutable.value.bridge?.asBinder() == binding) clear() } }
        binding.linkToDeath(recipient, 0)
        death = recipient
        mutable.value = HitLink(bridge, version, "starting", readiness = HitImReadiness(SystemClock::elapsedRealtime))
    }

    fun event(kind: String, detail: String?) = synchronized(lock) {
        val state = mutable.value
        if (state.bridge == null || (state.kind == "hook_error" && kind != "hook_error")) return
        mutable.value = state.copy(kind = kind, detail = detail)
    }

    fun clear() = synchronized(lock) {
        death?.let { recipient -> runCatching { mutable.value.bridge?.asBinder()?.unlinkToDeath(recipient, 0) } }
        death = null
        mutable.value.readiness?.close()
        mutable.value = HitLink()
    }
}

class HitBridgeService : Service() {
    private fun fromHit() = runCatching {
        Binder.getCallingUid() == packageManager.getPackageUid(HitWire.HIT, 0)
    }.getOrDefault(false)

    override fun onBind(intent: Intent): IBinder? {
        if (intent.action != HitWire.ACTION) return null
        // ActivityThread dispatches onBind outside the client's Binder transaction.
        // Also verify every actual transaction so the framework can safely cache this Binder.
        if (Binder.getCallingUid() != Process.myUid() && !fromHit()) return null
        return host
    }

    private val host = object : INodeHost.Stub() {
        override fun onTransact(code: Int, data: android.os.Parcel, reply: android.os.Parcel?, flags: Int): Boolean {
            if (code in IBinder.FIRST_CALL_TRANSACTION..IBinder.LAST_CALL_TRANSACTION && !fromHit()) {
                throw SecurityException("HIT UID required")
            }
            return super.onTransact(code, data, reply, flags)
        }

        override fun register(bridge: IHitBridge?, appVersion: String?) {
            if (!fromHit()) throw SecurityException("HIT UID required")
            if (bridge == null) return
            HitConnection.register(bridge, appVersion?.take(48) ?: "unknown")
        }

        override fun event(kind: String?, json: String?) {
            if (!fromHit()) throw SecurityException("HIT UID required")
            if (kind !in setOf("hook_error", "im_ready", "im_not_ready", "not_logged_in")) return
            val detail = if (kind == "hook_error") runCatching {
                JSONObject(json.orEmpty()).getString("detail").take(350)
            }.getOrNull() else null
            HitConnection.event(requireNotNull(kind), detail)
        }
    }

    override fun onDestroy() {
        HitConnection.clear()
        super.onDestroy()
    }
}

internal class HitFailure(val code: String, override val message: String) : Exception(message)

internal class BinderHit(private val bridge: IHitBridge, private val deadline: Long, private val readiness: HitImReadiness) : HistoryBridge {
    private val im = HitImRecovery(HistoryBridge(::rawCall), deadline, readiness)
    val isCheckingReadiness get() = readiness.isChecking
    val recoveryNotice get() = im.notice

    suspend fun readyAccount(): String = im.readyAccount()

    suspend fun rawCall(method: String, args: JSONObject): JSONObject =
        request { id -> bridge.call(method, JSONObject(args.toString()).put("_request", id).toString()) }

    override suspend fun call(method: String, args: JSONObject): JSONObject = im.read { rawCall(method, args) }

    suspend fun download(ref: String, target: java.io.File, transferDeadline: Long = deadline): JSONObject = im.read {
        request { id ->
            android.os.ParcelFileDescriptor.open(target, android.os.ParcelFileDescriptor.MODE_WRITE_ONLY or
                android.os.ParcelFileDescriptor.MODE_TRUNCATE).use { sink ->
                bridge.download(json("ref" to ref, "_request" to id, "deadlineMs" to transferDeadline).toString(), sink)
            }
        }
    }

    private suspend fun request(action: (String) -> String): JSONObject = suspendCancellableCoroutine { continuation ->
        val id = UUID.randomUUID().toString()
        continuation.invokeOnCancellation {
            cancels.execute { runCatching { bridge.call("cancel", json("_request" to id).toString()) } }
        }
        calls.execute {
            if (!continuation.isActive) return@execute
            val response = try {
                JSONObject(action(id))
            } catch (_: android.os.TransactionTooLargeException) {
                continuation.resumeWithException(HitFailure("PAGE_TOO_LARGE", "哈工大 App 返回的数据超过桥接上限"))
                return@execute
            } catch (_: SecurityException) {
                continuation.resumeWithException(HitFailure("FORBIDDEN", "哈工大桥接拒绝了本次操作"))
                return@execute
            } catch (_: Exception) {
                continuation.resumeWithException(HitFailure("BRIDGE_LOST", "哈工大桥接已断开"))
                return@execute
            }
            if (response.optBoolean("ok")) continuation.resumeWith(Result.success(response))
            else continuation.resumeWithException(HitFailure(response.optString("code", "HIT_FAILURE"),
                response.optString("message", "哈工大桥接未能完成本次操作")))
        }
    }

    companion object {
        private val calls = Executors.newFixedThreadPool(2) { Thread(it, "Alter-node-HIT") }
        private val cancels = Executors.newSingleThreadExecutor { Thread(it, "Alter-node-HIT-cancel") }
    }
}
