package top.raymor.alter.node.hit

import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject
import top.raymor.alter.node.core.json
import top.raymor.alter.node.core.objects
import top.raymor.alter.node.core.string
import java.security.MessageDigest
import java.time.Instant

internal const val HIT_SOURCE_ID = "hit-messages"
internal const val HIT_SOURCE_LOG = "AlterHitSource"

internal fun hitHash(value: String): String = MessageDigest.getInstance("SHA-256")
    .digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

internal data class HitRecent(val chat: Chat, val time: Long, val key: Long, val unread: Int)

internal data class HitSourceCursor(
    val time: Long, val key: Long = 0, val unread: Int = 0, val head: String? = null,
    val pendingHead: String? = null, val pendingAnchor: String? = null,
    val targetTime: Long? = null, val targetKey: Long? = null, val targetUnread: Int? = null,
    val pendingTime: Long? = null, val pendingLow: Long? = null,
) {
    fun changed(recent: HitRecent) = pendingAnchor != null || recent.time > time ||
        (recent.time == time && recent.key > 0 && recent.key != key) || recent.unread > unread

    fun observe(recent: HitRecent) = copy(time = maxOf(time, recent.time), key = recent.key, unread = recent.unread,
        pendingHead = null, pendingAnchor = null, targetTime = null, targetKey = null, targetUnread = null,
        pendingTime = null, pendingLow = null)

    fun next(page: HistoryPage, recent: HitRecent): Pair<HitSourceCursor, List<HitMessage>> {
        val boundary = head?.toLongOrNull()
        val rows = page.messages.filter { row ->
            val id = row.id.toLong()
            (pendingLow == null || id < pendingLow) && (if (boundary != null) id > boundary else row.time > time)
        }.distinctBy { it.id }.sortedBy { it.id.toLong() }
        val nextHead = pendingHead ?: page.newest
        val latestTime = maxOf(pendingTime ?: 0L, page.messages.maxOfOrNull { it.time } ?: 0L)
        val done = page.empty || if (boundary != null) page.next.toLong() <= boundary
            else page.messages.any { it.time <= time }
        val observed = targetTime?.let { HitRecent(recent.chat, it, requireNotNull(targetKey), requireNotNull(targetUnread)) }
            ?: recent
        val progress = nextHead != null && (boundary == null || nextHead.toLong() > boundary)
        val caughtUp = latestTime >= observed.time &&
            (latestTime > time || (progress && (boundary != null || observed.time < time)))
        val next = when {
            !done -> copy(pendingHead = nextHead, pendingAnchor = page.next,
                targetTime = observed.time, targetKey = observed.key, targetUnread = observed.unread, pendingTime = latestTime,
                pendingLow = listOfNotNull(pendingLow, rows.firstOrNull()?.id?.toLongOrNull()).minOrNull())
            caughtUp -> observe(observed).copy(head = if (progress) nextHead else head)
            // Keep polling the same local change when roaming still trails it.
            else -> copy(head = if (progress && (boundary != null || latestTime > time)) nextHead else head,
                pendingHead = null, pendingAnchor = null, targetTime = null, targetKey = null, targetUnread = null,
                pendingTime = null, pendingLow = null)
        }
        return next to rows
    }
}

internal data class HitSourceEvent(val at: Long, val item: JSONObject)
internal data class HitSourceScope(val pairing: String, val generation: Long)

private fun sameHitAccount(sender: String, account: String): Boolean {
    val from = sender.substringBefore('/')
    val self = account.substringBefore('/')
    return from.equals(self, true) ||
        (('@' !in from || '@' !in self) && from.substringBefore('@').equals(self.substringBefore('@'), true))
}

internal fun hitSourceEvent(chat: Chat, message: HitMessage, account: String): HitSourceEvent? {
    if (message.sender.isBlank() || sameHitAccount(message.sender, account)) return null
    val address = "${chat.key}:${message.id}"
    val id = if (address.length <= 256) address else "sha256:${hitHash(address)}"
    val sender = message.nick.ifBlank { message.sender }
    val summary = chatSummary(message.text) ?: chatSummary(message.files.joinToString { it.name }) ?: "[消息]"
    val mention = if (message.mention) "[@我] " else ""
    fun String.bounded(max: Int) = take(max).trimEnd { it.isHighSurrogate() }
    return HitSourceEvent(message.time, json(
        "id" to id, "title" to "${chat.name.bounded(200)} · ${sender.bounded(120)}: $mention$summary",
        "body" to message.text.bounded(16_000), "ref" to "hit/${chat.key}/message/${message.id}".bounded(2_048),
        "publishedAt" to Instant.ofEpochMilli(message.time).toString(), "type" to if (message.mention) "mention" else "message",
    ))
}

internal class HitSource(private val mirror: HitMirror) {
    suspend fun poll(bridge: BinderHit, scope: HitSourceScope, active: () -> Boolean,
                     ensureAccount: (String) -> Boolean, onStaged: suspend () -> Unit): Boolean {
        val snapshotAt = System.currentTimeMillis()
        val snapshot = bridge.rawCall("source_recents", json())
        val account = requireNotNull(snapshot.string("account"))
        val accountHash = hitHash(account)
        val recents = snapshot.getJSONArray("recent").objects().map {
            val time = it.getLong("lastTime")
            val unread = it.getInt("unread")
            HitRecent(Chat(it.getString("id"), it.getInt("type"), it.getString("name"), unread = unread,
                lastTime = time.takeIf { value -> value > 0 }), time, it.getLong("lastKey"), unread)
        }
        if (!active() || !ensureAccount(accountHash)) return false
        val baseline = mirror.beginSource(scope, accountHash, snapshotAt, recents)
        if (baseline == null) {
            Log.i(HIT_SOURCE_LOG, "Baseline saved for ${recents.size} recent chats")
            return true
        }
        val roaming = HistoryBridge { _, args -> bridge.rawCall("source_roaming", args.put("account", account)) }
        var mirrored = false
        for (recent in recents.sortedByDescending { it.time }) {
            if (!active()) break
            val chat = recent.chat
            val saved = mirror.sourceCursor(chat)
            var cursor = saved ?: HitSourceCursor(baseline)
            if (!cursor.changed(recent)) {
                if (saved == null || recent.unread < cursor.unread) {
                    mirror.saveSourcePage(scope, accountHash, chat, cursor.observe(recent), emptyList(), emptyList())
                }
                continue
            }
            try {
                do {
                    val page = historyPage(roaming, chat, cursor.pendingAnchor.orEmpty())
                    currentCoroutineContext().ensureActive()
                    if (!active()) return mirrored
                    val (next, messages) = cursor.next(page, recent)
                    val events = messages.mapNotNull { hitSourceEvent(chat, it, account) }
                    if (!mirror.saveSourcePage(scope, accountHash, chat, next, messages, events)) return mirrored
                    if (events.isNotEmpty()) {
                        Log.i(HIT_SOURCE_LOG, "Staged ${events.size} incoming messages")
                        onStaged()
                    }
                    mirrored = mirrored || messages.isNotEmpty()
                    cursor = next
                } while (cursor.pendingAnchor != null)
            } catch (e: CancellationException) {
                throw e
            } catch (e: HitFailure) {
                Log.w(HIT_SOURCE_LOG, "Roaming read failed [${e.code}]")
                if (e.code in setOf("HOOK_ERROR", "BRIDGE_LOST", "IM_ACCOUNT_CHANGED", "NOT_LOGGED_IN", "IM_NOT_READY",
                        "BUSY", "TIMEOUT")) break
            }
        }
        return mirrored
    }
}
