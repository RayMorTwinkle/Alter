package top.raymor.alter.node.hit

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject
import top.raymor.alter.node.core.json
import top.raymor.alter.node.core.objects
import top.raymor.alter.node.core.string

internal data class Chat(
    val id: String, val type: Int, val name: String, val team: Boolean = false,
    val spaceId: String? = null, val unread: Int? = null, val mention: Boolean? = null,
    val lastTime: Long? = null, val summary: String? = null,
) {
    val key get() = "$type:$id"
}

internal data class HitMessage(
    val id: String, val time: Long, val sender: String, val nick: String,
    val type: Int, val contentType: Int, val text: String, val files: List<HitFile> = emptyList(),
    val mention: Boolean = false,
)

internal data class HitFile(
    val ref: String, val name: String, val size: Long, val time: Long, val mediaType: Int = 0,
    val md5: String? = null, val objectId: String? = null, val messageId: String? = null, val number: Long = 0,
    val inBothSources: Boolean = false,
) {
    val space get() = messageId == null
    val category get() = when {
        mediaType == 3 -> "image"
        else -> when (name.substringAfterLast('.', "").lowercase()) {
            "pdf" -> "pdf"
            "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "svg" -> "image"
            "doc", "docx", "odt", "rtf", "txt", "md" -> "doc"
            "xls", "xlsx", "ods", "csv", "tsv" -> "sheet"
            "ppt", "pptx", "odp", "key" -> "slide"
            "zip", "rar", "7z", "tgz", "gz", "bz2", "xz", "tar" -> "archive"
            else -> "other"
        }
    }
}

internal fun JSONObject.hitFile(time: Long, mid: String? = null) = HitFile(
    getString("fileRef"), getString("name"), optLong("size", -1), time, optInt("mediaType"),
    string("md5"), string("objectId"), mid,
)

internal fun interface HistoryBridge { suspend fun call(method: String, args: JSONObject): JSONObject }

internal data class HistoryProgress(
    val latest: String? = null, val oldest: String = "", val exhausted: Boolean = false,
    val pendingHead: String? = null, val pendingAnchor: String? = null,
)

internal interface HistoryStore {
    fun progress(chat: Chat): HistoryProgress
    fun savePage(chat: Chat, messages: List<HitMessage>, progress: HistoryProgress)
}

/** Page contents and their checkpoint commit together. New-head catch-up and old history can resume independently. */
internal class HitHistory(private val store: HistoryStore, private val bridge: HistoryBridge) {
    suspend fun sync(chat: Chat) {
        var state = store.progress(chat)
        if (state.latest == null && state.oldest.isEmpty() && !state.exhausted) {
            val first = historyPage(bridge, chat, "")
            state = state.copy(latest = first.newest, oldest = first.next, exhausted = first.empty)
            store.savePage(chat, first.messages, state)
        } else {
            // An interrupted head scan resumes before starting another scan from the current head.
            if (state.pendingAnchor != null) state = catchUp(chat, state)
            state = catchUp(chat, state)
        }

        while (!state.exhausted) {
            val older = historyPage(bridge, chat, state.oldest)
            state = state.copy(
                latest = state.latest ?: older.newest,
                oldest = if (older.empty) state.oldest else older.next,
                exhausted = older.empty,
            )
            store.savePage(chat, older.messages, state)
        }
    }

    private suspend fun catchUp(chat: Chat, initial: HistoryProgress): HistoryProgress {
        var state = initial
        var anchor = state.pendingAnchor.orEmpty()
        while (true) {
            val page = historyPage(bridge, chat, anchor)
            val head = state.pendingHead ?: page.newest
            val boundary = state.latest?.toLongOrNull()
            val overlaps = boundary != null && (page.messages.any { it.id.toLongOrNull()?.let { id -> id <= boundary } == true } ||
                (page.next.toLongOrNull()?.let { it > 0 && it <= boundary } == true))
            if (page.empty || overlaps) {
                state = state.copy(
                    latest = head ?: state.latest,
                    pendingHead = null,
                    pendingAnchor = null,
                    exhausted = state.exhausted || page.empty,
                )
                store.savePage(chat, page.messages, state)
                return state
            }
            state = state.copy(pendingHead = head, pendingAnchor = page.next)
            store.savePage(chat, page.messages, state)
            anchor = page.next
        }
    }
}

internal data class HistoryPage(val messages: List<HitMessage>, val next: String, val empty: Boolean, val newest: String?)

internal suspend fun historyPage(bridge: HistoryBridge, chat: Chat, anchor: String): HistoryPage {
    var count = 50
    while (true) {
        currentCoroutineContext().ensureActive()
        val data = try {
            bridge.call("roaming", json("type" to chat.type, "target" to chat.id, "anchor" to anchor, "count" to count))
        } catch (error: HitFailure) {
            if (error.code != "PAGE_TOO_LARGE" || count == 1) throw error
            count = (count / 2).coerceAtLeast(1)
            continue
        }
        currentCoroutineContext().ensureActive()
        val messages = data.getJSONArray("messages").objects().map {
            val id = it.getString("id")
            val time = it.getLong("time")
            HitMessage(id, time, it.optString("sender"), it.optString("nick"), it.optInt("type"),
                it.optInt("contentType"), it.optString("text"), it.getJSONArray("attachments").objects().map { file ->
                    file.hitFile(time, id)
                }, mention = it.optBoolean("mention"))
        }
        val next = data.optString("next")
        val empty = data.getBoolean("empty")
        val nextNumber = next.toLongOrNull() ?: 0
        val anchorNumber = anchor.toLongOrNull()
        if (!empty && (nextNumber <= 0 || (anchorNumber != null && nextNumber >= anchorNumber))) {
            throw HitFailure("STALLED_CURSOR", "HIT did not move the history cursor towards older messages")
        }
        val newest = data.string("newest") ?: messages.maxByOrNull { it.id.toLongOrNull() ?: 0 }?.id
        return HistoryPage(messages, next, empty, newest)
    }
}
