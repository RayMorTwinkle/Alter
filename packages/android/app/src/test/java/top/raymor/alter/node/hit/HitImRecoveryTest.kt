package top.raymor.alter.node.hit

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import top.raymor.alter.node.core.json
import java.io.IOException

class HitImRecoveryTest {
    @Test fun readyImDoesNotStartRecovery() = runTest {
        val bridge = HistoryBridge { method, _ ->
            assertEquals("status", method)
            status(ready = true)
        }
        val im = HitImRecovery(bridge, 105_000) { 0 }
        assertEquals("test-account", im.readyAccount())
        assertNull(im.notice)
    }

    @Test fun backgroundRecoveryIsCappedAt45SecondsAndReportsSuccess() = runTest {
        val calls = mutableListOf<String>()
        val bridge = HistoryBridge { method, args ->
            calls += method
            if (method == "status") status(ready = false)
            else {
                assertEquals(45_000L, args.getLong("waitMs"))
                delay(45_000)
                status(ready = true).put("reconnected", true)
            }
        }
        val im = HitImRecovery(bridge, 105_000) { 0 }
        assertEquals("test-account", im.readyAccount())
        assertEquals(listOf("status", HitWire.IM_RECONNECT), calls)
        assertTrue(im.notice.orEmpty().contains("已触发重连并恢复"))
    }

    @Test fun imDropBeforeReadRetriesOnlyOnceWithinRemainingToolBudget() = runTest {
        var attempts = 0
        val bridge = HistoryBridge { method, args ->
            if (method == "status") status(ready = true)
            else {
                attempts++
                assertEquals(13_000L, args.getLong("waitMs"))
                status(ready = true).put("reconnected", true)
            }
        }
        val im = HitImRecovery(bridge, 105_000) { 55_000 }
        im.readyAccount()
        var reads = 0
        val result = im.read {
            if (++reads == 1) throw HitFailure("IM_NOT_READY", "Offline before request")
            "message"
        }
        assertEquals("message", result)
        assertEquals(2, reads)
        val failed = runCatching { im.read { throw HitFailure("IM_NOT_READY", "Offline again") } }.exceptionOrNull() as HitFailure
        assertEquals("IM_NOT_READY", failed.code)
        assertEquals(1, attempts)
    }

    @Test fun changedAccountPreventsResubmittingTheRead() = runTest {
        val bridge = HistoryBridge { method, _ ->
            if (method == "status") status(ready = true)
            else status(ready = true, account = "different-account").put("reconnected", true)
        }
        val im = HitImRecovery(bridge, 105_000) { 0 }
        im.readyAccount()
        var reads = 0
        val failed = runCatching {
            im.read {
                reads++
                throw HitFailure("IM_NOT_READY", "Offline before request")
            }
        }.exceptionOrNull() as HitFailure
        assertEquals("IM_ACCOUNT_CHANGED", failed.code)
        assertEquals(1, reads)
        assertNull(im.notice)
    }

    @Test fun recoveryTimeoutReturnsAnExplicitReason() = runTest {
        val bridge = HistoryBridge { method, _ ->
            if (method == "status") status(ready = false)
            else {
                delay(60_000)
                error("Recovery call should be cancelled first")
            }
        }
        val im = HitImRecovery(bridge, 105_000) { 0 }
        val failed = runCatching { im.readyAccount() }.exceptionOrNull() as HitFailure
        assertEquals("IM_NOT_READY", failed.code)
        assertTrue(failed.message.contains("重连失败"))
        assertNull(im.notice)
    }

    @Test fun exhaustedBudgetAndOtherReadErrorsDoNotTriggerReconnect() = runTest {
        val bridge = HistoryBridge { method, _ ->
            assertEquals("status", method)
            status(ready = false)
        }
        val im = HitImRecovery(bridge, 105_000) { 104_000 }
        val rejected = runCatching {
            im.read { throw HitFailure("IM_NOT_READY", "Offline before request") }
        }.exceptionOrNull() as HitFailure
        assertTrue(rejected.message.contains("剩余时间不足"))
        val io = IOException("read failed after submitting")
        val failure = runCatching { im.read { throw io } }
        assertFalse(failure.isSuccess)
        assertEquals(io, failure.exceptionOrNull())
    }

    private fun status(ready: Boolean, account: String = "test-account") =
        json("ready" to ready, "loggedIn" to true, "account" to account)
}
