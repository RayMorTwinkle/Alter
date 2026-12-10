package top.raymor.alter.node.hit

import org.json.JSONArray
import org.json.JSONObject
import top.raymor.alter.node.core.json
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

internal object HitInventory {
    const val ID = "hit"
    val types = listOf("pdf", "image", "doc", "sheet", "slide", "archive", "other")
    private fun string(description: String) = json("type" to "string", "description" to description)
    private val chat = string("A conversation ID or a unique fragment of its display name.")
    private const val since = "Inclusive local YYYY-MM-DD or YYYY-MM-DD HH:mm, or an ISO timestamp"
    private val query = string("Case-insensitive substring to match.")
    private val filters = arrayOf(
        "type" to json("type" to "string", "enum" to JSONArray(types), "description" to "File category."),
        "since" to string("$since."), "query" to query,
    )

    private fun tool(name: String, description: String, fields: JSONObject, vararg required: String, oneOf: JSONArray? = null) = json(
        "name" to name, "description" to description, "effect" to "read", "defaultEffect" to "read",
        "inputSchema" to json("type" to "object", "properties" to fields,
            "required" to JSONArray(required.asList()), "additionalProperties" to false, "oneOf" to oneOf),
    )

    private fun tools() = JSONArray(listOf(
        tool("hit_chats", "List groups, team groups and direct conversations in the HIT app on this Android device. Filter by name or ID with query, or by known unread counts and personal mentions. Use this to find a chat ID for the other HIT tools.",
            json("query" to query, "unread_only" to json("type" to "boolean"), "mentions_only" to json("type" to "boolean"))),
        tool("hit_messages", "Sync and read one conversation in the HIT app on this Android device. With neither since nor before, returns the newest N matching messages (N = limit, default 30) in chronological order. Returns attachment numbers without downloading them. Follow the cursors in the result to page.",
            json("chat" to chat, "since" to string("$since. Also accepts the exact since cursor from hit_messages."), "query" to query,
                "before" to string("Exclusive local date/time, ISO timestamp, or the exact before cursor from hit_messages."),
                "limit" to json("type" to "integer", "minimum" to 1, "maximum" to 200, "default" to 30)), "chat"),
        tool("hit_search", "Search HIT messages already stored on this node across all chats or in one chat. Matches message text and sender; returns local times and attachment numbers. Only locally mirrored messages are searchable. Follow the next-page cursor with the same query and chat filter.",
            json("query" to query, "chat" to chat, "since" to string("$since. Also accepts a hit_search since cursor."),
                "before" to string("Exclusive local date/time, ISO timestamp, or a hit_search before cursor."),
                "limit" to json("type" to "integer", "minimum" to 1, "maximum" to 200, "default" to 30)), "query"),
        tool("hit_files", "Find files across message attachments and group space in the HIT app on this Android device. Filter by file category, modification/message date and filename. Use the returned numbers or fileRefs with hit_download.",
            json("chat" to chat, *filters), "chat"),
        tool("hit_download", "Download files from the HIT app on this Android device to the Brain attachment library. Provide exactly one of files or chat. Pass fileRefs or #numbers returned by hit_files/hit_messages as files, or provide chat with optional type, since and query filters. Returns uploaded attachments and any remaining references for the next call.",
            json("files" to json("type" to "array", "minItems" to 1, "items" to string("One stable fileRef or #number.")),
                "chat" to chat, *filters),
            oneOf = JSONArray(listOf(json("required" to JSONArray(listOf("files"))), json("required" to JSONArray(listOf("chat")))))),
    ))

    fun report(enabled: Boolean, link: HitLink, detail: String?) = JSONArray().put(json(
        "id" to ID, "name" to "哈工大", "kind" to "native", "capabilityId" to ID,
        "enabled" to enabled, "state" to when {
            !enabled -> "off"
            link.kind == "hook_error" -> "error"
            link.bridge == null -> "connecting"
            else -> "ok"
        }, "detail" to detail,
        "tools" to tools(), "effects" to json(),
    ))
}

internal sealed interface ChatMatch {
    data class Found(val chat: Chat) : ChatMatch
    data class Multiple(val chats: List<Chat>) : ChatMatch
    data class Missing(val suggestions: List<Chat>) : ChatMatch
}

