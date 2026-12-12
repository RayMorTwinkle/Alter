package top.raymor.alter.node.phone

import android.telephony.TelephonyManager.*
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class IncomingCallTest {
    private class Fake : CallDevice {
        override var state = CALL_STATE_RINGING
        var next = CALL_STATE_OFFHOOK
        var allowed = true
        var routes = true
        var root = false
        var accepts = 0
        var keys = 0
        var releases = 0
        override var onSpeaker = false
        override fun accept() { accepts++; state = next }
        override fun speaker() { assertEquals(CALL_STATE_OFFHOOK, state); onSpeaker = routes }
        override fun release() { releases++ }
        override fun silence() { if (!allowed) throw SecurityException() }
        override suspend fun volumeKey(stillRinging: suspend () -> Boolean): Boolean {
            if (!root || !stillRinging()) return false
            keys++
            return true
        }
    }
    private val phone = Fake()
    private var updates = 0
    private suspend fun runAction(answer: Boolean) = IncomingCall(phone).run(answer, { true }) { updates++ }

    @Test fun answerConfirmsConnectionAndRoute() = runTest {
        val result = runAction(true)
        assertFalse(result.error)
        assertTrue(result.text.contains("已在手机上接通并开启免提，声音在手机上"))
        assertEquals(1, updates)
        assertTrue(runAction(true).error)
        assertEquals(1, phone.accepts)
    }
    @Test fun ignoredAnswerDoesNotOpenSpeakerOrDismissRing() = runTest {
        phone.next = CALL_STATE_RINGING
        assertTrue(runAction(true).error)
        assertFalse(phone.onSpeaker)
        assertEquals(0, updates)
    }
    @Test fun routeFailureStillDismissesRing() = runTest {
        phone.routes = false
        val result = runAction(true)
        assertTrue(result.error)
        assertTrue(result.text.contains("已在手机上接通"))
        assertEquals(1, updates)
        assertEquals(1, phone.releases)
    }
    @Test fun silenceUsesRootOnlyOnDenial() = runTest {
        assertFalse(runAction(false).error)
        assertEquals(0, phone.keys)
        phone.allowed = false
        assertTrue(runAction(false).error)
        assertEquals(1, updates)
        phone.root = true
        assertFalse(runAction(false).error)
        assertEquals(1, phone.keys)
        assertEquals(2, updates)
        assertEquals(CALL_STATE_RINGING, phone.state)
    }
    @Test fun delayedRootCannotSilenceAnotherCall() = runTest {
        phone.allowed = false
        phone.root = true
        var checks = 0
        assertTrue(IncomingCall(phone).run(false, { ++checks == 1 }) { updates++ }.error)
        assertEquals(0, phone.keys)
        assertEquals(0, updates)
    }
}
