package top.raymor.alter.node.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NodeWebOriginTest {
    @Test fun pairingAllowsTlsAndOnlyExactLoopbackHostsForCleartext() {
        assertEquals("https://alter.example.com", origin("wss://alter.example.com"))
        assertEquals("http://127.0.0.1:4390", origin("ws://127.0.0.1:4390"))
        assertEquals("http://localhost:4390", origin("http://LOCALHOST:4390"))
        assertEquals("http://[::1]:4390", origin("http://[::1]:4390"))
        for (remote in listOf("http://alter.example.com", "ws://192.168.1.3:4390", "http://localhost.example.com")) {
            val error = assertThrows(IllegalArgumentException::class.java) { origin(remote) }
            assertTrue(error.message.orEmpty().contains("HTTPS"))
        }
    }

    @Test fun acceptsOnlyThePairedEffectiveOriginInTheMainFrame() {
        val server = "https://alter.test:8443"
        assertEquals(server, nodeWebOrigin("https://ALTER.test:8443/"))
        assertTrue(isNodeWebSource(server, "https://ALTER.test:8443", true))
        assertFalse(isNodeWebSource(server, server, false))
        assertFalse(isNodeWebSource(server, "http://alter.test:8443", true))
        assertFalse(isNodeWebSource(server, "https://alter.test", true))
        assertFalse(isNodeWebSource(server, "https://alter.test:8444", true))
        assertFalse(isNodeWebSource(server, "https://sub.alter.test:8443", true))
        assertFalse(isNodeWebSource(server, "https://alter.test.evil:8443", true))
        assertTrue(isNodeWebSource("https://alter.test", "https://alter.test:443", true))
        assertTrue(isNodeWebSource("http://[::1]:8080", "http://[0:0:0:0:0:0:0:1]:8080/", true))
    }

    @Test fun rejectsOpaqueOriginsAndMalformedAuthorities() {
        val server = "https://alter.test"
        val forbidden = listOf("null", "about:blank", "file:///index", "data:text/html,Alter", "wss://alter.test",
            "https://user@alter.test", "https://@alter.test", "https://alter.test:/", "https://alter.test:65536",
            "https://alter.test/path", "https://alter.test/?query=1", "https://alter.test/#fragment",
            "https://alter.test\\@evil.test")
        forbidden.forEach { assertFalse(it, isNodeWebSource(server, it, true)) }
        assertFalse(isNodeWebSource("not a server", "null", true))
    }
}
