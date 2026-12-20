package top.raymor.alter.node.phone

import android.media.MediaRecorder.AudioSource
import org.junit.Assert.*
import org.junit.Test
import top.raymor.alter.node.core.SettingsText
import java.util.Locale

class AudioAdapterTest {
    private val t508 = AudioDeviceIdentity(33, "T508N", hardware = "OT5", board = "OT5",
        device = "OT5", socVendor = "Spreadtrum", soc = "T157")

    @Test fun verificationIsScopedToTheObservedDeviceAndVersion() {
        val adapter = AudioAdapters.select(t508)
        assertTrue(adapter.verified)
        assertFalse(adapter.isolateMic)
        assertEquals(listOf(CallAudio.Source.DOWNLINK, CallAudio.Source.RX), adapter.rx)
        assertEquals(listOf(TxFormat.VOICE), adapter.tx)
        assertEquals(listOf(AudioSource.VOICE_CALL), adapter.localSources)
        assertFalse(AudioAdapters.select(t508.copy(sdk = 34)).verified)
        assertFalse(AudioAdapters.select(t508.copy(model = "T508N Pro")).verified)
        assertFalse(AudioAdapters.select(t508.copy(soc = "SM8550")).verified)
    }

    @Test fun socBeatsHandsetBrandAndLegacyBuildsUseHardware() {
        for ((device, expected) in listOf(
            AudioDeviceIdentity(33, manufacturer = "Samsung", soc = "SM8550") to "Qualcomm",
            AudioDeviceIdentity(30, hardware = "mt6753", soc = "SM8550") to "MediaTek",
            AudioDeviceIdentity(33, hardware = "exynos9820") to "Exynos",
            AudioDeviceIdentity(34, socVendor = "Samsung", soc = "Google Tensor G3") to "Tensor",
            AudioDeviceIdentity(31, manufacturer = "Google", device = "oriole") to "Tensor",
            AudioDeviceIdentity(30, manufacturer = "Google", hardware = "qcom") to "Qualcomm",
            AudioDeviceIdentity(33, manufacturer = "Samsung") to "Generic",
            AudioDeviceIdentity(29) to "Generic",
            t508.copy(model = "other") to "Unisoc",
        )) {
            val adapter = AudioAdapters.select(device)
            assertEquals(expected, adapter.name)
            assertFalse(adapter.verified)
            assertTrue(adapter.isolateMic)
            val item = adapter.setting(SettingsText(Locale.TAIWAN)).toJson()
            assertEquals(expected, item.getString("titleSmall"))
            assertEquals("此設備未驗證", item.getString("detail"))
            assertEquals("warn", item.getString("state"))
            assertFalse(item.has("control") || item.has("actions"))
        }
    }

    @Test fun tensorPrefersRxAndStereoWithoutChangingTheRecordingFrame() {
        val adapter = AudioAdapters.select(AudioDeviceIdentity(33, hardware = "gs201"))
        assertEquals(CallAudio.Source.RX, adapter.rx.first())
        val frame = byteArrayOf(1, -2, 3, 4)
        assertArrayEquals(byteArrayOf(1, -2, 1, -2, 3, 4, 3, 4), adapter.tx.first().encode(frame))
        assertSame(frame, adapter.tx.last().encode(frame))
    }
}
