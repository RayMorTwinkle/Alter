package top.raymor.alter.node.hit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HitSourceTest {
    private val chat = Chat("42", 2, "课程群")
    private fun recent(time: Long, key: Long = time, unread: Int = 1) = HitRecent(chat, time, key, unread)
    private fun message(id: Int, time: Long = id.toLong(), sender: String = "friend") =
        HitMessage(id.toString(), time, sender, "同学", 5, 1, "第一行\n第二行")

    @Test fun baselineSkipsHistoryAndReadOnlyChanges() {
        val baseline = HitSourceCursor(time = 10, key = 70, unread = 4)
        assertFalse(baseline.changed(recent(10, 70, 4)))
        assertFalse(baseline.changed(recent(10, 70, 0)))
        assertTrue(baseline.changed(recent(10, 70, 5)))
        val updated = recent(11, 71, 5)
        val (cursor, messages) = baseline.next(HistoryPage(listOf(message(11), message(10), message(9)), "9", false, "11"), updated)
        assertEquals(listOf("11"), messages.map { it.id })
        assertEquals("11", cursor.head)
        assertFalse(cursor.changed(updated))
    }

    @Test fun aLaggingRoamingHeadDoesNotAcknowledgeTheLocalChangeEarly() {
        val baseline = HitSourceCursor(10, 70, 1, "10")
        val updated = recent(12, 72, 3)
        val (partial, messages) = baseline.next(HistoryPage(listOf(message(11), message(10)), "10", false, "11"), updated)
        assertEquals(listOf("11"), messages.map { it.id })
        assertEquals("11", partial.head)
        assertTrue(partial.changed(updated))
        val (cursor, last) = partial.next(HistoryPage(listOf(message(12), message(11)), "11", false, "12"), updated)
        assertEquals(listOf("12"), last.map { it.id })
        assertFalse(cursor.changed(updated))
    }

    @Test fun resumedBurstSkipsOverlapWithoutOverwritingANewerLocalChange() {
        val old = HitSourceCursor(3, 3, 1, "3")
        val target = recent(7)
        val (pending, newest) = old.next(HistoryPage(listOf(message(7), message(6), message(6)), "6", false, "7"), target)
        assertEquals("6", pending.pendingAnchor)
        assertEquals(listOf("6", "7"), newest.map { it.id })
        val newer = recent(8)
        val (completed, older) = pending.next(
            HistoryPage(listOf(message(6), message(5), message(4), message(3)), "3", false, "6"), newer)
        assertEquals(listOf("4", "5"), older.map { it.id })
        assertEquals("7", completed.head)
        assertNull(completed.pendingAnchor)
        assertTrue(completed.changed(newer))
    }

    @Test fun sourceItemsHaveStableIdsAndSkipTheSignedInSender() {
        val row = message(21).copy(mention = true)
        val event = requireNotNull(hitSourceEvent(chat, row, "self"))
        assertEquals("2:42:21", event.item.getString("id"))
        assertEquals("hit/2:42/message/21", event.item.getString("ref"))
        assertEquals("课程群 · 同学: [@我] 第一行 第二行", event.item.getString("title"))
        assertEquals("第一行\n第二行", event.item.getString("body"))
        assertEquals("mention", event.item.getString("type"))
        assertNull(hitSourceEvent(chat, row.copy(sender = "SELF@im.test/mobile"), "self"))
        assertNull(hitSourceEvent(chat, row.copy(sender = ""), "self"))
    }
}
