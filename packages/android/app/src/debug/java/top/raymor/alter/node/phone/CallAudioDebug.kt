package top.raymor.alter.node.phone

import android.content.Context
import android.content.Intent
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.util.Log
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import top.raymor.alter.node.phone.CallAudio.Companion.TAG
import org.json.JSONArray
import org.json.JSONObject
import top.raymor.alter.node.rtc.AudioPeer
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.sin

internal fun debugCallAudio(app: Context, scope: CoroutineScope, intent: Intent?) {
    if (intent?.action == "${app.packageName}.DEBUG_RTC_LOOP") {
        scope.launch(Dispatchers.IO) {
            try {
                CallAudio(app).exclusive { rtcLoop(app) }
            } catch (e: Exception) {
                Log.e(TAG, "RTC failed ${e.javaClass.simpleName} ${e.stackTrace.firstOrNull()}")
            }
        }
        return
    }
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
    val tone = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN)
    repeat(SIZE / 2) { tone.putShort((4000 * sin(2 * PI * it / 8)).toInt().toShort()) }
    repeat(100) { input.trySend(tone.array()) }
    val file = File(app.filesDir, "call-downlink.pcm")
    val data = ByteBuffer.allocate(250 * SIZE)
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

// No phone, microphone, TURN, or files. Cross-wire the production signaling and PCM adapters.
private suspend fun rtcLoop(app: Context) = coroutineScope {
    val toHost = Channel<JSONObject>(64)
    val toClient = Channel<JSONObject>(64)
    val host = CallPcm()
    val client = CallPcm()
    val start = android.os.SystemClock.elapsedRealtime()
    fun peer(offer: Boolean, audio: CallPcm) = launch {
        AudioPeer(app, audio).run(offer, JSONArray(), if (offer) toClient else toHost, connected = {
            Log.i(TAG, "RTC offerer=$offer connectedMs=${android.os.SystemClock.elapsedRealtime() - start}")
        }) {
            (if (offer) toHost else toClient).send(JSONObject(it.toString()))
        }
    }
    fun tone(audio: CallPcm, hz: Int) = launch {
        val frame = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN)
        repeat(SIZE / 2) { frame.putShort((6000 * sin(2 * PI * hz * it / 8000)).toInt().toShort()) }
        while (isActive) { audio.enqueue(frame.array()); delay(20) }
    }
    fun measure(audio: CallPcm, hz: Int) = async {
        var good = 0
        repeat(150) {
            val frame = ByteBuffer.wrap(audio.playback.receive()).order(ByteOrder.LITTLE_ENDIAN)
            var x = 0.0
            var y = 0.0
            repeat(SIZE / 2) {
                val phase = 2 * PI * hz * it / 8000
                val sample = frame.short
                x += sample * sin(phase)
                y += sample * kotlin.math.cos(phase)
            }
            if (kotlin.math.hypot(x, y) / (SIZE / 4) > 1000) good++
        }
        good
    }
    val jobs = listOf(peer(false, host), peer(true, client), tone(host, 1000), tone(client, 500))
    val a = measure(host, 500)
    val b = measure(client, 1000)
    try {
        withTimeout(15000) {
            Log.i(TAG, "RTC host500=${a.await()}/150 client1000=${b.await()}/150")
        }
    } finally {
        jobs.forEach { it.cancel() }
        a.cancel()
        b.cancel()
    }
}
