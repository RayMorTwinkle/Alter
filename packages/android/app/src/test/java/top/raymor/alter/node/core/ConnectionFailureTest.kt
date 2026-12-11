package top.raymor.alter.node.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import top.raymor.alter.node.ui.connectionCopy
import top.raymor.alter.node.ui.connectionLabel
import top.raymor.alter.node.ui.strings
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.Locale

class ConnectionFailureTest {
    @Test fun brainCloseCarriesLocationAndLastSeenAndSurvivesMissingMetadata() {
        val reason = """{"location":"local","name":"工作 Mac","platform":"darwin","lastSeenAt":1760000000000}"""
        val failure = requireNotNull(NodeProtocol.brainClose(4410, reason))
        assertEquals(ConnectionIssue.BrainOffline, failure.issue)
        assertEquals(BrainLink("local", "工作 Mac", "darwin", 1760000000000), failure.brain)
        assertFalse(failure.permanent)
        assertEquals(ConnectionIssue.BrainOffline, NodeProtocol.brainClose(4410, "malformed")?.issue)
        assertNull(NodeProtocol.brainClose(1008, reason))
    }

    @Test fun distinguishesNetworkHttpAuthVersionAndOtherFailures() {
        for (error in listOf(UnknownHostException(), SocketTimeoutException(), ConnectException())) {
            assertEquals(ConnectionIssue.HubUnreachable, nodeFailure(null, error).issue)
        }
        for (status in listOf(401, 403)) {
            val failure = nodeFailure(status, Exception())
            assertEquals(ConnectionIssue.PairingRejected, failure.issue)
            assertTrue(failure.permanent)
            assertTrue(failure.reason.hans.contains("HTTP $status"))
        }
        val protocol = nodeFailure(426, Exception(), """{"code":"PROTOCOL_VERSION_MISMATCH","upgrade":"node"}""")
        assertEquals(ConnectionIssue.ProtocolMismatch, protocol.issue)
        assertTrue(protocol.reason.hant.contains("升級節點"))
        assertEquals(ConnectionIssue.Other, nodeFailure(502, Exception()).issue)
        assertEquals(ConnectionIssue.Other, nodeFailure(null, ConnectException(), established = true).issue)
    }

    @Test fun usesLocalePreferenceAndKeepsBrainOfflineVisibleWhileRetrying() {
        val state = NodeState(connection = Connection.Connecting, connectionIssue = ConnectionIssue.BrainOffline,
            brain = BrainLink("local", "工作 Mac", "darwin", null))
        val hant = strings(Locale.CHINA, "hant")
        val hans = strings(Locale.TAIWAN, "hans")
        assertEquals("Brain 離線", hant.connectionLabel(state.connection, state.connectionIssue))
        assertEquals("Brain 离线", hans.connectionLabel(state.connection, state.connectionIssue))
        assertTrue(hant.connectionCopy(state, "HTTP 503").lead.contains("工作 Mac"))
        assertTrue(hans.connectionCopy(state.copy(brain = BrainLink("cloud", null, null, null)), null).lead.contains("云端 Brain"))
    }

    @Test fun recordsBrainAndDeviceOutagesSeparatelyWithoutChangingTotalDowntime() {
        val outages = mutableListOf<RecordedOutage>()
        val brain = NodeMessage("Brain 离线", "Brain 離線")
        val hub = NodeMessage("无法连接 Hub", "無法連接 Hub")
        outages.recordOutage(false, brain, ConnectionIssue.BrainOffline, 1000)
        outages.recordOutage(false, null, null, 2000) // retrying
        outages.recordOutage(false, hub, ConnectionIssue.HubUnreachable, 3000)
        outages.recordOutage(true, null, null, 6000)
        assertEquals(listOf(RecordedOutage(1000, 3000, brain, ConnectionIssue.BrainOffline),
            RecordedOutage(3000, 6000, hub, ConnectionIssue.HubUnreachable)), outages)
        assertEquals(5000L, outages.sumOf { requireNotNull(it.to) - it.from })
    }
}
