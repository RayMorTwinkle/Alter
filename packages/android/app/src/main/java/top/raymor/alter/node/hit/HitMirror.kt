package top.raymor.alter.node.hit

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import androidx.core.database.getLongOrNull
import androidx.core.database.getStringOrNull
import androidx.core.database.sqlite.transaction
import org.json.JSONObject
import top.raymor.alter.node.core.MirrorStats
import top.raymor.alter.node.core.StagedSourceItem
import top.raymor.alter.node.core.json
import top.raymor.alter.node.core.string

internal class HitMirror(context: Context) : SQLiteOpenHelper(context, "hit-mirror.db", null, 2), HistoryStore {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("""CREATE TABLE chats (
            chat_key TEXT PRIMARY KEY, id TEXT NOT NULL, type INTEGER NOT NULL, name TEXT NOT NULL,
            team INTEGER NOT NULL, space_id TEXT, unread INTEGER, mention INTEGER, last_time INTEGER, summary TEXT
        )""")
        db.execSQL("""CREATE TABLE messages (
            chat_key TEXT NOT NULL, id TEXT NOT NULL, time INTEGER NOT NULL, sender TEXT NOT NULL,
            nick TEXT NOT NULL, type INTEGER NOT NULL, content_type INTEGER NOT NULL, text TEXT NOT NULL,
            PRIMARY KEY(chat_key,id)
        )""")
        db.execSQL("CREATE INDEX messages_time ON messages(chat_key, time, CAST(id AS INTEGER))")
        db.execSQL("""CREATE TABLE files (
            number INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE NOT NULL, chat_key TEXT NOT NULL,
            message_id TEXT, name TEXT NOT NULL, size INTEGER NOT NULL, time INTEGER NOT NULL, media_type INTEGER NOT NULL,
            md5 TEXT, object_id TEXT
        )""")
        db.execSQL("CREATE INDEX files_chat ON files(chat_key, message_id, time)")
        db.execSQL("""CREATE TABLE progress (
            chat_key TEXT PRIMARY KEY, latest TEXT, oldest TEXT NOT NULL, exhausted INTEGER NOT NULL,
            pending_head TEXT, pending_anchor TEXT
        )""")
        db.execSQL("CREATE TABLE identity (account_hash TEXT NOT NULL)")
        db.execSQL("""CREATE TABLE space_folders (
            chat_key TEXT NOT NULL, folder_id TEXT NOT NULL, offset INTEGER NOT NULL,
            done INTEGER NOT NULL, signature TEXT, PRIMARY KEY(chat_key, folder_id)
        )""")
        db.execSQL("CREATE TABLE space_seen (chat_key TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(chat_key,ref))")
        upgradeToV2(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        check(oldVersion == 1 && newVersion == 2)
        upgradeToV2(db)
    }

    private fun upgradeToV2(db: SQLiteDatabase) {
        db.execSQL("CREATE INDEX messages_search_time ON messages(time, CAST(id AS INTEGER), chat_key)")
        db.execSQL("CREATE TABLE source_baseline (pairing TEXT PRIMARY KEY, generation INTEGER NOT NULL, started INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE source_cursors (chat_key TEXT PRIMARY KEY, cursor TEXT NOT NULL)")
        db.execSQL("""CREATE TABLE source_delivery (
            number INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT UNIQUE NOT NULL, at INTEGER NOT NULL, item TEXT NOT NULL
        )""")
    }

    private fun SQLiteDatabase.account() =
        rawQuery("SELECT account_hash FROM identity", null).use { if (it.moveToFirst()) it.getString(0) else null }

    private fun SQLiteDatabase.useAccount(hash: String) {
        val previous = account()
        if (previous != hash) {
            if (previous != null) clearTables(this)
            delete("identity", null, null)
            insertOrThrow("identity", null, values("account_hash" to hash))
        }
    }

    fun ensureAccount(hash: String) = writableDatabase.transaction { useAccount(hash) }

    fun matchesAccount(hash: String) = readableDatabase.account() == hash

    fun saveChats(chats: List<Chat>) = writableDatabase.transaction {
        for (chat in chats) replaceOrThrow("chats", null, values(
            "chat_key" to chat.key, "id" to chat.id, "type" to chat.type, "name" to chat.name,
            "team" to chat.team, "space_id" to chat.spaceId, "unread" to chat.unread, "mention" to chat.mention,
            "last_time" to chat.lastTime, "summary" to chat.summary,
        ))
    }