internal fun matchChat(chats: List<Chat>, input: String): ChatMatch {
    val q = input.trim()
    val id = chats.filter { it.id.equals(q, true) || it.key.equals(q, true) }
    val exact = chats.filter { it.name.equals(q, true) }
    val partial = chats.filter { it.name.contains(q, true) || it.id.contains(q, true) }
    val matches = id.ifEmpty { exact.ifEmpty { partial } }
    return when (matches.size) {
        1 -> ChatMatch.Found(matches.single())
        0 -> ChatMatch.Missing(chats.sortedWith(compareBy<Chat> {
            minOf(distance(it.name.lowercase(), q.lowercase()), distance(it.id.lowercase(), q.lowercase()))
        }.thenBy { it.name }).take(5))
        else -> ChatMatch.Multiple(matches.sortedBy { it.name })
    }
}

private fun distance(text: String, query: String): Int {
    var previous = IntArray(query.length + 1) { it }
    for (a in text) {
        val current = IntArray(query.length + 1)
        current[0] = previous[0] + 1
        for (i in query.indices) current[i + 1] = minOf(current[i] + 1, previous[i + 1] + 1,
            previous[i] + if (a == query[i]) 0 else 1)
        previous = current
    }
    return previous.last()
}

internal data class TimeBound(val time: Long, val id: Long? = null)
internal data class MessageFilter(val since: TimeBound?, val before: TimeBound?, val limit: Int, val query: String?)
internal data class MessageWindow(val rows: List<HitMessage>, val hasEarlier: Boolean, val hasLater: Boolean)

private val localTime = DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm")
internal fun displayTime(time: Long, zone: ZoneId = ZoneId.systemDefault()): String =
    localTime.format(Instant.ofEpochMilli(time).atZone(zone))

internal fun parseTime(value: String, zone: ZoneId = ZoneId.systemDefault(), allowCursor: Boolean = true): TimeBound {
    val cursor = value.split('@', limit = 2)
    if (cursor.size == 2 && allowCursor) {
        val millis = cursor[0].toLongOrNull()
        val id = cursor[1].toLongOrNull()
        if (millis != null && millis >= 0 && id != null && id > 0) return TimeBound(millis, id)
    } else {
        value.toLongOrNull()?.takeIf { it >= 0 }?.let { return TimeBound(it) }
        runCatching { Instant.parse(value).toEpochMilli() }.getOrNull()?.let { return TimeBound(it) }
        runCatching { LocalDateTime.parse(value, localTime).atZone(zone).toInstant().toEpochMilli() }.getOrNull()
            ?.let { return TimeBound(it) }
        runCatching { LocalDate.parse(value).atStartOfDay(zone).toInstant().toEpochMilli() }.getOrNull()
            ?.let { return TimeBound(it) }
    }
    throw HitFailure("INVALID_DATE", "请使用 YYYY-MM-DD、YYYY-MM-DD HH:mm 或 ISO 时间" +
        if (allowCursor) "，也可以使用消息回执中的游标" else "")
}

internal fun sizeLabel(size: Long): String = when {
    size < 0 -> "大小未知"
    size < 1_000 -> "$size B"
    size < 1_000_000 -> String.format(Locale.ROOT, "%.1f KB", size / 1_000.0)
    else -> String.format(Locale.ROOT, "%.1f MB", size / 1_000_000.0)
}

internal fun fileLabel(file: HitFile) = "#${file.number} ${file.name} · ${sizeLabel(file.size)}"

internal fun chatListRow(chat: Chat): String {
    val kind = if (chat.team) "团队群" else if (chat.type == 2) "群聊" else "单聊"
    return listOfNotNull("${chat.name} · ${chat.key} · $kind", chat.unread?.let { "未读 $it" },
        if (chat.mention == true) "@我" else null, chat.lastTime?.let(::formatTime),
        chat.summary?.let(::chatSummary)).joinToString(" · ")
}

private val summaryWhitespace = Regex("[\\s\u0085\u2028\u2029]+")

internal fun chatSummary(body: String): String? {
    val line = body.replace(summaryWhitespace, " ").trim()
    if (line.isEmpty()) return null
    if (line.codePointCount(0, line.length) <= 60) return line
    return line.substring(0, line.offsetByCodePoints(0, 59)).trimEnd() + "…"
}

