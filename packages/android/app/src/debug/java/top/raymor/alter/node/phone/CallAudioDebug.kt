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
import top.raymor.alter.node.rtc.ExternalAudio
import android.os.SystemClock.elapsedRealtime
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

// Observe the real adapter at both JNI boundaries. Count callbacks, not bytes or RTP packets.
private class Probe : ExternalAudio {
    val pcm = CallPcm()
    @Volatile var captured = 0
    @Volatile var filled = 0
    @Volatile var rendered = 0
    @Volatile var rate = 0

    override fun capture(buffer: ByteBuffer) {
        pcm.capture(buffer)
        captured++
        if (!buffer.hasRemaining()) filled++
    }

    override fun render(buffer: ByteBuffer, sampleRate: Int, channels: Int, frames: Int) {
        rate = sampleRate
        rendered++
        pcm.render(buffer, sampleRate, channels, frames)
    }

    fun counts() = "capture=$captured filled=$filled sink=$rendered rate=$rate"
}

// No phone, microphone, TURN, or files. Cross-wire the production signaling and PCM adapters.
private suspend fun rtcLoop(app: Context) = coroutineScope {
    val toHost = Channel<JSONObject>(64)
    val toClient = Channel<JSONObject>(64)
    val host = Probe()
    val client = Probe()
    val start = elapsedRealtime()
    val hostReady = CompletableDeferred<Unit>()
    val clientReady = CompletableDeferred<Unit>()
    fun peer(offer: Boolean, audio: Probe) = launch {
        AudioPeer(app, audio).run(offer, JSONArray(), if (offer) toClient else toHost, connected = {
            Log.i(TAG, "RTC offerer=$offer connectedMs=${elapsedRealtime() - start}")
            (if (offer) clientReady else hostReady).complete(Unit)
        }) {
            (if (offer) toHost else toClient).send(JSONObject(it.toString()))
        }
    }

    suspend fun transmit(source: Probe, receiver: Probe, hz: Int) = coroutineScope {
        val tone = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN)
        repeat(SIZE / 2) { tone.putShort((6000 * sin(2 * PI * hz * it / 8000)).toInt().toShort()) }
        val before = source.captured
        val onset = elapsedRealtime()
        val producer = launch(start = CoroutineStart.UNDISPATCHED) {
            var next = onset
            while (isActive) {
                source.pcm.enqueue(tone.array())
                next += 20
                delay(maxOf(1, next - elapsedRealtime()))
            }
        }
        try {
            var good = 0
            var latency = -1L
            repeat(150) {
                val frame = ByteBuffer.wrap(receiver.pcm.playback.receive()).order(ByteOrder.LITTLE_ENDIAN)
                var x = 0.0
                var y = 0.0
                repeat(SIZE / 2) {
                    val phase = 2 * PI * hz * it / 8000
                    val sample = frame.short
                    x += sample * sin(phase)
                    y += sample * kotlin.math.cos(phase)
                }
                if (kotlin.math.hypot(x, y) / (SIZE / 4) > 1000) {
                    if (good == 0) latency = elapsedRealtime() - onset
                    good++
                }
            }
            val elapsed = elapsedRealtime() - onset
            Log.i(TAG, "RTC hz=$hz good=$good/150 onsetMs=$latency windowMs=$elapsed captureHz=${(source.captured - before) * 1000L / elapsed}")
        } finally { producer.cancel() }
    }

    val peers = listOf(peer(false, host), peer(true, client))
    try {
        withTimeout(15000) {
            hostReady.await()
            clientReady.await()
            delay(500) // Establish silence before timing each burst. Remove queued pre-burst frames.
            for (probe in listOf(host, client)) while (probe.pcm.playback.tryReceive().isSuccess) Unit
            launch { transmit(host, client, 1000) }
            launch { transmit(client, host, 500) }
        }
    } finally {
        Log.i(TAG, "RTC host ${host.counts()} client ${client.counts()}")
        peers.forEach { it.cancel() }
    }
}
