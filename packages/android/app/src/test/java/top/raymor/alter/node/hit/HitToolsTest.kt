package top.raymor.alter.node.hit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class HitToolsTest {
    private val probability = Chat("11", 2, "概率论")
    private val workshop = Chat("12", 2, "概率论习题群")
    private val friend = Chat("11", 1, "小明")
    private val chats = listOf(probability, workshop, friend)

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
