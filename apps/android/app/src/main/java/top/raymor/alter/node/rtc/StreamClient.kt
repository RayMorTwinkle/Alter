@file:Suppress("DEPRECATION")

package top.raymor.alter.node.rtc

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import okhttp3.*
import okio.ByteString
import org.json.JSONObject
import top.raymor.alter.node.core.*

internal class StreamClient(context: Context) {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val peer = AudioPeer(context.applicationContext)
    fun mute(value: Boolean) = peer.mute(value)

    suspend fun join(pair: Pairing, action: NoticeAction, connected: () -> Unit) = withContext(Dispatchers.IO) {
        check(action.stream && action.enabled)
        val start = android.os.SystemClock.elapsedRealtime()
        fun mark(stage: String) = android.util.Log.i("AlterCallAudio",
            "client $stage ms=${android.os.SystemClock.elapsedRealtime() - start}")
        val opened = CompletableDeferred<Unit>()
        val messages = Channel<String>(128)
        val signals = Channel<JSONObject>(128)
        val socket = actionHttp.newWebSocket(pair.request(action.path).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                mark("open")
                opened.complete(Unit)
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!messages.trySend(text).isSuccess) messages.close()
            }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) { messages.close() }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                opened.completeExceptionally(t)
                messages.close()
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { messages.close() }
        })
        try {
            val ice = actionHttp.newCall(pair.request(listOf("gateway", "rtc", "ice-servers")).build()).await {
                check(it.isSuccessful)
                JSONObject(it.body!!.string()).getJSONArray("iceServers")
            }
            mark("servers")
            withTimeout(15000) { opened.await() }
            ensureActive()
            check(socket.send(json("type" to "stream.start", "iceServers" to ice).toString()))
            coroutineScope {
                val rtc = launch {
                    peer.run(true, ice, signals, connected = connected) {
                        check(socket.send(json("type" to "rtc.signal", "signal" to it).toString()))
                    }
                }
                try {
                    val first = JSONObject(withTimeout(25000) { messages.receive() })
                    check(first.getString("type") == "stream.ready" && first.string("streamId") != null)
                    mark("ready")
                    useSpeaker {
                        while (isActive) {
                            val frame = JSONObject(messages.receive())
                            when (frame.getString("type")) {
                                "rtc.signal" -> signals.send(frame.getJSONObject("signal"))
                                "stream.ended" -> break
                                else -> error("unexpected_frame")
                            }
                        }
                    }
                } finally { rtc.cancel() }
            }
        } finally {
            socket.close(1000, null)
            messages.cancel()
            signals.cancel()
        }
    }

    private suspend fun useSpeaker(block: suspend () -> Unit) {
        val previous = audio.mode
        val speaker = audio.isSpeakerphoneOn
        var selected = false
        try {
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            if (Build.VERSION.SDK_INT >= 31) {
                val device = audio.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                selected = device != null && audio.setCommunicationDevice(device)
            } else audio.isSpeakerphoneOn = true
            block()
        } finally {
            if (Build.VERSION.SDK_INT >= 31) {
                if (selected) audio.clearCommunicationDevice()
            } else audio.isSpeakerphoneOn = speaker
            if (audio.mode == AudioManager.MODE_IN_COMMUNICATION) audio.mode = previous
        }
    }
}