    override fun progress(chat: Chat): HistoryProgress = readableDatabase.rawQuery(
        "SELECT latest, oldest, exhausted, pending_head, pending_anchor FROM progress WHERE chat_key = ?", arrayOf(chat.key),
    ).use {
        if (!it.moveToFirst()) HistoryProgress()
        else HistoryProgress(it.getStringOrNull(0), it.getString(1), it.getInt(2) != 0, it.getStringOrNull(3), it.getStringOrNull(4))
    }

    override fun savePage(chat: Chat, messages: List<HitMessage>, progress: HistoryProgress) {
        writableDatabase.transaction {
            putMessages(this, chat, messages)
            replaceOrThrow("progress", null, values("chat_key" to chat.key, "latest" to progress.latest,
                "oldest" to progress.oldest, "exhausted" to progress.exhausted,
                "pending_head" to progress.pendingHead, "pending_anchor" to progress.pendingAnchor))
        }
    }

    private fun putMessages(db: SQLiteDatabase, chat: Chat, messages: List<HitMessage>) {
        for (row in messages) {
            db.replaceOrThrow("messages", null, values(
                "chat_key" to chat.key, "id" to row.id, "time" to row.time, "sender" to row.sender, "nick" to row.nick,
                "type" to row.type, "content_type" to row.contentType, "text" to row.text,
            ))
            for (file in row.files) putFile(db, chat, file)
        }
    }

    private fun SQLiteDatabase.baseline(scope: HitSourceScope) =
        rawQuery("SELECT started FROM source_baseline WHERE pairing = ? AND generation = ?",
            arrayOf(scope.pairing, scope.generation.toString()))
            .use { if (it.moveToFirst()) it.getLong(0) else null }

    fun beginSource(scope: HitSourceScope, account: String, now: Long, recents: List<HitRecent>): Long? =
        writableDatabase.transaction {
            if (account() != account) throw HitFailure("IM_ACCOUNT_CHANGED", "HIT mirror account changed during the source read")
            val previous = baseline(scope)
            if (previous == null) {
                val samePairing = rawQuery("SELECT 1 FROM source_baseline WHERE pairing = ?", arrayOf(scope.pairing))
                    .use { it.moveToFirst() }
                delete("source_baseline", null, null)
                delete("source_cursors", null, null)
                if (!samePairing) delete("source_delivery", null, null)
                insertOrThrow("source_baseline", null,
                    values("pairing" to scope.pairing, "generation" to scope.generation, "started" to now))
                for (recent in recents) {
                    putSourceChat(this, recent.chat)
                    putSourceCursor(this, recent.chat, HitSourceCursor(recent.time, recent.key, recent.unread))
                }
            }
            previous
        }

    fun sourceCursor(chat: Chat): HitSourceCursor? = readableDatabase.rawQuery(
        "SELECT cursor FROM source_cursors WHERE chat_key = ?", arrayOf(chat.key),
    ).use {
        if (!it.moveToFirst()) null else JSONObject(it.getString(0)).run {
            HitSourceCursor(getLong("time"), getLong("key"), getInt("unread"), string("head"),
                string("pendingHead"), string("anchor"), opt("targetTime")?.let { getLong("targetTime") },
                opt("targetKey")?.let { getLong("targetKey") }, opt("targetUnread")?.let { getInt("targetUnread") },
                opt("pendingTime")?.let { getLong("pendingTime") }, opt("pendingLow")?.let { getLong("pendingLow") })
        }
    }

    private fun putSourceCursor(db: SQLiteDatabase, chat: Chat, cursor: HitSourceCursor) {
        val snapshot = json("time" to cursor.time, "key" to cursor.key, "unread" to cursor.unread, "head" to cursor.head,
            "pendingHead" to cursor.pendingHead, "anchor" to cursor.pendingAnchor, "targetTime" to cursor.targetTime,
            "targetKey" to cursor.targetKey, "targetUnread" to cursor.targetUnread, "pendingTime" to cursor.pendingTime,
            "pendingLow" to cursor.pendingLow)
        db.replaceOrThrow("source_cursors", null, values("chat_key" to chat.key, "cursor" to snapshot.toString()))
    }

