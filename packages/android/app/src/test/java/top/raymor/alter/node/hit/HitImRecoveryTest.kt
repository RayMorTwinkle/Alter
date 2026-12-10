package top.raymor.alter.node.hit

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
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
        val im = HitImRecovery(bridge, 105_000, HitImReadiness({ 0 }, backgroundScope))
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
        val im = HitImRecovery(bridge, 105_000, HitImReadiness({ 0 }, backgroundScope))
        assertEquals("test-account", im.readyAccount())
        assertEquals(listOf("status", HitWire.IM_RECONNECT), calls)
        assertTrue(im.notice.orEmpty().contains("已触发重连并恢复"))
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun concurrentToolsShareReconnectAndReuseItsRecentFailure() = runTest {
        var reconnects = 0
        val readiness = HitImReadiness({ testScheduler.currentTime }, backgroundScope)
        val reason = "IM 重连失败：已触发重连，等待 45 秒后仍未就绪"
        val bridge = HistoryBridge { method, _ ->
            if (method == "status") status(ready = false)
            else {
                assertEquals(HitWire.IM_RECONNECT, method)
                reconnects++
                delay(45_000)
                throw HitFailure("IM_NOT_READY", reason)
            }
        }
        suspend fun failedRecovery(): HitFailure {
            val im = HitImRecovery(bridge, testScheduler.currentTime + 105_000, readiness)
            return runCatching { im.readyAccount() }.exceptionOrNull() as HitFailure
        }
        val first = launch { HitImRecovery(bridge, 105_000, readiness).readyAccount() }
        delay(10_000)
        val waiters = List(3) { async { failedRecovery() } }
        delay(1_000)
        first.cancelAndJoin()
        val failures = waiters.awaitAll()
        assertEquals(1, reconnects)
        assertEquals(45_000L, testScheduler.currentTime)
        assertTrue(failures.all { it.code == "IM_NOT_READY" && it.message == reason })

        delay(7_000)
        val recent = failedRecovery()
        assertEquals("IM_NOT_READY", recent.code)
        assertEquals("$reason（上次重连于 7 秒前失败）", recent.message)
        assertEquals(52_000L, testScheduler.currentTime)
        assertEquals(1, reconnects)

        delay(23_000)
        assertEquals(reason, failedRecovery().message)
        assertEquals(2, reconnects)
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
        val im = HitImRecovery(bridge, 105_000, HitImReadiness({ 55_000 }, backgroundScope))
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
        val im = HitImRecovery(bridge, 105_000, HitImReadiness({ 0 }, backgroundScope))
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
        val im = HitImRecovery(bridge, 105_000, HitImReadiness({ 0 }, backgroundScope))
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
        val im = HitImRecovery(bridge, 105_000, HitImReadiness({ 104_000 }, backgroundScope))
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
