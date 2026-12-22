package top.raymor.alter.node.phone

import org.json.JSONObject
import top.raymor.alter.node.core.json

// A repeated broadcast may add the caller number but must not restart the timer.
internal class AnswerRings(private var attempted: String?) {
    private var scheduled: String? = null

    fun schedule(ref: String): Boolean {
        if (scheduled == ref || attempted == ref) return false
        scheduled = ref
        return true
    }

    fun attempt(ref: String) { attempted = ref }
}

/** Main dispatcher owns the call. Recheck ownership after each suspension before acting. */
internal class AnswerState(val id: String) {
    enum class Action { PICK_UP, APOLOGIZE, HANG_UP, STOP }
    private enum class Phase { PREPARING, PICKING_UP, LIVE, APOLOGY, STOPPED }
    private var phase = Phase.PREPARING
    private var reason = "cancelled"
    private var error: AnswerFailure? = null
    private var apology = "skipped"
    private var hangup = "not-needed"
    var accepted = false
        private set

    fun prepared(sameRing: Boolean): Action {
        if (phase != Phase.PREPARING || !sameRing) return stop()
        phase = Phase.PICKING_UP
        return Action.PICK_UP
    }

    fun offHook() {
        if (phase != Phase.PICKING_UP) return
        phase = Phase.LIVE
        accepted = true
        reason = "ended"
    }

    fun fail(fault: AnswerFailure, sameCall: Boolean): Action {
        if (phase == Phase.STOPPED) return Action.STOP
        error = fault
        if (phase != Phase.LIVE || !sameCall) return stop()
        phase = Phase.APOLOGY
        reason = if (fault.code == "timeout" && fault.stage == "playback") "idle" else "failed"
        return Action.APOLOGIZE
    }

    fun playbackDone(played: Boolean, sameCall: Boolean): Action {
        if (phase != Phase.APOLOGY) return Action.STOP
        apology = if (played) "played" else "failed"
        stop()
        return if (sameCall) Action.HANG_UP else Action.STOP
    }

    fun hungUp(success: Boolean) { hangup = if (success) "completed" else "failed" }

    fun stop(takeover: Boolean = false): Action {
        if (takeover && accepted && phase != Phase.STOPPED) reason = "takeover"
        phase = Phase.STOPPED
        return Action.STOP
    }

    fun finish() = json("op" to "finish", "id" to id, "reason" to reason, "failure" to error?.json(),
        "deviceOutcome" to json("apology" to apology, "hangup" to hangup))
}

/** Preferences hold only idempotent control messages. Keys are scoped to a pairing hash. */
internal class AnswerReceipts(private val pending: () -> Map<String, String>,
                              private val save: (String, String?) -> Unit) {
    fun remember(owner: String, body: JSONObject) {
        val op = body.getString("op")
        require(op == "finish" || op == "link")
        save("$owner:$op:${body.getString("id")}", body.toString())
    }

    suspend fun drain(owner: String, send: suspend (JSONObject) -> Unit) {
        for ((key, value) in pending()) {
            if (!key.startsWith("$owner:")) continue
            try {
                send(JSONObject(value))
            } catch (e: AnswerFailure) {
                // Deleted/expired record or malformed receipt. A transient outage keeps the receipt.
                if (e.status !in listOf(400, 404, 409, 410, 413)) return
            } catch (_: java.io.IOException) { return }
            save(key, null)
        }
    }
}
