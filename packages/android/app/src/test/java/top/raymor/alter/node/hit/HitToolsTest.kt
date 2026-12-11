package top.raymor.alter.node.hit

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import top.raymor.alter.node.core.json
import java.time.Instant
import java.time.ZoneId

class HitToolsTest {
    private val probability = Chat("11", 2, "概率论")
    private val workshop = Chat("12", 2, "概率论习题群")
    private val friend = Chat("11", 1, "小明")

    @Test fun fileTransferDefersOnLocalOrBridgeDeadline() = runTest {
        assertEquals("uploaded", withinDownloadDeadline(100) { "uploaded" })
        assertNull(withinDownloadDeadline(100) { delay(101); "uploaded" })
        assertNull(withinDownloadDeadline<String>(100) { throw HitFailure("TIMEOUT", "bridge deadline") })
    }

    @Test fun fileTransferKeepsPermissionAndUploadFailuresDistinctFromDeadline() = runTest {
        for (code in listOf("SPACE_PERMISSION_DENIED", "UPLOAD_IO")) {
            val error = runCatching {
                withinDownloadDeadline<String>(100) { throw HitFailure(code, "transfer error") }
            }.exceptionOrNull() as HitFailure
            assertEquals(code, error.code)
        }
    }
    private val chats = listOf(probability, workshop, friend)

    @Test fun explicitDownloadsTakePrecedenceOverBatchFilters() {
        val files = JSONArray(listOf(" #25 ", "file-ref"))
        val args = json("chat" to "概率论", "files" to files, "type" to "unused", "since" to "unused")
        assertEquals(HitDownloadRequest.Explicit(listOf("#25", "file-ref"), "概率论"), downloadRequest(args))
        assertEquals(HitDownloadRequest.Explicit(listOf("#25", "file-ref"), null), downloadRequest(json("files" to files)))
        assertEquals(HitDownloadRequest.Batch("概率论", FileFilter("pdf", 123, "课件")),
            downloadRequest(json("chat" to "概率论", "type" to "pdf", "since" to "123", "query" to "课件")))
    }

    @Test fun invalidExplicitDownloadsExplainHowToFixTheRequest() {
        assertTrue(assertThrows(HitFailure::class.java) { downloadRequest(json()) }.message.contains("填写 chat"))
        val empty = assertThrows(HitFailure::class.java) {
            downloadRequest(json("chat" to "概率论", "files" to JSONArray()))
        }
        assertTrue(empty.message.contains("至少填写一个文件编号"))
        val invalidRef = assertThrows(HitFailure::class.java) {
            downloadRequest(json("files" to JSONArray(listOf("  "))))
        }
        assertTrue(invalidRef.message.contains("用 hit_files 查询"))
    }

    @Test fun numberedFilesAreCheckedAgainstTheRequestedConversation() {
        val sameChat = HitFile("slides", "课件.pdf", 40, 10, number = 26)
        val otherChat = HitFile("homework", "作业.pdf", 60, 20, number = 25)
        val lookup = mapOf("#25" to LocatedHitFile(otherChat, friend.key),
            "#26" to LocatedHitFile(sameChat, probability.key), "homework" to LocatedHitFile(otherChat, friend.key))
        val selection = selectExplicitFiles(listOf("#25", "#26", "#99"), probability, lookup::get)
        assertEquals(listOf(sameChat), selection.files)
        assertTrue(selection.skipped[0].contains("文件 #25 属于会话 1:11"))
        assertTrue(selection.skipped[0].contains("把 chat 改为 1:11 后重试"))
        assertTrue(selection.skipped[1].contains("用 hit_files 或 hit_messages 刷新清单"))
        assertEquals(listOf(otherChat), selectExplicitFiles(listOf("#25"), null, lookup::get).files)
        assertEquals(listOf(otherChat), selectExplicitFiles(listOf("homework"), probability, lookup::get).files)
    }

    @Test fun matchesQualifiedIdAndExactNameBeforeSubstring() {
        assertEquals(ChatMatch.Found(friend), matchChat(chats, "1:11"))
        assertEquals(ChatMatch.Found(probability), matchChat(chats, "概率论"))
        assertEquals(ChatMatch.Found(workshop), matchChat(chats, "习题群"))
    }

    @Test fun returnsAmbiguousCandidatesAndClosestSuggestions() {
        assertTrue(matchChat(chats, "11") is ChatMatch.Multiple)
        assertTrue(matchChat(chats, "概率") is ChatMatch.Multiple)
        assertEquals(probability, (matchChat(chats, "概率倫") as ChatMatch.Missing).suggestions.first())
    }

