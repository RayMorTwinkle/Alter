package top.raymor.alter.node.rtc

import android.content.Context
import android.media.MediaRecorder
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import top.raymor.alter.node.core.*
import java.nio.ByteBuffer
import java.util.concurrent.locks.LockSupport

// With AudioRecord disabled, the SDK repeatedly requests 10 ms of PCM without waiting.
// Keep a monotonic deadline per ADM, and skip missed ticks instead of flooding the encoder.
internal class CaptureClock {
    private var deadline = Long.MIN_VALUE

    fun next(now: Long): Long {
        val tick = maxOf(now, deadline)
        deadline = tick + 10_000_000L
        return tick
    }

    fun awaitTick() {
        val tick = next(System.nanoTime())
        while (true) {
            val remaining = tick - System.nanoTime()
            if (remaining <= 0 || Thread.currentThread().isInterrupted) return
            LockSupport.parkNanos(remaining)
        }
    }
}

internal interface ExternalAudio {
    fun capture(buffer: ByteBuffer)
    fun render(buffer: ByteBuffer, sampleRate: Int, channels: Int, frames: Int)
}

private object WebRtc {
    private var initialized = false
    @Synchronized fun init(context: Context) {
        if (initialized) return
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions
            .builder(context.applicationContext).createInitializationOptions())
        initialized = true
    }
}

internal fun iceServers(items: JSONArray) = items.objects().map { item ->
    val urls = when (val value = item.get("urls")) {
        is String -> listOf(value)
        is JSONArray -> List(value.length()) { value.getString(it) }
        else -> error("invalid_ice")
    }
    PeerConnection.IceServer.builder(urls).setUsername(item.optString("username"))
        .setPassword(item.optString("credential")).createIceServer()
}

private suspend fun sdp(action: (SdpObserver) -> Unit): SessionDescription? {
    val result = CompletableDeferred<SessionDescription?>()
    action(object : SdpObserver {
        override fun onCreateSuccess(value: SessionDescription) { result.complete(value) }
        override fun onSetSuccess() { result.complete(null) }
        override fun onCreateFailure(error: String) { result.completeExceptionally(IllegalStateException("create_sdp")) }
        override fun onSetFailure(error: String) { result.completeExceptionally(IllegalStateException("set_sdp")) }
    })
    return result.await()
}

// All native resource ownership stays on the session coroutine. Never dispose inside a JNI callback.
internal class AudioPeer(private val context: Context, private val external: ExternalAudio? = null) {
    @Volatile private var muted = false
    @Synchronized fun mute(value: Boolean) {
        muted = value
        module?.setMicrophoneMute(value)
    }
    private var module: JavaAudioDeviceModule? = null