    private fun putSourceChat(db: SQLiteDatabase, chat: Chat) {
        db.insertWithOnConflict("chats", null, values("chat_key" to chat.key, "id" to chat.id,
            "type" to chat.type, "name" to chat.name, "team" to false, "unread" to chat.unread,
            "last_time" to chat.lastTime), SQLiteDatabase.CONFLICT_IGNORE)
    }

    fun saveSourcePage(scope: HitSourceScope, account: String, chat: Chat, cursor: HitSourceCursor,
                       messages: List<HitMessage>, events: List<HitSourceEvent>): Boolean = writableDatabase.transaction {
        if (account() != account || baseline(scope) == null) return@transaction false
        putSourceChat(this, chat)
        putMessages(this, chat, messages)
        for (event in events) {
            insertWithOnConflict("source_delivery", null, values("item_id" to event.item.getString("id"),
                "at" to event.at, "item" to event.item.toString()), SQLiteDatabase.CONFLICT_IGNORE)
        }
        putSourceCursor(this, chat, cursor)
        true
    }

    fun pendingSource(scope: HitSourceScope): List<StagedSourceItem> = readableDatabase.rawQuery(
        "SELECT number, at, item FROM source_delivery WHERE EXISTS (SELECT 1 FROM source_baseline " +
            "WHERE pairing = ? AND generation = ?) ORDER BY number LIMIT 32",
        arrayOf(scope.pairing, scope.generation.toString()),
    ).rows { StagedSourceItem(getLong(0), getLong(1), JSONObject(getString(2))) }

    fun finishSourceDelivery(number: Long) {
        writableDatabase.delete("source_delivery", "number <= ?", arrayOf(number.toString()))
    }

    private fun clearSource(db: SQLiteDatabase) {
        for (table in listOf("source_baseline", "source_cursors", "source_delivery")) db.delete(table, null, null)
    }

    data class SpaceFolder(val id: String, val offset: Int, val signature: String?)

    fun beginSpace(chat: Chat) = writableDatabase.transaction {
        val existing = rawQuery("SELECT 1 FROM space_folders WHERE chat_key = ? LIMIT 1", arrayOf(chat.key)).use { it.moveToFirst() }
        if (!existing) insertOrThrow("space_folders", null, values("chat_key" to chat.key, "folder_id" to "0", "offset" to 0, "done" to false))
    }

    fun nextFolder(chat: Chat): SpaceFolder? = readableDatabase.rawQuery(
        "SELECT folder_id,offset,signature FROM space_folders WHERE chat_key = ? AND done = 0 ORDER BY rowid LIMIT 1",
        arrayOf(chat.key),
    ).use { if (it.moveToFirst()) SpaceFolder(it.getString(0), it.getInt(1), it.getStringOrNull(2)) else null }

    fun saveSpacePage(chat: Chat, folder: SpaceFolder, files: List<HitFile>, children: List<String>, next: Int?, signature: String) =
        writableDatabase.transaction {
            children.forEach { id ->
                insertWithOnConflict("space_folders", null, values("chat_key" to chat.key, "folder_id" to id,
                    "offset" to 0, "done" to false), SQLiteDatabase.CONFLICT_IGNORE)
            }
            for (file in files) {
                putFile(this, chat, file)
                insertWithOnConflict("space_seen", null,
                    values("chat_key" to chat.key, "ref" to file.ref), SQLiteDatabase.CONFLICT_IGNORE)
            }
            update("space_folders", values("offset" to (next ?: folder.offset), "done" to (next == null), "signature" to signature),
                "chat_key = ? AND folder_id = ?", arrayOf(chat.key, folder.id))
        }

    fun finishSpace(chat: Chat) = writableDatabase.transaction {
        delete("files", "chat_key = ? AND message_id IS NULL AND ref NOT IN (SELECT ref FROM space_seen WHERE chat_key = ?)",
            arrayOf(chat.key, chat.key))
        delete("space_seen", "chat_key = ?", arrayOf(chat.key))
        delete("space_folders", "chat_key = ?", arrayOf(chat.key))
    }

