@file:Suppress("DEPRECATION")

package top.raymor.alter.node.phone

import android.content.Context
import android.media.*
import android.os.Build
import android.os.SystemClock.elapsedRealtime
import android.telephony.TelephonyManager.CALL_STATE_OFFHOOK
import android.telephony.TelephonyManager.CALL_STATE_RINGING
import android.util.Log
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.sync.Mutex
import java.io.File
import java.util.concurrent.atomic.AtomicLong

internal class CallAudio(val app: Context, private val releaseSpeaker: () -> Unit = {}, val recording: CallRecording? = null) {
    companion object {
        const val TAG = "AlterCallAudio"
        private val hardware = Mutex()
        private val required = listOf("CAPTURE_AUDIO_OUTPUT", "MODIFY_PHONE_STATE", "RECORD_AUDIO",
            "READ_PHONE_STATE", "MODIFY_AUDIO_SETTINGS")
        val permissions = required + listOf("MODIFY_AUDIO_ROUTING", "ANSWER_PHONE_CALLS")
    }
    class Failure(reason: String) : Exception(reason)
    val adapter = AudioAdapters.current
    private val audio = app.getSystemService(AudioManager::class.java)
    private val call = AndroidCallDevice(app)
    enum class Source(val value: Int) {
        DOWNLINK(MediaRecorder.AudioSource.VOICE_DOWNLINK),
        RX(MediaRecorder.AudioSource.DEFAULT)
    }

    suspend fun exclusive(block: suspend () -> Unit) {
        if (!hardware.tryLock()) throw Failure("busy")
        try { block() } finally { hardware.unlock() }
    }

    fun telephony(direction: Int) = audio.getDevices(direction)
        .firstOrNull { it.type == AudioDeviceInfo.TYPE_TELEPHONY }

    fun recorder(source: Source): AudioRecord {
        val channel = AudioFormat.CHANNEL_IN_MONO
        val format = AudioFormat.ENCODING_PCM_16BIT
        val min = AudioRecord.getMinBufferSize(RATE, channel, format)
        val record = AudioRecord(source.value, RATE, channel, format, maxOf(min, SIZE * 5))
        try {
            check(record.state == AudioRecord.STATE_INITIALIZED)
            if (source == Source.RX) {
                val rx = telephony(AudioManager.GET_DEVICES_INPUTS) ?: throw Failure("rx_missing")
                check(record.setPreferredDevice(rx))
            }
            return record
        } catch (e: Exception) {
            record.release()
            throw e
        }
    }