    suspend fun run(offerer: Boolean, servers: JSONArray, signals: ReceiveChannel<JSONObject>,
                    ready: suspend () -> Unit = {}, connected: () -> Unit = {},
                    send: suspend (JSONObject) -> Unit) = coroutineScope {
        WebRtc.init(context)
        val outgoing = Channel<JSONObject>(64)
        val established = CompletableDeferred<Unit>()
        val failure = CompletableDeferred<Unit>()
        fun fail() { failure.complete(Unit) }
        fun emit(value: JSONObject) { if (!outgoing.trySend(value).isSuccess) fail() }
        val observer = object : PeerConnection.Observer {
            override fun onIceCandidate(c: IceCandidate) = emit(json("type" to "candidate",
                "candidate" to json("candidate" to c.sdp, "sdpMid" to (c.sdpMid ?: JSONObject.NULL),
                    "sdpMLineIndex" to c.sdpMLineIndex)))
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
                if (state == PeerConnection.IceGatheringState.COMPLETE)
                    emit(json("type" to "candidate", "candidate" to JSONObject.NULL))
            }
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
                if (state == PeerConnection.IceConnectionState.FAILED) fail()
            }
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                when (state) {
                    PeerConnection.PeerConnectionState.CONNECTED -> established.complete(Unit)
                    PeerConnection.PeerConnectionState.FAILED -> fail()
                    else -> Unit
                }
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) {}
            override fun onSignalingChange(state: PeerConnection.SignalingState) {}
            override fun onAddStream(stream: MediaStream) {}
            override fun onRemoveStream(stream: MediaStream) {}
            override fun onDataChannel(channel: DataChannel) {}
            override fun onRenegotiationNeeded() {}
        }
        val adm = JavaAudioDeviceModule.builder(context.applicationContext)
            .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(message: String) = fail()
                override fun onWebRtcAudioRecordStartError(code: JavaAudioDeviceModule.AudioRecordStartErrorCode, message: String) = fail()
                override fun onWebRtcAudioRecordError(message: String) = fail()
            })
            .setAudioTrackErrorCallback(object : JavaAudioDeviceModule.AudioTrackErrorCallback {
                override fun onWebRtcAudioTrackInitError(message: String) = fail()
                override fun onWebRtcAudioTrackStartError(code: JavaAudioDeviceModule.AudioTrackStartErrorCode, message: String) = fail()
                override fun onWebRtcAudioTrackError(message: String) = fail()
            })
            .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
            .setUseStereoInput(false).setUseStereoOutput(false)
            .setUseHardwareAcousticEchoCanceler(external == null && JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported())
            .apply {
                if (external != null) {
                    setUseHardwareNoiseSuppressor(false)
                    setInputSampleRate(8000)
                    val clock = CaptureClock()
                    setAudioBufferCallback { buffer, _, channels, rate, _, time ->
                        clock.awaitTick()
                        buffer.clear()
                        if (channels == 1 && rate == 8000 && buffer.remaining() == 160) external.capture(buffer)
                        else fail()
                        while (buffer.hasRemaining()) buffer.put(0)
                        buffer.rewind()
                        time
                    }
                }
            }.createAudioDeviceModule()
        var factory: PeerConnectionFactory? = null
        var pc: PeerConnection? = null
        var source: AudioSource? = null
        var local: AudioTrack? = null
        try {
            if (external != null) {
                adm.setAudioRecordEnabled(false)
                adm.setSpeakerMute(true)
            }
            synchronized(this@AudioPeer) { module = adm; adm.setMicrophoneMute(muted) }
            factory = PeerConnectionFactory.builder().setAudioDeviceModule(adm).createPeerConnectionFactory()
            val config = PeerConnection.RTCConfiguration(iceServers(servers)).apply {
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            }
            val peer = checkNotNull(factory.createPeerConnection(config, observer))
            pc = peer
            source = factory.createAudioSource(MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", (external == null).toString()))
                if (external != null) for (key in listOf("googAutoGainControl", "googNoiseSuppression", "googHighpassFilter"))
                    mandatory.add(MediaConstraints.KeyValuePair(key, "false"))
            })
            local = factory.createAudioTrack("audio", source)
            peer.addTrack(local, listOf("alter"))
            val opus = factory.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO)
                .codecs.filter { it.name.equals("opus", true) }
            check(opus.isNotEmpty())
            peer.transceivers.single().setCodecPreferences(opus).throwError()
            coroutineScope {
                launch { failure.await(); error("rtc_failed") }
                launch {
                    if (withTimeoutOrNull(30000) { established.await() } == null) error("ice_timeout")
                    connected()
                }
                suspend fun publish(offer: Boolean) {
                    val description = checkNotNull(sdp {
                        if (offer) peer.createOffer(it, MediaConstraints()) else peer.createAnswer(it, MediaConstraints())
                    })
                    sdp { peer.setLocalDescription(it, description) }
                    send(json("type" to description.type.canonicalForm(), "sdp" to description.description))
                    launch { for (candidate in outgoing) send(candidate) }
                }
                ready()
                if (offerer) publish(true)
                val pending = mutableListOf<IceCandidate>()
                var remote = false
                while (isActive) {
                    val signal = signals.receive()
                    when (val type = signal.getString("type")) {
                        "candidate" -> {
                            if (signal.get("candidate") == JSONObject.NULL) continue
                            val c = signal.getJSONObject("candidate")
                            val candidate = IceCandidate(c.string("sdpMid"), c.optInt("sdpMLineIndex", 0), c.getString("candidate"))
                            if (remote) check(peer.addIceCandidate(candidate))
                            else { check(pending.size < 128); pending.add(candidate) }
                        }
                        "offer", "answer" -> {
                            check(!remote && (type == "answer") == offerer)
                            val desc = SessionDescription(SessionDescription.Type.fromCanonicalForm(type), signal.getString("sdp"))
                            sdp { peer.setRemoteDescription(it, desc) }
                            remote = true
                            if (external != null) {
                                val track = peer.receivers.single().track() as AudioTrack
                                track.addSink { buffer, bits, rate, channels, frames, _ ->
                                    if (bits == 16) external.render(buffer, rate, channels, frames) else fail()
                                }
                            }
                            if (!offerer) publish(false)
                            for (candidate in pending) check(peer.addIceCandidate(candidate))
                            pending.clear()
                        }
                        else -> error("invalid_signal")
                    }
                }
            }
        } finally {
            synchronized(this@AudioPeer) { module = null }
            pc?.dispose()
            local?.dispose()
            source?.dispose()
            factory?.dispose()
            adm.release()
            outgoing.cancel()
        }
    }
}
