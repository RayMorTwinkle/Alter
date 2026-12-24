@file:Suppress("DEPRECATION")

package top.raymor.alter.node.phone

import top.raymor.alter.node.core.nodeHash
import android.app.*
import android.content.Context
import android.media.*
import android.provider.CallLog
import android.telephony.TelephonyManager
import android.util.Base64
import android.util.Log
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.channels.Channel
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import top.raymor.alter.node.core.*
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID
import org.json.JSONObject

internal class CallRecording(private val app: Context, private val scope: CoroutineScope) {
    private val prefs = app.getSharedPreferences("recording", Context.MODE_PRIVATE)
    private val root = File(app.noBackupFilesDir, "recordings")
    private val notices = app.getSystemService(NotificationManager::class.java)
    private val phone = app.getSystemService(TelephonyManager::class.java)
    private val channel = "call-recording"
    private val noticeId = 7481
    private var local: Job? = null
    private var writer: Job? = null
    private var uploader: Job? = null
    private var remote = false
    private var directory: File? = null
    @Volatile private var active: File? = null
    @Volatile private var sink: Channel<ByteArray>? = null
    private var mixer = RecordingPcm()

    fun enabled(pair: Pairing?) = pair != null && prefs.getString("owner", null) == nodeHash(pair.token)

    private val lock = Mutex()
    suspend fun shutdown() = lock.withLock {
        directory = null
        stop()
        uploader?.cancelAndJoin()
        Unit
    }

    suspend fun configure(pair: Pairing?, on: Boolean): Unit = lock.withLock {
        stop()
        uploader?.cancelAndJoin()
        val owner = pair?.takeIf { on }?.let { nodeHash(it.token) }
        directory = owner?.let { File(root, it) }
        withContext(Dispatchers.IO) {
            check(prefs.edit().putString("owner", owner).commit())
            root.listFiles()?.filter { it.name != owner }?.forEach { it.deleteRecursively() }
        }
        val dir = directory ?: return
        uploader = scope.launch(Dispatchers.IO) {
            launch(Dispatchers.Main) {
                while (isActive) {
                    delay(2000)
                    if (sink != null) reconcile()
                }
            }
            while (isActive) {
                for (file in dir.listFiles().orEmpty()) {
                    if (!file.name.endsWith(".pcm")) continue
                    try {
                        if (file.name.substringBefore('_').toLong() < System.currentTimeMillis() - 86400000) file.delete()
                        else if (file != active && System.currentTimeMillis() - file.lastModified() > 3000)
                            upload(requireNotNull(pair), file)
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        Log.w("AlterRecording", "pending upload: ${e.javaClass.simpleName}")
                    }
                }
                delay(10000)
            }
        }
        update()
    }

    private fun show(title: String): Boolean {
        notices.createNotificationChannel(NotificationChannel(channel, "通话录音", NotificationManager.IMPORTANCE_DEFAULT))
        if (!notices.areNotificationsEnabled() || notices.getNotificationChannel(channel).importance == NotificationManager.IMPORTANCE_NONE) return false
        notices.notify(noticeId, Notification.Builder(app, channel).setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(title).setContentText("双方须知情同意 · 保存至 Brain 并在线转写、总结")
            .setOngoing(true).setOnlyAlertOnce(true).build())
        return true
    }

    private suspend fun stop() {
        local?.cancelAndJoin()
        local = null
        sink?.close()
        sink = null
        writer?.join()
        writer = null
        active = null
        notices.cancel(noticeId)
    }

    // Main dispatcher serializes route transitions. Release VOICE_CALL before opening Rx.
    suspend fun route(takeover: Boolean) = lock.withLock {
        remote = takeover
        local?.cancelAndJoin()
        local = null
        mixer = RecordingPcm()
        if (sink != null && !show("正在录制通话")) stop()
        update()
    }

    suspend fun reconcile() = lock.withLock { update() }

