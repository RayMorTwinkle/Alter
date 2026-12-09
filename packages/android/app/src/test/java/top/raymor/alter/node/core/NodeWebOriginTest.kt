package top.raymor.alter.node.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NodeWebOriginTest {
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
