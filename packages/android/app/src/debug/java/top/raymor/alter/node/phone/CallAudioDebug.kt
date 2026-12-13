package top.raymor.alter.node.phone

import android.content.Context
import android.content.Intent
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.util.Log
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import top.raymor.alter.node.core.PhonePcm
import top.raymor.alter.node.phone.CallAudio.Companion.TAG
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.sin

internal fun debugCallAudio(app: Context, scope: CoroutineScope, intent: Intent?) {
    val loop = when (intent?.action) {
        "${app.packageName}.DEBUG_CALL_AUDIO" -> false
        "${app.packageName}.DEBUG_CALL_AUDIO_LOOP" -> true
        else -> return
    }
    scope.launch(Dispatchers.IO) {
        val device = CallAudio(app)
        try {
            if (loop) loopback(app, device) else device.exclusive { probe(app, device) }
        } catch (e: Exception) {
            Log.w(TAG, if (e is CallAudio.Failure) e.message!! else e.javaClass.simpleName)
        }
    }
}

private fun probe(app: Context, device: CallAudio) {
    for (name in CallAudio.permissions) Log.i(TAG, "$name=${PhonePermissions.has(app, "android.permission.$name")}")
    val audio = app.getSystemService(AudioManager::class.java)
    for (d in audio.getDevices(AudioManager.GET_DEVICES_ALL)) {
        val type = if (d.type == AudioDeviceInfo.TYPE_TELEPHONY) "TYPE_TELEPHONY" else d.type.toString()
        Log.i(TAG, "id=${d.id} input=${d.isSource} output=${d.isSink} type=$type rates=${d.sampleRates.contentToString()}")
    }
    fun test(label: String, block: () -> Unit) {
        val result = runCatching(block).exceptionOrNull()
        Log.i(TAG, "$label init=${result?.javaClass?.simpleName ?: "ok"}")
    }
    for (source in CallAudio.Source.entries) test(source.name) { device.recorder(source).release() }
    test("Telephony Tx preferred") { device.track().release() }
}

private class Finished : RuntimeException()

private suspend fun loopback(app: Context, device: CallAudio) {
    val input = Channel<ByteArray>(100)
    val tone = ByteBuffer.allocate(PhonePcm.PCM).order(ByteOrder.LITTLE_ENDIAN)
    repeat(PhonePcm.PCM / 2) { tone.putShort((4000 * sin(2 * PI * it / 8)).toInt().toShort()) }
    repeat(100) { input.trySend(tone.array()) }
    val file = File(app.filesDir, "call-downlink.pcm")
    val data = ByteBuffer.allocate(250 * PhonePcm.PCM)
    try {
        device.run(false, input, { Log.i(TAG, "Tx routed, injecting 1kHz") }) {
            data.put(it)
            if (!data.hasRemaining()) throw Finished()
        }
    } catch (_: Finished) {
        file.writeBytes(data.array())
        Log.i(TAG, "saved ${file.name} bytes=${file.length()} toneQueued=${input.tryReceive().isSuccess}")
    }
}
