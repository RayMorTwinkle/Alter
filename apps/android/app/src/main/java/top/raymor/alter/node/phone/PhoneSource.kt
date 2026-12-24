package top.raymor.alter.node.phone

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.database.ContentObserver
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.Handler
import android.os.Looper
import android.provider.CallLog
import android.provider.Telephony
import android.telephony.TelephonyManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.raymor.alter.node.core.Node
import top.raymor.alter.node.core.StagedSourceItem
import top.raymor.alter.node.core.json
import java.util.UUID

/** Cursor and staged events commit together; SourceOutbox's transfer receipt closes the crash window. */
internal class PhoneSource(private val app: Context, private val scope: CoroutineScope,
                           private val changed: suspend () -> Unit) {
    private val lock = Mutex()
    private val tools = PhoneTools(app)
    private val store = object : SQLiteOpenHelper(app, "phone-source.db", null, 1) {
        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execSQL("CREATE TABLE staged (number INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, item TEXT NOT NULL)")
        }
        override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) = Unit
    }
    @Volatile private var active = false
    private var account: String? = null
    private var scan: Job? = null
    private val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
        override fun onChange(selfChange: Boolean) { schedule() }
    }
    private fun get(key: String): String? = store.readableDatabase.rawQuery("SELECT value FROM meta WHERE key=?", arrayOf(key)).use {
        if (it.moveToFirst()) it.getString(0) else null
    }
    private fun put(key: String, value: String) = store.writableDatabase.execSQL("INSERT OR REPLACE INTO meta VALUES (?,?)", arrayOf(key, value))
    private fun stage(at: Long, item: JSONObject) = store.writableDatabase.execSQL("INSERT INTO staged(at,item) VALUES (?,?)", arrayOf<Any>(at, item.toString()))
    suspend fun configure(enabled: Boolean, pairing: String?) = lock.withLock {
        val configured = withContext(Dispatchers.IO) {
            val permissions = PhonePermissions.missing(app)
            if (!enabled && !active && account == null) return@withContext false
            if (enabled == active && pairing == account && missing == permissions) return@withContext false
            missing = permissions
            if (active) app.contentResolver.unregisterContentObserver(observer)
            active = enabled && pairing != null
            if (get("account") != pairing || !enabled) {
                store.writableDatabase.delete("staged", null, null)
                store.writableDatabase.delete("meta", null, null)
            }
            account = pairing.takeIf { enabled }
            if (active) {
                put("account", requireNotNull(pairing))
                // An enable boundary starts at the current provider head, without flooding history into Brain.
                observeProviders()
            }
            active
        }
        if (configured) schedule()
    }
    private fun observeProviders() {
        for ((key, uri, permission) in providers) {
            if (!PhonePermissions.has(app, permission)) continue
            // Some tablets expose only one of the two providers.
            runCatching {
                app.contentResolver.registerContentObserver(uri, true, observer)
                baseline(key, uri, permission)
            }.onFailure { android.util.Log.w("AlterPhone", "$key unavailable (${it.javaClass.simpleName})") }
        }
    }
    private val providers = listOf(Triple("sms", Telephony.Sms.CONTENT_URI, Manifest.permission.READ_SMS),
        Triple("calls", CallLog.Calls.CONTENT_URI, Manifest.permission.READ_CALL_LOG))
    private var missing: List<String> = emptyList()
    private fun baseline(key: String, uri: android.net.Uri, permission: String) {
        if (get(key) != null || !PhonePermissions.has(app, permission)) return
        val head = app.contentResolver.query(uri, arrayOf("_id"), null, null, "_id DESC")?.use { if (it.moveToFirst()) it.getLong(0) else 0L } ?: return
        put(key, head.toString())
    }
    fun schedule() {
        if (!active) return
        // Never cancel a handoff after its outbox append. Serialize provider changes instead.
        if (scan?.isActive == true) { rescan = true; return }
        scan = scope.launch {
            do {
                rescan = false
                delay(150)
                sync()
                changed()
            } while (rescan && active)
        }
    }
    private var rescan = false
    private suspend fun sync() = lock.withLock { withContext(Dispatchers.IO) {
        if (!active) return@withContext
        for ((key, uri, permission) in providers) try {
            if (!PhonePermissions.has(app, permission)) continue
            baseline(key, uri, permission)
            val cursor = get(key)?.toLongOrNull() ?: continue
            val columns = if (key == "sms") arrayOf("_id", "address", "date", "type", "body") else arrayOf("_id", "number", "date", "type")
            app.contentResolver.query(uri, columns, "_id > ?", arrayOf(cursor.toString()), "_id ASC")?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getLong(0); val number = c.getString(1).orEmpty(); val at = c.getLong(2); val type = c.getInt(3)
                    val db = store.writableDatabase
                    db.beginTransaction()
                    try {
                        if (key == "sms" && type == 1) {
                            val body = c.getString(4).orEmpty(); val classification = SmsClassifier.classify(number, body)
                            if (classification.category != "marketing") {
                                stage(at, json("id" to "sms:$id:$at", "title" to "短信：${tools.contact(number) ?: number}".take(512),
                                    "body" to body.take(16000).takeIf { classification.category == "other" }, "type" to if (classification.category == "verification") "phone.otp" else "sms",
                                    "ref" to classification.code))
                            }
                        } else if (key == "calls" && type == CallLog.Calls.MISSED_TYPE) {
                            stage(at, json("id" to "missed:$id:$at", "title" to "未接来电：${label(number)}", "type" to "phone.missed"))
                        }
                        put(key, id.toString()); db.setTransactionSuccessful()
                    } finally { db.endTransaction() }
                }
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            android.util.Log.w("AlterPhone", "$key sync failed (${e.javaClass.simpleName})")
        }
    } }
    private fun label(number: String): String = listOfNotNull(tools.contact(number)?.take(160), maskPhone(number)).joinToString(" ")
    suspend fun state(state: String, number: String?, ai: Boolean) {
        lock.withLock { withContext(Dispatchers.IO) {
            if (!active || !PhonePermissions.has(app, Manifest.permission.READ_PHONE_STATE)) return@withContext
            val id = get("ring.id")
            if (state == TelephonyManager.EXTRA_STATE_RINGING) {
                val current = id ?: UUID.randomUUID().toString()
                val known = number?.takeIf { it.isNotBlank() } ?: get("ring.number").orEmpty()
                if (id == null || known != get("ring.number")) {
                    put("ring.id", current); put("ring.number", known)
                    stage(System.currentTimeMillis(), json("id" to "ring:$current:${if (known.isEmpty()) "unknown" else "known"}",
                        "ref" to current, "type" to "phone.ringing", "body" to "ai".takeIf { ai }, "title" to "来电：${label(known)}"))
                }
            } else if (id != null && state in listOf(TelephonyManager.EXTRA_STATE_IDLE, TelephonyManager.EXTRA_STATE_OFFHOOK)) {
                endRing(id)
            }
        } }
        changed()
        if (state == TelephonyManager.EXTRA_STATE_IDLE) schedule()
    }
    private fun endRing(id: String) {
        stage(System.currentTimeMillis(), json("id" to "end:$id", "ref" to id, "type" to "phone.ended", "title" to "来电已结束或接听"))
        store.writableDatabase.execSQL("DELETE FROM meta WHERE key IN ('ring.id','ring.number')")
    }

    suspend fun ringId(): String? = lock.withLock { if (active) get("ring.id") else null }

    // Tool execution is on IO. A concurrent PHONE_STATE broadcast may already have ended this ring.
    suspend fun updateRing(expected: String?, answered: Boolean) {
        lock.withLock {
            if (!active) return
            val id = get("ring.id") ?: return
            if (expected != null && expected != id) return
            if (answered) endRing(id)
            else stage(System.currentTimeMillis(), json("id" to "silenced:$id", "ref" to id,
                "type" to "phone.silenced", "title" to "来电已静音"))
        }
        scope.launch { changed() }
    }

    suspend fun pending(): List<StagedSourceItem> = lock.withLock { withContext(Dispatchers.IO) {
        if (!active) emptyList() else store.readableDatabase.rawQuery("SELECT number,at,item FROM staged ORDER BY number LIMIT 100", null).use { c ->
            buildList { while (c.moveToNext()) add(StagedSourceItem(c.getLong(0), c.getLong(1), JSONObject(c.getString(2)))) }
        }
    } }
    suspend fun delivered(number: Long) = lock.withLock { withContext(Dispatchers.IO) {
        store.writableDatabase.delete("staged", "number <= ?", arrayOf(number.toString()))
    } }
    fun stop() { if (active) app.contentResolver.unregisterContentObserver(observer); active = false; scan?.cancel() }
}
internal fun maskPhone(number: String): String = when {
    number.isBlank() -> "未知号码"
    number.length < 8 -> "***" + number.takeLast(2)
    else -> number.take(3) + "****" + number.takeLast(4)
}

class PhoneReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != TelephonyManager.ACTION_PHONE_STATE_CHANGED && intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val pending = goAsync()
        (Node.runtime(context).plugins[PhoneInventory.ID] as PhonePlugin).phoneBroadcast(intent) { pending.finish() }
    }
}
