package top.raymor.alter.node.phone

import android.media.MediaRecorder.AudioSource
import android.os.Build
import top.raymor.alter.node.core.SettingItem
import top.raymor.alter.node.core.SettingsText
import top.raymor.alter.node.phone.CallAudio.Source.*

internal data class AudioDeviceIdentity(
    val sdk: Int, val model: String = "", val manufacturer: String = "",
    val hardware: String = "", val board: String = "", val device: String = "",
    val socVendor: String = "", val soc: String = "",
)

// Sources and device limitations per family: docs/adr/0051-phone-audio-adapters.md.
// gsm2sip DeviceProfile.kt: some incall_music ports accept only stereo media tracks.
internal enum class TxFormat {
    VOICE, MEDIA_STEREO;

    fun encode(mono: ByteArray): ByteArray {
        if (this == VOICE) return mono
        require(mono.size % 2 == 0)
        return ByteArray(mono.size * 2).also { stereo ->
            for (i in mono.indices step 2) {
                stereo[2*i] = mono[i]
                stereo[2*i+1] = mono[i+1]
                stereo[2*i+2] = mono[i]
                stereo[2*i+3] = mono[i+1]
            }
        }
    }
}

internal data class AudioAdapter(
    val name: String,
    val verified: Boolean = false,
    val rx: List<CallAudio.Source> = listOf(DOWNLINK, RX),
    val tx: List<TxFormat> = listOf(TxFormat.VOICE),
    val isolateMic: Boolean = true,
) {
    // BCR README: VOICE_CALL is the local mix. Never feed this mix to the peer.
    val localSources = if (verified) listOf(AudioSource.VOICE_CALL)
        else listOf(AudioSource.VOICE_CALL, AudioSource.VOICE_DOWNLINK)

    fun setting(text: SettingsText) = SettingItem("phone.audioAdapter",
        text.text("通话音频适配器", "通話音訊適配器"), titleSmall = name,
        detail = if (verified) text.text("已验证远程接听", "已驗證遠端接聽")
            else text.text("此设备未验证", "此設備未驗證"),
        state = if (verified) "ok" else "warn")
}

internal object AudioAdapters {
    val current by lazy {
        val sdk = Build.VERSION.SDK_INT
        select(AudioDeviceIdentity(sdk, Build.MODEL.orEmpty(), Build.MANUFACTURER.orEmpty(),
            Build.HARDWARE.orEmpty(), Build.BOARD.orEmpty(), Build.DEVICE.orEmpty(),
            if (sdk >= 31) Build.SOC_MANUFACTURER.orEmpty() else "",
            if (sdk >= 31) Build.SOC_MODEL.orEmpty() else ""))
    }

    private val mediaFirst = listOf(TxFormat.MEDIA_STEREO, TxFormat.VOICE)
    private val voiceFirst = mediaFirst.reversed()
    private val qualcomm = AudioAdapter("Qualcomm", tx = mediaFirst)
    private val mediatek = AudioAdapter("MediaTek", tx = voiceFirst)
    private val exynos = AudioAdapter("Exynos", tx = voiceFirst)
    private val tensor = AudioAdapter("Tensor", rx = listOf(RX, DOWNLINK), tx = mediaFirst)
    private val unisoc = AudioAdapter("Unisoc")
    private val generic = AudioAdapter("Generic")

    private fun platform(value: String): AudioAdapter? = when {
        value.contains("tensor") || value in setOf("gs101", "gs201", "zuma", "zumapro", "laguna") -> tensor
        value.contains("qualcomm") || value.contains("snapdragon") ||
            Regex("^(qcom|msm[0-9]|sdm[0-9]|sm[0-9]{4}|apq[0-9]|qcs[0-9])").containsMatchIn(value) ||
            value in setOf("lahaina", "kona", "taro", "kalama", "pineapple", "sun") -> qualcomm
        value.contains("mediatek") || value.contains("dimensity") ||
            Regex("^mt(k|[0-9]{4})").containsMatchIn(value) -> mediatek
        value.contains("exynos") || value.startsWith("s5e") || value.startsWith("universal98") -> exynos
        value.contains("unisoc") || value.contains("spreadtrum") ||
            Regex("^(ums[0-9]|sprd|sc98)").containsMatchIn(value) -> unisoc
        else -> null
    }

    fun select(d: AudioDeviceIdentity): AudioAdapter {
        val soc = if (d.sdk >= 31) platform(d.soc.lowercase()) ?: platform(d.socVendor.lowercase()) else null
        val found = soc ?: listOf(d.hardware, d.board, d.device).firstNotNullOfOrNull { platform(it.lowercase()) }
            ?: if (d.manufacturer.equals("Google", true) && d.device.lowercase() in
                setOf("oriole", "raven", "bluejay", "panther", "cheetah", "lynx", "husky", "shiba")) tensor else generic
        return if (found == unisoc && d.sdk == 33 && d.model.equals("T508N", true))
            unisoc.copy(verified = true, isolateMic = false) else found
    }
}
