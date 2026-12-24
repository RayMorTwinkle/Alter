package top.raymor.alter.node.ui

import android.webkit.PermissionRequest
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebMicrophoneTest {
    private val server = "https://alter.test"
    private val audio = PermissionRequest.RESOURCE_AUDIO_CAPTURE

    @Test fun acceptsOnlyCurrentOrigin() {
        assertTrue(allowsWebMicrophone(server, "https://ALTER.test:443/", arrayOf(audio)))
        for (source in listOf("https://alter.test.evil", "http://alter.test", "https://alter.test:8080",
            "https://other.test", "null", "file:///")) {
            assertFalse(source, allowsWebMicrophone(server, source, arrayOf(audio)))
        }
        assertFalse(allowsWebMicrophone("invalid", "null", arrayOf(audio)))
    }

    @Test fun rejectsMixedEmptyAndUnknownResources() {
        val video = PermissionRequest.RESOURCE_VIDEO_CAPTURE
        for (resources in listOf(emptyArray(), arrayOf(video), arrayOf(audio, video), arrayOf("unknown"))) {
            assertFalse(allowsWebMicrophone(server, server, resources))
        }
    }
}