    @Test fun chatSummaryFoldsLinesAndTruncatesWithoutSplittingAnEmoji() {
        val summary = "课件\r\n\n   附件\u2028" + "📄".repeat(60)
        val row = chatListRow(probability.copy(summary = summary))
        assertEquals("概率论 · 2:11 · 群聊 · 课件 附件 " + "📄".repeat(53) + "…", row)
        assertEquals("概率论 · 2:11 · 群聊 · 课件 附件", chatListRow(probability.copy(summary = "课件\n附件")))
        val message = HitMessage("11", 1, "sender", "同学", 5, 1, summary)
        assertTrue(messageText(probability, MessageWindow(listOf(message), false, false), 1).contains(summary))
    }

    @Test fun messageHeaderUsesLocalTimeAndExactCursorsWithStableAttachmentNumbers() {
        val zone = ZoneId.of("Asia/Taipei")
        val at = Instant.parse("2026-12-09T01:20:35Z").toEpochMilli()
        val file = HitFile("r", "16-404(2)-501.pdf", 1_900_000, at, number = 3)
        val rows = listOf(
            HitMessage("11", at, "sender", "李同学", 5, 1, "课件", listOf(file)),
            HitMessage("12", at, "sender", "张同学", 5, 1, "谢谢"),
        )
        val result = messageText(probability, MessageWindow(rows, true, true), 52, zone)
        assertEquals("状态：成功。", result.lineSequence().first())
        assertTrue(result.contains("本地共 52 条"))
        assertTrue(result.contains("2026-12-09 09:20"))
        assertTrue(result.contains("before=$at@11"))
        assertTrue(result.contains("since=$at@12"))
        assertTrue(result.contains("[#3 16-404(2)-501.pdf · 1.9 MB]"))
        assertTrue(result.indexOf("李同学") < result.indexOf("张同学"))
        assertEquals(TimeBound(at, 12L), parseTime("$at@12", zone))
        assertEquals("2026-12-09 00:00", displayTime(parseTime("2026-12-09", zone).time, zone))
        val empty = MessageWindow(emptyList(), false, false)
        assertTrue(messageText(probability, empty, 52, zone).startsWith("状态：空结果。"))
        val partial = messageText(probability, empty, 52, zone, warning = "同步超时，请重试。")
        assertEquals("状态：部分同步。同步超时，请重试。", partial.lineSequence().first())
        assertEquals(1, partial.lineSequence().count { it.startsWith("状态：") })
    }

    @Test fun batchingSkipsOverLimitFilesAndUsesActualUploadedBudget() {
        val budget = BatchBudget()
        repeat(7) {
            assertEquals(BatchBudget.Decision.INCLUDE, budget.decide(MAX_FILE_BYTES))
            budget.uploaded(MAX_FILE_BYTES)
        }
        assertEquals(BatchBudget.Decision.TOO_LARGE, budget.decide(MAX_FILE_BYTES + 1))
        assertEquals(BatchBudget.Decision.NEXT_BATCH, budget.decide(MAX_FILE_BYTES))
        assertEquals(BatchBudget.Decision.INCLUDE, budget.decide(-1))
        budget.uploaded(MAX_BATCH_BYTES - 7 * MAX_FILE_BYTES)
        assertEquals(BatchBudget.Decision.NEXT_BATCH, budget.decide(1))
    }

    @Test fun searchReceiptsPageAcrossChatsWithTheSameTimeAndId() {
        val zone = ZoneId.of("Asia/Taipei")
        val time = Instant.parse("2026-12-09T01:20:35Z").toEpochMilli()
        val file = HitFile("r", "课件.pdf", 1_000, time, number = 7)
        val message = HitMessage("91", time, "id", "同学", 5, 1, "课件在这里", listOf(file))
        val rows = listOf(HitSearchRow(probability, message), HitSearchRow(friend, message))
        val filter = HitSearchFilter("课件", null, null, null, 1)
        val coverage = HitSearchCoverage(52, time - 60_000, time)
        val result = HitSearchResult(rows, coverage)
        val receipt = searchText(result, filter, zone)
        assertEquals("状态：成功。全部会话 · 本地记录覆盖 2026-12-09 09:19–2026-12-09 09:20 的 52 条消息 · 本次 1 条。",
            receipt.lineSequence().first())
        assertTrue(receipt.lineSequence().elementAt(1).startsWith("下一页 before=$time@91@2:11"))
        assertFalse(receipt.contains("更早的历史"))
        assertTrue(receipt.contains("概率论 · 2:11 · 2026-12-09 09:20"))
        assertTrue(receipt.contains("[#7 课件.pdf · 1.0 KB]"))
        assertTrue(!receipt.contains("小明"))
        assertEquals(SearchBound(time, 91, "2:11"), parseSearchBound(rows.first().cursor, zone))
        assertEquals(SearchBound(time, 91, "1:someone@host"), parseSearchBound("$time@91@1:someone@host", zone))
        assertEquals(SearchBound(time), parseSearchBound("2026-12-09T01:20:35Z", zone))
        assertTrue(searchText(result.copy(rows = rows.reversed()), filter.copy(since = SearchBound(time)), zone)
            .contains("下一页 since=$time@91@1:11"))
    }

