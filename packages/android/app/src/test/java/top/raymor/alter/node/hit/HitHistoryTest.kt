package top.raymor.alter.node.hit

import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import top.raymor.alter.node.core.json

class HitHistoryTest {
    private val chat = Chat("123", 2, "Probability")
    private class Store : HistoryStore {
        var saved = HistoryProgress()
        val messages = linkedMapOf<String, HitMessage>()
        override fun progress(chat: Chat) = saved
        override fun savePage(chat: Chat, messages: List<HitMessage>, progress: HistoryProgress) {
            for (row in messages) this.messages[row.id] = row
            saved = progress
        }
    }

    private class Bridge(private val replies: Map<String, JSONObject>) : HistoryBridge {
        val anchors = mutableListOf<String>()
        override suspend fun call(method: String, args: JSONObject): JSONObject {
            assertEquals("roaming", method)
            assertEquals(2, args.getInt("type"))
            assertEquals("123", args.getString("target"))
            val anchor = args.getString("anchor")
            anchors += anchor
            return replies[anchor] ?: throw HitFailure("TIMEOUT", "Simulated interrupted page")
        }
    }

    private fun page(vararg ids: Long, next: String = ids.minOrNull()?.toString().orEmpty(), empty: Boolean = ids.isEmpty()) =
        json("messages" to JSONArray(ids.map { json("id" to it.toString(), "time" to it, "text" to "message $it",
            "attachments" to JSONArray()) }), "next" to next, "empty" to empty, "newest" to ids.maxOrNull()?.toString())

    @Test fun firstSyncFollowsOverlappingPagesUntilAnEmptyReply() = runTest {
        val store = Store()
        val bridge = Bridge(mapOf("" to page(7, 6, 5), "5" to page(5, 4), "4" to page()))
        HitHistory(store, bridge).sync(chat)
        assertEquals(listOf("", "5", "4"), bridge.anchors)
        assertEquals(setOf("7", "6", "5", "4"), store.messages.keys)
        assertEquals(HistoryProgress("7", "4", true), store.saved)
    }

    @Test fun laterSyncStopsWhenItReachesTheExistingHead() = runTest {
        val store = Store().apply { saved = HistoryProgress("7", "4", true) }
        val bridge = Bridge(mapOf("" to page(10, 9), "9" to page(9, 8, 7)))
        HitHistory(store, bridge).sync(chat)
        assertEquals(listOf("", "9"), bridge.anchors)
        assertEquals("10", store.saved.latest)
        assertEquals("4", store.saved.oldest)
        assertEquals(setOf("10", "9", "8", "7"), store.messages.keys)
    }

    @Test fun interruptedHeadScanResumesWithoutTreatingUncommittedHeadAsComplete() = runTest {
        val store = Store().apply { saved = HistoryProgress("7", "4", true) }
        try {
            HitHistory(store, Bridge(mapOf("" to page(10, 9)))).sync(chat)
            error("Expected timeout")
        } catch (error: HitFailure) { assertEquals("TIMEOUT", error.code) }
        assertEquals("7", store.saved.latest)
        assertEquals("9", store.saved.pendingAnchor)
        val retry = Bridge(mapOf("9" to page(9, 8, 7), "" to page(11, 10)))
        HitHistory(store, retry).sync(chat)
        assertEquals(listOf("9", ""), retry.anchors)
        assertEquals(HistoryProgress("11", "4", true), store.saved)
        assertTrue("8" in store.messages)
    }

    @Test fun filteredWirePageIsNotAnEndSignalAndStalledCursorDoesNotCommit() = runTest {
        val store = Store()
        val bridge = Bridge(mapOf("" to page(next = "6", empty = false), "6" to page(6, next = "6")))
        try {
            HitHistory(store, bridge).sync(chat)
            error("Expected stalled cursor")
        } catch (error: HitFailure) { assertEquals("STALLED_CURSOR", error.code) }
        assertEquals("6", store.saved.oldest)
        assertFalse(store.saved.exhausted)
        assertTrue(store.messages.isEmpty())
    }

    @Test fun interruptedInitialBackfillRestartsFromItsOldestCheckpoint() = runTest {
        val store = Store()
        try {
            HitHistory(store, Bridge(mapOf("" to page(6, 5)))).sync(chat)
            error("Expected timeout")
        } catch (error: HitFailure) { assertEquals("TIMEOUT", error.code) }
        assertEquals(HistoryProgress("6", "5"), store.saved)
        val retry = Bridge(mapOf("" to page(6, 5), "5" to page(5, 4), "4" to page()))
        HitHistory(store, retry).sync(chat)
        assertEquals(listOf("", "5", "4"), retry.anchors)
        assertTrue(store.saved.exhausted)
    }
}