internal fun fileListRow(file: HitFile): String {
    val source = when {
        file.inBothSources -> "聊天附件 · 群空间也有"
        file.space -> "群空间"
        else -> "聊天附件"
    }
    return "${fileLabel(file)} · ${formatTime(file.time)} · $source · ${file.ref}"
}

private fun formatTime(time: Long) = if (time > 0) displayTime(time) else "时间未知"

internal fun messageText(
    chat: Chat, window: MessageWindow, total: Int, zone: ZoneId = ZoneId.systemDefault(), warning: String? = null,
): String {
    val rows = window.rows
    val status = when {
        warning != null -> "部分同步。$warning"
        rows.isEmpty() -> "空结果。调整时间范围或 query 后重试。"
        else -> "成功。"
    }
    val header = "状态：$status\n${chat.name} · 本地共 $total 条 · 本次 ${rows.size} 条"
    if (rows.isEmpty()) return header
    val first = rows.first()
    val last = rows.last()
    val earlier = if (window.hasEarlier) "更早 before=${first.time}@${first.id}" else "无更早记录"
    val later = if (window.hasLater) "更晚 since=${last.time}@${last.id}" else "无更晚记录"
    val lines = rows.joinToString("\n\n") { messageLine(it, zone) }
    val next = if (window.hasEarlier || window.hasLater) "如需翻页，请使用对应游标并保留 chat 和 query。" else "可根据附件编号调用 hit_download。"
    return "$header，${displayTime(first.time, zone)} 至 ${displayTime(last.time, zone)} · $earlier · $later\n$next\n\n$lines"
}

private const val MAX_RESULT_CHARS = 120_000
private const val MAX_MESSAGE_CHARS = 24_000

private fun messageLine(row: HitMessage, zone: ZoneId): String {
    val sender = row.nick.ifBlank { row.sender }
    val files = row.files.joinToString(" ") { "[${fileLabel(it)}]" }
    val body = if (row.text.length > MAX_MESSAGE_CHARS) {
        row.text.take(MAX_MESSAGE_CHARS).trimEnd { it.isHighSurrogate() } + "\n[本条正文过长，显示前 ${MAX_MESSAGE_CHARS} 个字符]"
    } else row.text
    return "${displayTime(row.time, zone)}  $sender\n${listOf(body, files).filter { it.isNotBlank() }.joinToString("\n")}"
}

internal data class SearchBound(val time: Long, val id: Long? = null, val chatKey: String? = null)

internal fun parseSearchBound(value: String, zone: ZoneId = ZoneId.systemDefault()): SearchBound {
    val parts = value.split('@', limit = 3)
    if (parts.size == 3) {
        val bound = parseTime("${parts[0]}@${parts[1]}", zone)
        if (parts[2].isNotEmpty()) return SearchBound(bound.time, bound.id, parts[2])
    }
    return SearchBound(parseTime(value, zone, allowCursor = false).time)
}

internal data class HitSearchFilter(
    val query: String, val chat: Chat?, val since: SearchBound?, val before: SearchBound?, val limit: Int,
) {
    val forward get() = since != null && before == null
}

internal data class HitSearchRow(val chat: Chat, val message: HitMessage) {
    val cursor get() = "${message.time}@${message.id}@${chat.key}"
}

internal data class HitSearchCoverage(val count: Long, val earliest: Long?, val latest: Long?)
internal data class HitSearchResult(val rows: List<HitSearchRow>, val coverage: HitSearchCoverage)

