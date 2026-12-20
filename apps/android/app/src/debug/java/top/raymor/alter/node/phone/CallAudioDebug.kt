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
                val device = CallAudio(app)
                Log.i(TAG, "adapter=${device.adapter.name} verified=${device.adapter.verified}")
                device.exclusive { rtcLoop(app) }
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
    for (source in device.adapter.rx) test(source.name) { device.recorder(source).release() }
    for (format in device.adapter.tx) test("Telephony Tx $format") { device.track(format).release() }
}

private class Finished : RuntimeException()

private suspend fun loopback(app: Context, device: CallAudio) {
    val input = Channel<ByteArray>(100)
    val tone = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN)
    repeat(SIZE / 2) { tone.putShort((4000 * sin(2 * PI * 1000 * it / RATE)).toInt().toShort()) }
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
    val start = elapsedRealtime()
    val hostReady = CompletableDeferred<Unit>()
    val clientReady = CompletableDeferred<Unit>()
    fun peer(offer: Boolean, audio: CallPcm) = launch {
        AudioPeer(app, audio).run(offer, JSONArray(), if (offer) toClient else toHost, connected = {
            Log.i(TAG, "RTC offerer=$offer connectedMs=${elapsedRealtime() - start}")
            (if (offer) clientReady else hostReady).complete(Unit)
        }) {
            (if (offer) toHost else toClient).send(JSONObject(it.toString()))
        }
    }

    suspend fun transmit(source: CallPcm, receiver: CallPcm, hz: Int, stall: Boolean) = coroutineScope {
        val tone = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN)
        repeat(SIZE / 2) { tone.putShort((6000 * sin(2 * PI * hz * it / RATE)).toInt().toShort()) }
        val onset = elapsedRealtime()
        val producer = launch(start = CoroutineStart.UNDISPATCHED) {
            val random = kotlin.random.Random(hz)
            var index = 0
            while (isActive) {
                val jitter = if (stall && index % 50 == 25) 55 else random.nextInt(-8, 9)
                delay(onset + 20L * index++ + jitter - elapsedRealtime())
                source.enqueue(tone.array())
            }
        }
        try {
            var first = !stall
            var gaps = 0
            var jumps = 0
            var weak = 0
            var previous: Double? = null
            var underruns = 0L
            var drops = 0L
            var txDrops = 0L
            val samples = RATE / 100
            val step = 2 * PI * hz / RATE
            val sine = DoubleArray(samples) { sin(step * it) }
            val cosine = DoubleArray(samples) { kotlin.math.cos(step * it) }
            repeat(1100) { window ->
                val frame = ByteBuffer.wrap(receiver.playback.receive()).order(ByteOrder.LITTLE_ENDIAN)
                var energy = 0.0
                var x = 0.0
                var y = 0.0
                repeat(samples) {
                    val value = frame.short.toDouble()
                    energy += value * value
                    x += value * sine[it]
                    y += value * cosine[it]
                }
                val audible = kotlin.math.hypot(x, y) * 2 / samples > 1000
                if (first && audible) {
                    first = false
                    Log.i(TAG, "RTC hz=$hz firstToneMs=${elapsedRealtime() - onset}")
                }
                // Ignore setup silence and sink overflow before the consumer starts.
                if (window == 99) {
                    underruns = source.underruns.get()
                    drops = source.drops.get()
                    txDrops = receiver.txDrops.get()
                }
                if (window >= 100) {
                    if (energy < samples * 300.0 * 300) gaps++
                    if (!audible) weak++
                    // Compare adjacent strong windows with the expected phase advance.
                    // A whole cycle slip is invisible here, so also report queue losses.
                    val phase = kotlin.math.atan2(y, x)
                    previous?.let {
                        if (audible && kotlin.math.cos(phase - it - step * samples) < 0.5) jumps++
                    }
                    previous = if (audible) phase else null
                }
            }
            Log.i(TAG, "RTC hz=$hz stall=$stall windows=1000 gaps=$gaps weak=$weak jumps=$jumps " +
                "underruns=${source.underruns.get() - underruns} drops=${source.drops.get() - drops} " +
                "txDrops=${receiver.txDrops.get() - txDrops}")
        } finally { producer.cancel() }
    }

    val peers = listOf(peer(false, host), peer(true, client))
    try {
        withTimeout(40000) {
            hostReady.await()
            clientReady.await()
            delay(500) // Drain setup silence before starting both producers.
            for (probe in listOf(host, client)) while (probe.playback.tryReceive().isSuccess) Unit
            for (stall in listOf(false, true)) coroutineScope {
                launch { transmit(host, client, 950, stall) }
                launch { transmit(client, host, 550, stall) }
            }
        }
    } finally {
        Log.i(TAG, "RTC totals host ${host.counts()} client ${client.counts()}")
        peers.forEach { it.cancel() }
    }
}