    private fun putFile(db: SQLiteDatabase, chat: Chat, file: HitFile) {
        val args = values("ref" to file.ref, "chat_key" to chat.key, "message_id" to file.messageId,
            "name" to file.name, "size" to file.size, "time" to file.time, "media_type" to file.mediaType,
            "md5" to file.md5, "object_id" to file.objectId)
        if (db.update("files", args, "ref = ?", arrayOf(file.ref)) == 0) db.insertOrThrow("files", null, args)
    }

    fun count(chat: Chat): Int = readableDatabase.rawQuery(
        "SELECT COUNT(*) FROM messages WHERE chat_key = ?", arrayOf(chat.key),
    ).use { it.moveToFirst(); it.getInt(0) }

    fun localChats(): List<Chat> = readableDatabase.rawQuery("SELECT id,type,name FROM chats", null)
        .rows { Chat(getString(0), getInt(1), getString(2)) }

    fun search(filter: HitSearchFilter): HitSearchResult = readableDatabase.transaction(exclusive = false) {
        val chatScope = if (filter.chat == null) "" else " WHERE chat_key = ?"
        val coverage = rawQuery("SELECT COUNT(*), MIN(time), MAX(time) FROM messages$chatScope",
            filter.chat?.let { arrayOf(it.key) }).use {
            it.moveToFirst()
            HitSearchCoverage(it.getLong(0), it.getLongOrNull(1), it.getLongOrNull(2))
        }
        val terms = mutableListOf("instr(lower(m.text || ' ' || m.nick || ' ' || m.sender), lower(?)) > 0")
        val args = mutableListOf(filter.query)
        filter.chat?.let {
            terms += "m.chat_key = ?"
            args += it.key
        }
        fun bound(bound: SearchBound, operator: String, timeOperator: String) {
            args += bound.time.toString()
            if (bound.id == null) {
                terms += "m.time $timeOperator ?"
            } else {
                terms += "(m.time, CAST(m.id AS INTEGER), m.chat_key) $operator (CAST(? AS INTEGER), CAST(? AS INTEGER), ?)"
                args += bound.id.toString()
                args += requireNotNull(bound.chatKey)
            }
        }
        filter.since?.let { bound(it, ">", ">=") }
        filter.before?.let { bound(it, "<", "<") }
        val direction = if (filter.forward) "ASC" else "DESC"
        val rows = rawQuery(
            "SELECT c.id,c.type,c.name,m.id,m.time,m.sender,m.nick,m.type,m.content_type,m.text " +
                "FROM messages m JOIN chats c ON c.chat_key = m.chat_key WHERE ${terms.joinToString(" AND ")} " +
                "ORDER BY m.time $direction, CAST(m.id AS INTEGER) $direction, m.chat_key $direction LIMIT ${filter.limit + 1}",
            args.toTypedArray(),
        ).rows {
            HitSearchRow(Chat(getString(0), getInt(1), getString(2)),
                HitMessage(getString(3), getLong(4), getString(5), getString(6), getInt(7), getInt(8), getString(9)))
        }
        val files = rows.take(filter.limit).groupBy { it.chat.key }.mapValues { (key, group) ->
            messageFiles(this, key, group.map { it.message.id })
        }
        HitSearchResult(rows.map { row ->
            row.copy(message = row.message.copy(files = files[row.chat.key]?.get(row.message.id).orEmpty()))
        }, coverage)
    }