    @Test fun searchShowsLocalCoverageAndHistoryGuidanceWithoutPagingForAPlainQuery() {
        val zone = ZoneId.of("Asia/Taipei")
        val time = Instant.parse("2026-12-09T01:20:35Z").toEpochMilli()
        val row = HitSearchRow(probability, HitMessage("91", time, "id", "同学", 5, 1, "课件"))
        val filter = HitSearchFilter("课件", probability, null, null, 30)
        val result = HitSearchResult(listOf(row), HitSearchCoverage(20, time - 60_000, time))
        val receipt = searchText(result, filter, zone)
        assertEquals("状态：成功。概率论 · 本地记录覆盖 2026-12-09 09:19–2026-12-09 09:20 的 20 条消息 · 本次 1 条。",
            receipt.lineSequence().first())
        assertTrue(receipt.contains("更早的历史可先用 hit_messages 拉取该会话再搜。"))
        assertFalse(receipt.contains("已到当前时间范围末尾"))
        assertFalse(receipt.contains("下一页"))
        val fiveMatches = result.copy(rows = List(5) { row })
        assertFalse(searchText(fiveMatches, filter, zone).contains("更早的历史"))
        assertTrue(searchText(result, filter.copy(since = SearchBound(time - 60_000)), zone)
            .contains("\n已到当前时间范围末尾。"))
        assertTrue(searchText(result, filter.copy(before = SearchBound(time, 92, row.chat.key)), zone)
            .contains("\n已到当前时间范围末尾。"))
    }

    @Test fun searchEmptyReceiptDistinguishesUnmatchedMessagesFromAnEmptyMirror() {
        val zone = ZoneId.of("Asia/Taipei")
        val time = Instant.parse("2026-12-09T01:20:35Z").toEpochMilli()
        val filter = HitSearchFilter("课件", null, null, null, 30)
        val cached = HitSearchResult(emptyList(), HitSearchCoverage(2, time - 60_000, time))
        val receipt = searchText(cached, filter, zone)
        assertTrue(receipt.startsWith("状态：空结果。全部会话 · 本地记录覆盖"))
        assertTrue(receipt.contains("2 条消息 · 本次 0 条"))
        assertTrue(receipt.contains("用 hit_chats 找到相关会话，用 hit_messages 拉取后再搜。"))
        assertFalse(receipt.contains("已到当前时间范围末尾"))
        val empty = cached.copy(coverage = HitSearchCoverage(0, null, null))
        val bounded = searchText(empty, filter.copy(before = SearchBound(time)), zone)
        assertTrue(bounded.contains("本地记录共 0 条消息 · 本次 0 条"))
        assertTrue(bounded.contains("\n已到当前时间范围末尾。"))
    }

    @Test fun limitsAttachmentIdsTo32EvenForEmptyFiles() {
        val budget = BatchBudget()
        repeat(32) { budget.uploaded(0) }
        assertEquals(BatchBudget.Decision.NEXT_BATCH, budget.decide(0))
    }

    @Test fun mergesFilesOnlyWithVerifiedResourceIdentity() {
        val hash = "a".repeat(32)
        val attachment = HitFile("r1", "slides.pdf", 40, 10, md5 = hash, messageId = "1", number = 1)
        val same = HitFile("r2", "different name.pdf", 40, 20, md5 = hash.uppercase(), number = 2)
        val other = HitFile("r3", "slides.pdf", 40, 30, number = 3)
        assertEquals(listOf(other, attachment.copy(inBothSources = true)), deduplicateFiles(listOf(attachment, same, other)))
    }

    @Test fun fileListShowsBothOriginsWhileKeepingThePreferredReference() {
        val attachment = HitFile("message-ref", "课件.pdf", 40, 10, objectId = "object", messageId = "1", number = 1)
        val inSpace = HitFile("space-ref", "群空间课件.pdf", 40, 20, objectId = "object", number = 2)
        val row = fileListRow(deduplicateFiles(listOf(inSpace, attachment)).single())
        assertTrue(row.startsWith("#1 课件.pdf"))
        assertTrue(row.endsWith(" · 聊天附件 · 群空间也有 · message-ref"))
        assertTrue(fileListRow(inSpace).endsWith(" · 群空间 · space-ref"))
    }

    @Test fun fileListStillShowsBothOriginsWhenOnlyOneAliasMatches() {
        val hash = "a".repeat(32)
        val attachment = HitFile("chat", "课件.pdf", 40, 10, md5 = hash, messageId = "1")
        val space = HitFile("space", "群空间.pdf", 40, 20, objectId = "object")
        val alias = HitFile("alias", "备份.pdf", 40, 30, md5 = hash, objectId = "object")
        val result = deduplicateFiles(listOf(attachment, space, alias)) { it.name.contains("群空间") }.single()
        assertEquals("space", result.ref)
        assertTrue(fileListRow(result).endsWith(" · 聊天附件 · 群空间也有 · space"))
    }
}