    private suspend fun update() {
        val dir = directory ?: return
        if (runCatching { phone.callState }.getOrNull() != TelephonyManager.CALL_STATE_OFFHOOK) return stop()
        if (sink != null && (!notices.areNotificationsEnabled() ||
            notices.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE)) return stop()
        if (sink == null) {
            if (!runCatching { show("正在录制通话") }.getOrDefault(false)) return
            val file = File(dir, "${System.currentTimeMillis()}_${UUID.randomUUID()}.pcm")
            val queue = Channel<ByteArray>(100)
            sink = queue
            active = file
            writer = scope.launch(Dispatchers.IO) {
                try {
                    dir.mkdirs()
                    file.outputStream().use { out ->
                        var written = 0L
                        for (frame in queue) {
                            if (written % 960000 < frame.size) check(dir.usableSpace > 128L * 1024 * 1024)
                            check(written + frame.size <= 7200L * 576000)
                            out.write(frame)
                            written += frame.size
                        }
                    }
                } catch (_: Exception) {
                    scope.launch {
                        lock.withLock {
                            if (sink === queue) { stop(); show("录音写入失败") }
                        }
                    }
                }
            }
        }
        if (!remote && local == null) local = scope.launch(Dispatchers.IO) {
            try {
                val record = startLocal()
                try {
                    var last = android.os.SystemClock.elapsedRealtime()
                    while (isActive) {
                        val frame = ByteArray(SIZE)
                        val n = record.read(frame, 0, SIZE, AudioRecord.READ_NON_BLOCKING)
                        check(n >= 0 && record.activeRecordingConfiguration?.isClientSilenced != true)
                        if (n == 0) {
                            check(android.os.SystemClock.elapsedRealtime() - last < 2000)
                            delay(5)
                        } else {
                            last = android.os.SystemClock.elapsedRealtime()
                            append(if (n == SIZE) frame else frame.copyOf(n))
                        }
                    }
                } finally { record.release() }
            } catch (e: Exception) {
                if (isActive) withContext(Dispatchers.Main) { show(if (AudioAdapters.current.verified) "本机录音失败，请检查音源和权限" else "此设备未验证，本机录音失败") }
            }
        }
    }

    private suspend fun startLocal(): AudioRecord {
        val adapter = AudioAdapters.current
        for (source in adapter.localSources) {
            currentCoroutineContext().ensureActive()
            var candidate: AudioRecord? = null
            try {
                val record = AudioRecord(source, RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, maxOf(SIZE * 8, AudioRecord.getMinBufferSize(RATE,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)))
                candidate = record
                record.startRecording()
                check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING)
                if (source == MediaRecorder.AudioSource.VOICE_DOWNLINK) {
                    check(show("此设备未验证，仅录制通话下行"))
                }
                candidate = null
                return record
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (source == adapter.localSources.last()) throw e
                Log.w("AlterRecording", "${adapter.name} local mix unavailable: ${e.javaClass.simpleName}")
            } finally { candidate?.release() }
        }
        error("no recording source")
    }

    private fun append(frame: ByteArray) {
        if (sink?.trySend(frame)?.isFailure == true) Log.w("AlterRecording", "recording frame dropped")
    }
    fun tx(frame: ByteArray) { if (sink != null) mixer.offer(frame) }
    fun rx(frame: ByteArray) { if (sink != null) append(mixer.mix(frame)) }

    fun callId(start: Long, end: Long): String? = runCatching {
        app.contentResolver.query(CallLog.Calls.CONTENT_URI, arrayOf("_id", "date", "duration"),
            "type IN (1,2) AND date BETWEEN ? AND ?", arrayOf((start - 300000).toString(), (start + 3000).toString()), null)?.use { c ->
            buildList {
                while (c.moveToNext()) {
                    val date = c.getLong(1)
                    val duration = c.getLong(2) * 1000
                    if (date + duration <= end + 5000 && duration >= end - start - 5000 || kotlin.math.abs(date - start) <= 3000)
                        add(c.getString(0))
                }
            }.singleOrNull()
        }
    }.getOrNull()

    private suspend fun upload(pair: Pairing, file: File) {
        val start = file.name.substringBefore('_').toLong()
        val id = file.nameWithoutExtension.substringAfter('_')
        val call = callId(start, file.lastModified())
        RandomAccessFile(file, "r").use { input ->
            val length = input.length() and -2L
            var index = 0
            while (input.filePointer < length) {
                val bytes = ByteArray(minOf(length - input.filePointer, 576000L).toInt())
                input.readFully(bytes)
                val body = json("id" to id, "start" to start, "callId" to call, "index" to index++,
                    "last" to (input.filePointer == length), "pcm" to Base64.encodeToString(bytes, Base64.NO_WRAP))
                val request = pair.request(listOf("api","node","plugins",PhoneInventory.ID,"upload"))
                    .post(body.toString().toRequestBody("application/json".toMediaType())).build()
                val ack = actionHttp.newCall(request).await {
                    check(it.isSuccessful)
                    JSONObject(it.body!!.string())
                }
                if (ack.optBoolean("deleted")) break
                check(ack.optBoolean("ok"))
                val next = ack.optInt("next", index)
                if (next > index && next * 576000L <= length) {
                    index = next
                    input.seek(next * 576000L)
                }
            }
        }
        file.delete()
    }
}