    fun track(formatTx: TxFormat): AudioTrack {
        val tx = telephony(AudioManager.GET_DEVICES_OUTPUTS) ?: throw Failure("tx_missing")
        val stereo = formatTx == TxFormat.MEDIA_STEREO
        val channel = if (stereo) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO
        val usage = if (stereo) AudioAttributes.USAGE_MEDIA else AudioAttributes.USAGE_VOICE_COMMUNICATION
        val format = AudioFormat.ENCODING_PCM_16BIT
        val output = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(usage)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(RATE).setChannelMask(channel).setEncoding(format).build())
            .setBufferSizeInBytes(maxOf(SIZE * (if (stereo) 8 else 4), AudioTrack.getMinBufferSize(RATE, channel, format)))
            .setTransferMode(AudioTrack.MODE_STREAM).build()
        try {
            if (output.state != AudioTrack.STATE_INITIALIZED || !output.setPreferredDevice(tx))
                throw Failure("tx_preference_failed")
            return output
        } catch (e: Exception) {
            output.release()
            throw e
        }
    }

    // Probe only with silence. Release a rejected track before trying another policy port.
    private suspend fun routedTrack(): Pair<AudioTrack, TxFormat> {
        for (format in adapter.tx) {
            var candidate: AudioTrack? = null
            try {
                requireCall()
                val output = track(format)
                candidate = output
                output.play()
                val silence = format.encode(ByteArray(SIZE))
                withTimeoutOrNull(1200) {
                    do {
                        write(output, silence)
                        delay(20)
                    } while (output.routedDevice?.type != AudioDeviceInfo.TYPE_TELEPHONY)
                } ?: throw Failure("tx_not_routed")
                Log.i(TAG, "adapter=${adapter.name} tx=$format")
                candidate = null
                return output to format
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (format == adapter.tx.last() || e.message == "call_ended") throw e
                Log.w(TAG, "$format rejected: ${e.javaClass.simpleName}")
            } finally { candidate?.release() }
        }
        throw Failure("tx_missing")
    }

    private suspend fun capture(): Pair<AudioRecord, Source> {
        for (source in adapter.rx) {
            val record = try { recorder(source) } catch (e: Exception) {
                Log.w(TAG, "$source init: ${e.javaClass.simpleName}")
                continue
            }
            var keep = false
            try {
                record.startRecording()
                check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING)
                val probe = ByteArray(SIZE)
                withTimeoutOrNull(900) {
                    while (true) {
                        val n = record.read(probe, 0, SIZE, AudioRecord.READ_NON_BLOCKING)
                        check(n >= 0)
                        if (n > 0 && record.activeRecordingConfiguration?.isClientSilenced != true &&
                            (source != Source.RX || record.routedDevice?.type == AudioDeviceInfo.TYPE_TELEPHONY)) {
                            keep = true
                            break
                        }
                        delay(10)
                    }
                }
                if (keep) {
                    Log.i(TAG, "capture=$source")
                    return record to source
                }
                Log.w(TAG, "$source no usable capture")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "$source start: ${e.javaClass.simpleName}")
            } finally {
                if (!keep) record.release()
            }
        }
        throw Failure("capture_failed")
    }

    private fun requireCall() {
        if (call.state != CALL_STATE_OFFHOOK) throw Failure("call_ended")
    }

    // A ringing call has no active telephony route yet. Never play or record during preflight.
    private fun probe() {
        for (permission in listOf("MODIFY_AUDIO_ROUTING", "ANSWER_PHONE_CALLS")) {
            if (!PhonePermissions.has(app, "android.permission.$permission")) throw SecurityException()
        }
        if (adapter.rx.none { runCatching { recorder(it).release() }.isSuccess }) throw Failure("capture_failed")
        if (adapter.tx.none { runCatching { track(it).release() }.isSuccess }) throw Failure("tx_missing")
    }

    fun humanRoute() = call.onSpeaker || !audio.isMicrophoneMute

    // Only from the failure callback under the hardware lock. The normal writer is already joined.
    suspend fun playApology(pcm: ByteArray) {
        requireCall()
        if (humanRoute()) throw Failure("speaker_active")
        val (output, format) = routedTrack()
        try {
            fun checkRoute() {
                requireCall()
                if (humanRoute()) throw Failure("speaker_active")
                if (output.routedDevice?.type != AudioDeviceInfo.TYPE_TELEPHONY) throw Failure("tx_route_lost")
            }
            output.pause()
            output.flush()
            output.play()
            val start = output.playbackHeadPosition
            upsample(pcm) { frame ->
                checkRoute()
                write(output, format.encode(frame))
                recording?.tx(frame)
            }
            // Each 24 kHz 16-bit mono sample becomes two 48 kHz frames.
            while (output.playbackHeadPosition - start < pcm.size) {
                checkRoute()
                delay(10)
            }
        } finally { discard(output) }
    }

    private fun discard(output: AudioTrack) {
        runCatching { output.pause(); output.flush() }
        output.release()
    }

    private suspend fun answerCall() {
        if (call.state != CALL_STATE_RINGING) throw Failure("not_ringing")
        currentCoroutineContext().ensureActive()
        call.accept()
        withTimeoutOrNull(5000) {
            while (call.state == CALL_STATE_RINGING) delay(50)
            requireCall()
        } ?: throw Failure("answer_timeout")
    }

    // Only undo changes owned by this session.
    private suspend fun remoteMode(privateMic: Boolean, block: suspend () -> Unit) {
        val stream = AudioManager.STREAM_VOICE_CALL
        val volume = audio.getStreamVolume(stream)
        val low = minOf(volume, maxOf(1, audio.getStreamMinVolume(stream)))
        val previous = if (Build.VERSION.SDK_INT >= 31) audio.communicationDevice else null
        var selected = false
        var muted = false
        try {
            releaseSpeaker()
            if (Build.VERSION.SDK_INT >= 31) {
                val ear = audio.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
                selected = ear != null && audio.setCommunicationDevice(ear)
            } else if (audio.isSpeakerphoneOn) {
                audio.isSpeakerphoneOn = false
                selected = true
            }
            if (low != volume) audio.setStreamVolume(stream, low, 0)
            if ((privateMic || File(app.filesDir, "call-audio-mute").exists()) && !audio.isMicrophoneMute) {
                audio.isMicrophoneMute = true
                muted = true
                if (!audio.isMicrophoneMute) throw Failure("mute_failed")
            }
            block()
        } finally {
            if (muted) runCatching { audio.isMicrophoneMute = false }
            runCatching {
                if (low != volume && audio.getStreamVolume(stream) == low) audio.setStreamVolume(stream, volume, 0)
            }
            if (selected) runCatching {
                if (Build.VERSION.SDK_INT >= 31) {
                    if (audio.communicationDevice?.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) {
                        if (previous == null || previous.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE ||
                            !audio.setCommunicationDevice(previous)) audio.clearCommunicationDevice()
                    }
                }
                else if (call.state == CALL_STATE_OFFHOOK) audio.isSpeakerphoneOn = true
            }
        }
    }

    suspend fun run(acceptRinging: Boolean, input: ReceiveChannel<ByteArray>, ready: suspend CoroutineScope.() -> Unit,
                    counts: () -> String = { "" },
                    privateMic: Boolean = false,
                    beforeAnswer: (suspend () -> Unit)? = null, accepted: () -> Unit = {},
                    onFailure: (suspend (Exception) -> Unit)? = null,
                    downlink: (ByteArray) -> Unit) = exclusive {
        val start = elapsedRealtime()
        fun mark(stage: String) = Log.i(TAG, "phone $stage ms=${elapsedRealtime() - start}")
        for (name in required) {
            if (!PhonePermissions.has(app, "android.permission.$name")) {
                if (privateMic) throw SecurityException()
                throw Failure("missing_$name")
            }
        }
        if (telephony(AudioManager.GET_DEVICES_OUTPUTS) == null) throw Failure("tx_missing")
        if (privateMic) probe()
        if (acceptRinging && (beforeAnswer != null || call.state == CALL_STATE_RINGING)) {
            withContext(Dispatchers.Main.immediate) {
                beforeAnswer?.invoke()
                answerCall()
                accepted()
            }
        } else requireCall()
        mark("offhook")
        val isolate = privateMic || adapter.isolateMic
        remoteMode(isolate) {
            try {
                mark("mode")
                val (record, source) = capture()
                mark("capture")
                try {
                    val (output, format) = routedTrack()
                    try {
                        requireCall()
                        if (call.onSpeaker) throw Failure("speaker_active")
                        mark("tx")
                        coroutineScope {
                            ready()
                            val txWrites = AtomicLong()
                            launch {
                                for (frame in input) {
                                    if (output.routedDevice?.type != AudioDeviceInfo.TYPE_TELEPHONY) throw Failure("tx_route_lost")
                                    if (frame.isEmpty()) {
                                        output.pause()
                                        output.flush()
                                        output.play()
                                        continue
                                    }
                                    write(output, format.encode(frame))
                                    recording?.tx(frame)
                                    txWrites.incrementAndGet()
                                }
                            }
                            launch {
                                fun route(device: AudioDeviceInfo?) = device?.let { "${it.type}/${it.id}" } ?: "none"
                                while (isActive) {
                                    delay(5000)
                                    Log.i(TAG, "PCM ${counts()} txWrites=$txWrites txUnderruns=${output.underrunCount} " +
                                        "recordHz=${record.sampleRate} txHz=${output.sampleRate} source=$source " +
                                        "rx=${route(record.routedDevice)} tx=${route(output.routedDevice)}")
                                }
                            }
                            val frame = ByteArray(SIZE)
                            var offset = 0
                            var last = elapsedRealtime()
                            var checkAt = last
                            while (isActive) {
                                val now = elapsedRealtime()
                                if (now >= checkAt) {
                                    requireCall()
                                    if (isolate && !audio.isMicrophoneMute) throw Failure("mute_lost")
                                    if (call.onSpeaker) throw Failure("speaker_active")
                                    if (output.routedDevice?.type != AudioDeviceInfo.TYPE_TELEPHONY) throw Failure("tx_route_lost")
                                    if (record.activeRecordingConfiguration?.isClientSilenced == true) throw Failure("capture_silenced")
                                    checkAt = now + 200
                                }
                                val n = record.read(frame, offset, SIZE - offset, AudioRecord.READ_NON_BLOCKING)
                                if (n < 0 || now - last > 1500) throw Failure("capture_stalled")
                                if (n == 0) { delay(4); continue }
                                offset += n
                                if (offset == SIZE) {
                                    // DEFAULT is safe only while routed to Telephony Rx.
                                    if (source == Source.RX && record.routedDevice?.type != AudioDeviceInfo.TYPE_TELEPHONY)
                                        throw Failure("rx_route_lost")
                                    recording?.rx(frame)
                                    downlink(frame)
                                    offset = 0
                                    last = now
                                }
                            }
                        }
                    } finally { discard(output) }
                } finally { record.release() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                if (onFailure == null) throw e
                onFailure(e)
            }
        }
    }

    private suspend fun write(output: AudioTrack, frame: ByteArray) {
        var offset = 0
        val deadline = elapsedRealtime() + 1000
        while (offset < frame.size) {
            currentCoroutineContext().ensureActive()
            val n = output.write(frame, offset, frame.size - offset, AudioTrack.WRITE_NON_BLOCKING)
            if (n < 0 || elapsedRealtime() > deadline) throw Failure("tx_stalled")
            if (n == 0) delay(4)
            offset += n
        }
    }
}