internal fun searchText(result: HitSearchResult, filter: HitSearchFilter, zone: ZoneId = ZoneId.systemDefault()): String {
    val (rows, coverage) = result
    val lines = rows.take(filter.limit).map {
        "${it.chat.name} · ${it.chat.key} · ${messageLine(it.message, zone)}"
    }
    val shown = if (lines.isEmpty()) 0 else fitRows(lines).size.coerceAtLeast(1)
    val hasMore = shown < rows.size
    val scope = filter.chat?.name ?: "全部会话"
    val status = if (rows.isEmpty()) "空结果" else "成功"
    val local = if (coverage.earliest != null && coverage.latest != null) {
        "本地记录覆盖 ${displayTime(coverage.earliest, zone)}–${displayTime(coverage.latest, zone)} 的 ${coverage.count} 条消息"
    } else "本地记录共 0 条消息"
    val ordered = lines.take(shown).let { if (filter.forward) it else it.asReversed() }
    return buildString {
        append("状态：$status。$scope · $local · 本次 $shown 条。")
        if (hasMore) {
            val direction = if (filter.forward) "since" else "before"
            append("\n下一页 $direction=${rows[shown - 1].cursor}，请保留 query、chat 和另一侧时间条件。")
        } else if (filter.since != null || filter.before != null) {
            append("\n已到当前时间范围末尾。")
        }
        if (!hasMore && shown < 5) append(if (filter.chat != null) "\n更早的历史可先用 hit_messages 拉取该会话再搜。"
            else "\n只搜了已同步的消息。更早的历史可先用 hit_chats 找到相关会话，用 hit_messages 拉取后再搜。")
        if (ordered.isNotEmpty()) append("\n\n").append(ordered.joinToString("\n\n"))
    }
}

internal fun fitRows(rows: List<String>): List<String> {
    var total = 0
    return rows.takeWhile { row ->
        total += row.length + 2
        total <= MAX_RESULT_CHARS
    }
}

internal fun boundedMessages(window: MessageWindow, forward: Boolean): MessageWindow {
    val ordered = if (forward) window.rows else window.rows.asReversed()
    val count = fitRows(ordered.map { messageLine(it, ZoneId.systemDefault()) }).size
    if (count == window.rows.size || window.rows.isEmpty()) return window
    val keep = count.coerceAtLeast(1)
    return if (forward) MessageWindow(window.rows.take(keep), window.hasEarlier, true)
        else MessageWindow(window.rows.takeLast(keep), true, window.hasLater)
}

private val md5Pattern = Regex("[0-9a-f]{32}")

internal fun deduplicateFiles(files: List<HitFile>, matches: (HitFile) -> Boolean = { true }): List<HitFile> {
    val ordered = files.sortedWith(compareBy<HitFile> { it.space }.thenByDescending { it.time }.thenBy { it.number })
    val parents = IntArray(ordered.size) { it }
    fun root(index: Int): Int {
        var current = index
        while (parents[current] != current) {
            parents[current] = parents[parents[current]]
            current = parents[current]
        }
        return current
    }

    val ids = mutableMapOf<String, Int>()
    val hashes = mutableMapOf<Pair<String, Long>, Int>()
    for ((index, file) in ordered.withIndex()) {
        val id = file.objectId?.takeIf { it.isNotBlank() && it != "0" && it != "-1" }
        val hash = file.md5?.lowercase(Locale.ROOT)?.takeIf { it.matches(md5Pattern) && file.size > 0 }
        ids.putIdentity(id, index)?.let { parents[root(index)] = root(it) }
        hashes.putIdentity(hash?.let { it to file.size }, index)?.let { parents[root(index)] = root(it) }
    }

    // Use a matching alias for the displayed file and preserve provenance across all aliases.
    return ordered.indices.groupBy(::root).values.mapNotNull { group ->
        val aliases = group.map(ordered::get)
        val representative = aliases.firstOrNull(matches) ?: return@mapNotNull null
        representative.copy(inBothSources = aliases.any { it.space } && aliases.any { !it.space })
    }.sortedWith(compareByDescending<HitFile> { it.time }.thenBy { it.number })
}

private fun <K> MutableMap<K, Int>.putIdentity(key: K?, index: Int): Int? = key?.let { putIfAbsent(it, index) }

internal const val MAX_FILE_BYTES = 25L * 1024 * 1024
internal const val MAX_BATCH_BYTES = 200_000_000L
internal const val MAX_BATCH_FILES = 32

internal class BatchBudget {
    private var bytes = 0L
    private var count = 0
    enum class Decision { INCLUDE, TOO_LARGE, NEXT_BATCH }

    fun decide(size: Long) = when {
        size > MAX_FILE_BYTES -> Decision.TOO_LARGE
        count >= MAX_BATCH_FILES || (size >= 0 && bytes + size > MAX_BATCH_BYTES) ||
            (size < 0 && bytes >= MAX_BATCH_BYTES) -> Decision.NEXT_BATCH
        else -> Decision.INCLUDE
    }

    fun uploaded(size: Long) {
        require(size >= 0 && decide(size) == Decision.INCLUDE)
        count++
        bytes += size
    }
}