    fun messages(chat: Chat, filter: MessageFilter): MessageWindow {
        val args = mutableListOf(chat.key)
        var where = "chat_key = ?"
        filter.query?.let {
            where += " AND instr(lower(text || ' ' || nick || ' ' || sender), lower(?)) > 0"
            args += it
        }
        filter.since?.let {
            where += if (it.id == null) " AND time >= ?" else " AND (time, CAST(id AS INTEGER)) > (?, ?)"
            args += it.time.toString()
            it.id?.let { id -> args += id.toString() }
        }
        filter.before?.let {
            where += if (it.id == null) " AND time < ?" else " AND (time, CAST(id AS INTEGER)) < (?, ?)"
            args += it.time.toString()
            it.id?.let { id -> args += id.toString() }
        }
        // SQLite parameters in a row comparison against CAST need explicit numeric affinity.
        where = where.replace("(?, ?)", "(CAST(? AS INTEGER), CAST(? AS INTEGER))")
        val forward = filter.since != null && filter.before == null
        val direction = if (forward) "ASC" else "DESC"
        val db = readableDatabase
        val rows = db.rawQuery(
            "SELECT id,time,sender,nick,type,content_type,text FROM messages WHERE $where " +
                "ORDER BY time $direction, CAST(id AS INTEGER) $direction LIMIT ${filter.limit}", args.toTypedArray(),
        ).rows {
            HitMessage(getString(0), getLong(1), getString(2), getString(3), getInt(4), getInt(5), getString(6))
        }.let { if (forward) it else it.asReversed() }
        if (rows.isEmpty()) return MessageWindow(rows, false, false)
        fun beyond(row: HitMessage, operator: String): Boolean {
            val params = mutableListOf(chat.key, row.time.toString(), row.id)
            val query = if (filter.query == null) "" else {
                params += filter.query
                " AND instr(lower(text || ' ' || nick || ' ' || sender), lower(?)) > 0"
            }
            return db.rawQuery(
                "SELECT 1 FROM messages WHERE chat_key = ? AND (time, CAST(id AS INTEGER)) $operator " +
                    "(CAST(? AS INTEGER), CAST(? AS INTEGER))$query LIMIT 1", params.toTypedArray(),
            ).use { it.moveToFirst() }
        }
        val matched = messageFiles(db, chat.key, rows.map { it.id })
        return MessageWindow(rows.map { it.copy(files = matched[it.id].orEmpty()) },
            beyond(rows.first(), "<"), beyond(rows.last(), ">"))
    }

    private fun messageFiles(db: SQLiteDatabase, key: String, ids: List<String>) =
        db.rawQuery("SELECT $FILE_COLUMNS FROM files WHERE chat_key = ? AND message_id IN (" +
            ids.joinToString(",") { "?" } + ") ORDER BY number", (listOf(key) + ids).toTypedArray(),
        ).rows { readFile() }.groupBy { it.messageId }

    fun files(chat: Chat) = readableDatabase.rawQuery(
        "SELECT $FILE_COLUMNS FROM files WHERE chat_key = ? ORDER BY time DESC, number", arrayOf(chat.key),
    ).rows { readFile() }

    fun file(ref: String): LocatedHitFile? {
        val number = hitFileNumber(ref)
        return readableDatabase.rawQuery(
            "SELECT $FILE_COLUMNS,chat_key FROM files WHERE " + if (number == null) "ref = ?" else "number = ?",
            arrayOf(number?.toString() ?: ref),
        ).use { if (it.moveToFirst()) LocatedHitFile(it.readFile(), it.getString(9)) else null }
    }

    fun clear() = writableDatabase.transaction { clearTables(this) }

    private fun clearTables(db: SQLiteDatabase) {
        for (table in listOf("messages", "files", "progress", "chats", "space_folders", "space_seen")) db.delete(table, null, null)
        clearSource(db)
    }

    fun stats(): MirrorStats {
        fun size(table: String) = readableDatabase.rawQuery("SELECT COUNT(*) FROM $table", null)
            .use { it.moveToFirst(); it.getInt(0) }
        val bytes = readableDatabase.rawQuery("SELECT COALESCE(SUM(MAX(size,0)),0) FROM files", null)
            .use { it.moveToFirst(); it.getLong(0) }
        return MirrorStats(size("chats"), size("messages"), size("files"), bytes)
    }

    private fun Cursor.readFile() = HitFile(getString(0), getString(1), getLong(2), getLong(3), getInt(4),
        getStringOrNull(5), getStringOrNull(6), getStringOrNull(7), getLong(8))

    private companion object {
        const val FILE_COLUMNS = "ref,name,size,time,media_type,md5,object_id,message_id,number"
    }
}

private inline fun <T> Cursor.rows(row: Cursor.() -> T): List<T> = use { buildList { while (moveToNext()) add(row()) } }

private fun values(vararg fields: Pair<String, Any?>) = ContentValues().apply {
    for ((key, value) in fields) when (value) {
        null -> putNull(key)
        is String -> put(key, value)
        is Int -> put(key, value)
        is Long -> put(key, value)
        is Boolean -> put(key, value)
        else -> error("Unsupported HIT column value")
    }
}
