package top.raymor.alter.node.hit

import top.raymor.alter.node.core.nodeHash
import android.content.Context
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import org.json.JSONArray
import org.json.JSONObject
import top.raymor.alter.node.core.HubFrame
import top.raymor.alter.node.core.Pairing
import top.raymor.alter.node.core.ToolOutput
import top.raymor.alter.node.core.await
import top.raymor.alter.node.core.json
import top.raymor.alter.node.core.nodeHttp
import top.raymor.alter.node.core.NodeProtocol
import top.raymor.alter.node.core.objects
import top.raymor.alter.node.core.string
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit

private const val FILE_TOO_LARGE_GUIDANCE = "文件超过 25 MiB。请在哈工大 App 中手动下载。"

// The tool's coroutine deadline caps the whole upload. Allow slower individual reads and writes.
private val attachmentHttp = nodeHttp.newBuilder().callTimeout(0, TimeUnit.SECONDS)
    .readTimeout(25, TimeUnit.SECONDS).writeTimeout(25, TimeUnit.SECONDS)
    .retryOnConnectionFailure(false).build()

internal suspend fun <T> withinDownloadDeadline(timeoutMs: Long, transfer: suspend () -> T?): T? =
    try {
        withTimeoutOrNull(timeoutMs) { transfer() }
    } catch (failure: HitFailure) {
        if (failure.code == "TIMEOUT" || failure.code == "SPACE_DOWNLOAD_TIMEOUT") null else throw failure
    }

internal data class FileFilter(val type: String?, val since: Long?, val query: String?)

internal sealed interface HitDownloadRequest {
    data class Explicit(val refs: List<String>, val chat: String?) : HitDownloadRequest
    data class Batch(val chat: String, val filter: FileFilter) : HitDownloadRequest
}

internal fun downloadRequest(args: JSONObject): HitDownloadRequest {
    val chat = text(args, "chat")
    if (!args.has("files")) {
        if (chat == null) throw HitFailure("INVALID_ARGS", "请在 files 中填写文件编号或引用，或填写 chat 按会话下载。")
        return HitDownloadRequest.Batch(chat, fileFilter(args))
    }
    val files = args.optJSONArray("files")
    if (files == null || files.length() == 0) {
        throw HitFailure("INVALID_ARGS", "请在 files 中至少填写一个文件编号（如 #25）或文件引用。")
    }
    val refs = List(files.length()) { index ->
        (files.opt(index) as? String)?.trim()?.takeIf { it.isNotEmpty() && it.length <= 4096 }
            ?: throw HitFailure("INVALID_ARGS", "请把 files 的第 ${index + 1} 项改为有效的文件编号或引用，可用 hit_files 查询。")
    }
    return HitDownloadRequest.Explicit(refs, chat)
}

private fun text(args: JSONObject, name: String, required: Boolean = false): String? {
    if (!args.has(name) && !required) return null
    return (args.opt(name) as? String)?.trim()?.takeIf { it.isNotEmpty() && it.length <= 512 }
        ?: throw HitFailure("INVALID_ARGS", "$name 需要 1–512 个字符")
}

private fun fileFilter(args: JSONObject): FileFilter {
    val type = text(args, "type")
    if (type != null && type !in HitInventory.types) throw HitFailure("INVALID_ARGS", "请使用工具说明中的文件类型")
    return FileFilter(type, text(args, "since")?.let { parseTime(it, allowCursor = false).time }, text(args, "query"))
}

internal fun hitFileNumber(ref: String): Long? = ref.removePrefix("#").toLongOrNull()

internal data class LocatedHitFile(val file: HitFile, val chatKey: String)
internal data class ExplicitFileSelection(val files: List<HitFile>, val skipped: List<String>)

internal fun selectExplicitFiles(refs: List<String>, chat: Chat?, lookup: (String) -> LocatedHitFile?): ExplicitFileSelection {
    val skipped = mutableListOf<String>()
    val files = refs.distinct().mapNotNull { ref ->
        val located = lookup(ref)
        when {
            located == null -> {
                skipped += "找不到文件 ${ref.take(80)}。请用 hit_files 或 hit_messages 刷新清单后重试。"
                null
            }
            chat != null && hitFileNumber(ref) != null && located.chatKey != chat.key -> {
                skipped += "文件 #${located.file.number} 属于会话 ${located.chatKey}，与指定的「${chat.name}」（${chat.key}）不一致。" +
                    "请用 hit_files 查询指定会话的编号，或把 chat 改为 ${located.chatKey} 后重试。"
                null
            }
            else -> located.file
        }
    }.distinctBy { it.ref }
    return ExplicitFileSelection(files, skipped)
}

internal class HitTools(
    context: Context,
    private val wake: suspend () -> String?,
) {
    private val mirror = HitMirror(context)
    private val source = HitSource(mirror)
    private val mutex = Mutex()
    private val transferDir = File(context.cacheDir, "hit-transfer")
    private var cleaned = false

    suspend fun clear() = withContext(Dispatchers.IO) { mutex.withLock { mirror.clear() } }
    suspend fun stats() = withContext(Dispatchers.IO) { mirror.stats() }

    suspend fun pollSource(link: HitLink, scope: HitSourceScope, active: () -> Boolean, onStaged: suspend () -> Unit) =
        withContext(Dispatchers.IO) {
            val bridge = BinderHit(requireNotNull(link.bridge), SystemClock.elapsedRealtime() + 37_000,
                requireNotNull(link.readiness))
            source.poll(bridge, scope, active, ::prepareSourceAccount, onStaged)
        }

    private fun prepareSourceAccount(hash: String): Boolean {
        if (mirror.matchesAccount(hash)) return true
        if (!mutex.tryLock()) return false
        try {
            mirror.ensureAccount(hash)
            return true
        } finally {
            mutex.unlock()
        }
    }

    suspend fun pendingSource(scope: HitSourceScope) = withContext(Dispatchers.IO) { mirror.pendingSource(scope) }

    suspend fun finishSourceDelivery(number: Long) = withContext(Dispatchers.IO) { mirror.finishSourceDelivery(number) }

    suspend fun execute(call: HubFrame.Call, pairing: Pairing, enabled: () -> Boolean): ToolOutput =
        withContext(Dispatchers.IO) {
            val isDownload = call.tool == "hit_download"
            fun fail(code: String, message: String): ToolOutput =
                if (isDownload) output("失败。$message", "", true) else failure(code, message)
            if (call.adapter != HitInventory.ID || !enabled()) {
                return@withContext fail("PLUGIN_OFF", "哈工大插件未启用。请在网页「设置 → 节点」启用后重试。")
            }
            if (call.effect != null && call.effect != "read") {
                return@withContext fail("EFFECT_MISMATCH",
                    "Brain 请求的效果与哈工大工具声明的只读权限不一致，节点未执行。请让用户在网页「设置 → 节点」检查插件，刷新工具列表后重试。")
            }
            var connection: BinderHit? = null
            val owner = Any()
            val result = try {
                val args = call.args as? JSONObject ?: throw HitFailure("INVALID_ARGS", "工具参数必须是对象")
                val request = if (isDownload) downloadRequest(args) else null
                if (call.tool == "hit_search") {
                    lockTool(owner)
                    if (!enabled()) throw HitFailure("PLUGIN_OFF", "哈工大插件未启用")
                    return@withContext search(args)
                }
                val deadline = SystemClock.elapsedRealtime() + 105_000
                val bridge = connect(deadline)
                connection = bridge
                // 桥接正在执行工具时，普通状态查询沿用短排队。已有的 IM 恢复则可直接加入。
                if (mutex.isLocked && !bridge.isCheckingReadiness) lockTool(owner)
                val account = bridge.readyAccount()
                if (!mutex.holdsLock(owner)) lockTool(owner)
                if (!enabled()) {
                    return@withContext fail("PLUGIN_OFF", "哈工大插件未启用。请在网页「设置 → 节点」启用后重试。")
                }
                mirror.ensureAccount(nodeHash(account))
                when (call.tool) {
                    "hit_chats" -> chatList(bridge, args)
                    "hit_messages" -> messages(bridge, args, deadline)
                    "hit_files" -> files(bridge, args, deadline)
                    "hit_download" -> download(bridge, requireNotNull(request), pairing, deadline)
                    else -> failure("UNKNOWN_TOOL", "工具名称无法识别。请使用 hit_chats、hit_messages、hit_search、hit_files 或 hit_download。")
                }
            } catch (e: CancellationException) { throw e }
            catch (e: HitFailure) { fail(e.code, guidance(e)) }
            catch (_: org.json.JSONException) { fail("INVALID_ARGS", "请按工具说明检查参数后重试。") }
            catch (e: Exception) {
                android.util.Log.e("AlterHit", "tool ${call.tool} failed", e)
                fail("NODE_ERROR", "节点处理失败。请在网页「设置 → 节点」查看哈工大插件状态后重试。")
            } finally {
                // 超时可能刚好发生在拿到锁之后，此时仍需释放这次调用持有的锁。
                if (mutex.holdsLock(owner)) mutex.unlock(owner)
            }
            connection?.recoveryNotice?.let { result.copy(text = result.text + "\n\n" + it) } ?: result
        }

    private suspend fun lockTool(owner: Any) {
        if (withTimeoutOrNull(2_000) { mutex.lock(owner) } == null) throw HitFailure("BUSY", "哈工大插件忙，请稍后重试。")
    }

    private suspend fun connect(deadline: Long): BinderHit {
        var link = HitConnection.state.value
        if (link.bridge == null) {
            val attempt = wake()
            val wait = minOf(14_000L, remaining(deadline, 10_000L))
            link = withTimeoutOrNull(wait) { HitConnection.state.first { it.bridge != null } } ?: run {
                val description = if (attempt == "running") "哈工大主进程已运行，但 hook 未注册"
                    else "哈工大 App 未运行或未完成后台启动"
                throw HitFailure("APP_UNAVAILABLE", "$description。后台启动检查结果：${attempt ?: "已尝试启动"}，等待 ${(wait + 999) / 1_000} 秒后仍未连接。请检查 Vector 模块和作用域，必要时手动打开哈工大 App")
            }
        }
        if (link.kind == "hook_error") throw HitFailure("HOOK_ERROR", link.detail ?: "哈工大 hook 自检失败")
        return BinderHit(requireNotNull(link.bridge), deadline, requireNotNull(link.readiness))
    }

    private data class Directory(val chats: List<Chat>, val warning: String?)

    private suspend fun directory(bridge: BinderHit): Directory {
        val payload = bridge.call("chats", json())
        val chats = linkedMapOf<String, Chat>()
        for (item in payload.getJSONArray("groups").objects() + payload.getJSONArray("recent").objects()) {
            val id = item.getString("id")
            val type = item.getInt("type")
            val key = "$type:$id"
            val previous = chats[key]
            chats[key] = Chat(id, type, previous?.name ?: item.string("name") ?: id,
                item.optBoolean("team") || previous?.team == true, item.string("groupSpaceId") ?: previous?.spaceId,
                if (item.has("unread")) item.getInt("unread") else previous?.unread,
                if (item.has("mention")) item.getBoolean("mention") else previous?.mention,
                item.optLong("lastTime").takeIf { it > 0 } ?: previous?.lastTime,
                item.string("summary") ?: previous?.summary,
            )
        }
        val list = chats.values.toList()
        mirror.saveChats(list)
        return Directory(list, payload.string("warning"))
    }

    private suspend fun chatList(bridge: BinderHit, args: JSONObject): ToolOutput {
        val directory = directory(bridge)
        val query = text(args, "query")
        val unread = flag(args, "unread_only")
        val mentions = flag(args, "mentions_only")
        val chats = directory.chats.filter {
            (query == null || it.id.contains(query, true) || it.name.contains(query, true)) &&
                (!unread || (it.unread ?: 0) > 0) && (!mentions || it.mention == true)
        }.sortedWith(compareByDescending<Chat> { it.lastTime ?: 0L }.thenBy { it.name })
        val notes = buildList {
            if (directory.warning != null) add("远程最近会话暂不可用，展示群目录和本机最近会话。")
            if (directory.chats.any { it.unread == null || (it.type == 2 && it.mention == null) }) {
                add("部分会话的未读数或 @我状态未知，对应筛选只纳入已知满足条件的会话。")
            }
            if (chats.size > 200) add("本次列出前 200 个会话，请用 query 缩小范围。")
        }
        val rows = chats.take(200).joinToString("\n", transform = ::chatListRow)
        return output(if (chats.isEmpty()) "空结果。可放宽 query 或筛选后重试。"
            else "成功。找到 ${chats.size} 个会话，可用会话 ID 调用 hit_messages 或 hit_files。",
            (notes + rows).filter { it.isNotBlank() }.joinToString("\n"))
    }

    private fun resolve(directory: Directory, input: String) = requireChat(matchChat(directory.chats, input))

    private fun requireChat(match: ChatMatch): Chat = when (match) {
        is ChatMatch.Found -> match.chat
        is ChatMatch.Multiple -> throw HitFailure("AMBIGUOUS_CHAT", "请从候选中选一个会话 ID\n" + candidates(match.chats))
        is ChatMatch.Missing -> throw HitFailure("CHAT_NOT_FOUND", "请尝试相近会话的 ID 或运行 hit_chats\n" + candidates(match.suggestions))
    }

    private fun candidates(chats: List<Chat>) = chats.take(12).joinToString("\n") { "${it.name} · ${it.key}" }

    private fun search(args: JSONObject): ToolOutput {
        val query = requireNotNull(text(args, "query", required = true))
        val chat = text(args, "chat")?.let { resolve(Directory(mirror.localChats(), null), it) }
        val filter = HitSearchFilter(query, chat, text(args, "since")?.let(::parseSearchBound),
            text(args, "before")?.let(::parseSearchBound), limit(args))
        return ToolOutput(searchText(mirror.search(filter), filter))
    }

    private suspend fun messages(bridge: BinderHit, args: JSONObject, deadline: Long): ToolOutput {
        val requested = text(args, "chat", true)!!
        val filter = MessageFilter(time(args, "since"), time(args, "before"), limit(args), text(args, "query"))
        val chat = resolve(directory(bridge), requested)
        val warning = sync(bridge, chat, minOf(remaining(deadline, 5_000), 80_000))
        val window = mirror.messages(chat, filter)
        val formatted = messageText(chat, boundedMessages(window, filter.since != null && filter.before == null),
            mirror.count(chat), warning = warning?.let { "消息同步未完成 [${it.code}]。${guidance(it)}" })
        return ToolOutput(formatted, warning != null && window.rows.isEmpty())
    }

    private suspend fun sync(bridge: BinderHit, chat: Chat, budget: Long): HitFailure? = try {
        val done = withTimeoutOrNull(budget) { HitHistory(mirror, bridge).sync(chat); true }
        if (done == true) null else HitFailure("SYNC_IN_PROGRESS", "已保存同步进度，请重试同一请求继续同步。")
    } catch (e: HitFailure) {
        if (e.code in setOf("NOT_LOGGED_IN", "IM_NOT_READY", "IM_ACCOUNT_CHANGED", "HOOK_ERROR", "BRIDGE_LOST")) throw e
        e
    }

    private data class FileSelection(val files: List<HitFile>, val warning: String?)

    private suspend fun selected(bridge: BinderHit, chat: Chat, filter: FileFilter, deadline: Long): FileSelection {
        val warnings = mutableListOf<HitFailure>()
        sync(bridge, chat, minOf(remaining(deadline, 27_000), 65_000))?.let { warnings += it }
        if (chat.type == 2 && chat.spaceId != null) {
            try {
                if (withTimeoutOrNull(minOf(remaining(deadline, 12_000), 25_000)) { syncSpace(bridge, chat); true } == null)
                    warnings += HitFailure("SPACE_TIMEOUT", "群空间同步超时。请稍后重试以继续同步。")
            } catch (e: HitFailure) {
                if (e.code in setOf("NOT_LOGGED_IN", "IM_NOT_READY", "IM_ACCOUNT_CHANGED", "HOOK_ERROR", "BRIDGE_LOST")) throw e
                warnings += e
            }
        }
        val files = deduplicateFiles(mirror.files(chat)) {
            (filter.type == null || filter.type == it.category) &&
                (filter.since == null || it.time >= filter.since) &&
                (filter.query == null || it.name.contains(filter.query, true))
        }
        val warning = warnings.takeIf { it.isNotEmpty() }?.let {
            "文件同步未完成。" + it.distinctBy { error -> error.code }.joinToString(" ") { error ->
                "[${error.code}] ${guidance(error)}"
            }
        }
        return FileSelection(files, warning)
    }

    private suspend fun syncSpace(bridge: BinderHit, chat: Chat) {
        mirror.beginSpace(chat)
        while (true) {
            val folder = mirror.nextFolder(chat) ?: break
            val page = bridge.call("space", json("groupId" to chat.id, "folderId" to folder.id, "limit" to 100, "offset" to folder.offset))
            val entries = page.getJSONArray("entries").objects().filter { it.string("id") != null }
            val children = entries.filter { it.getBoolean("folder") }.map { it.getString("id") }
            val files = entries.filterNot { it.getBoolean("folder") }.map { it.hitFile(it.optLong("time")) }
            val signature = (children.map { "folder:$it" } + files.map { it.ref }).sorted().joinToString("|")
            val next = if (page.has("nextOffset")) page.getInt("nextOffset") else null
            if (next != null && (next <= folder.offset || signature == folder.signature)) {
                throw HitFailure("SPACE_STALLED", "群空间分页游标未推进")
            }
            mirror.saveSpacePage(chat, folder, files, children, next, signature)
        }
        mirror.finishSpace(chat)
    }

    private suspend fun files(bridge: BinderHit, args: JSONObject, deadline: Long): ToolOutput {
        val chat = resolve(directory(bridge), text(args, "chat", true)!!)
        val result = selected(bridge, chat, fileFilter(args), deadline)
        val rows = result.files.map(::fileListRow)
        val display = fitRows(rows)
        val guide = if (display.size < rows.size) "\n本次显示前 ${display.size} 个。用 type、since、query 缩小结果，或用筛选条件直接调用 hit_download。" else ""
        val status = when {
            result.warning != null -> "部分同步。${result.warning}"
            result.files.isEmpty() -> "空结果。可以调整 type、since 或 query。"
            else -> "成功。可用文件编号或 fileRef 调用 hit_download。"
        }
        return output(status, "${chat.name} · 本地匹配 ${result.files.size} 个文件\n${display.joinToString("\n")}$guide")
    }

    private suspend fun download(bridge: BinderHit, request: HitDownloadRequest, pairing: Pairing, deadline: Long): ToolOutput {
        val skipped = mutableListOf<String>()
        val selection = when (request) {
            is HitDownloadRequest.Explicit -> {
                val chat = request.chat?.takeIf { request.refs.any { hitFileNumber(it) != null } }
                    ?.let { input ->
                        val local = matchChat(mirror.localChats(), input)
                        if (local is ChatMatch.Missing) resolve(directory(bridge), input) else requireChat(local)
                    }
                val explicit = selectExplicitFiles(request.refs, chat, mirror::file)
                skipped += explicit.skipped
                FileSelection(explicit.files, null)
            }
            is HitDownloadRequest.Batch -> {
                val chat = resolve(directory(bridge), request.chat)
                selected(bridge, chat, request.filter, deadline)
            }
        }
        val syncWarning = selection.warning
        val budget = BatchBudget()
        val candidates = selection.files.filter { file ->
            if (file.size <= MAX_FILE_BYTES) true else {
                skipped += "${fileLabel(file)}。$FILE_TOO_LARGE_GUIDANCE"
                false
            }
        }
        if (candidates.isNotEmpty()) {
            if (!cleaned) {
                transferDir.listFiles()?.forEach { it.delete() }
                cleaned = true
            }
            check(transferDir.isDirectory || transferDir.mkdirs())
        }
        val uploaded = mutableListOf<String>()
        val receipts = mutableListOf<String>()
        var pending = emptyList<HitFile>()
        for ((i, file) in candidates.withIndex()) {
            val decision = budget.decide(file.size)
            if (decision == BatchBudget.Decision.NEXT_BATCH || remaining(deadline, 2_000) < 2_000) {
                pending = candidates.drop(i)
                break
            }
            val result = try {
                withinDownloadDeadline(remaining(deadline, 2_000)) {
                    transfer(bridge, file, pairing, budget, deadline - 2_000)
                }
            } catch (e: HitFailure) {
                if (e.code == "IM_ACCOUNT_CHANGED") throw e
                skipped += "${fileLabel(file)}。${guidance(e)}"
                continue
            }
            if (result == null) {
                pending = candidates.drop(i)
                break
            }
            budget.uploaded(result.bytes)
            uploaded += result.id
            receipts += "${fileLabel(file)} · 已上传 ${sizeLabel(result.bytes)}"
        }
        val status = when {
            pending.isNotEmpty() || syncWarning != null -> "部分完成。"
            uploaded.isNotEmpty() && skipped.isNotEmpty() -> "部分成功。可使用已上传附件，按下方提示处理未上传文件。"
            uploaded.isNotEmpty() -> "成功。可使用已上传的 Brain 附件。"
            skipped.isNotEmpty() -> "下载失败。请按下方提示处理后再试。"
            else -> "空结果。请调整筛选或用 hit_files 查找文件。"
        }
        val body = buildList {
            add("已上传 ${uploaded.size} 个，未上传 ${skipped.size} 个，待续 ${pending.size} 个。")
            addAll(receipts)
            addAll(skipped.take(48))
            if (skipped.size > 48) add("另有 ${skipped.size - 48} 个失败，缩小筛选后重试。")
            if (syncWarning != null) add(syncWarning)
            if (pending.isNotEmpty()) {
                add("下一批调用 hit_download，files 传入余下编号 ${JSONArray(pending.take(100).map { "#${it.number}" })}。")
                if (pending.size > 100) add("回执列出接下来 100 个编号。可在 hit_files 中按相同条件找出其余编号，按原顺序继续。")
            }
        }.joinToString("\n")
        return output(status, body, uploaded.isEmpty() && skipped.isNotEmpty() && pending.isEmpty(), uploaded)
    }

    private data class Upload(val id: String, val bytes: Long)

    private suspend fun transfer(
        bridge: BinderHit, file: HitFile, pairing: Pairing, budget: BatchBudget, deadline: Long,
    ): Upload? {
        val cache = File.createTempFile("part-", ".bin", transferDir)
        try {
            val response = bridge.download(file.ref, cache, deadline)
            val size = cache.length()
            if (size != response.optLong("size", -1)) throw HitFailure("SIZE_MISMATCH", "缓存大小与桥接回执不一致，请重试")
            when (budget.decide(size)) {
                BatchBudget.Decision.NEXT_BATCH -> return null
                BatchBudget.Decision.TOO_LARGE -> throw HitFailure("FILE_TOO_LARGE", "超过 25 MiB")
                BatchBudget.Decision.INCLUDE -> Unit
            }
            val name = response.string("name") ?: file.name
            val mime = response.string("mime")?.toMediaTypeOrNull()
            val request = Request.Builder().url(pairing.server + NodeProtocol.ATTACHMENTS)
                .header("Authorization", "Bearer ${pairing.token}").header("X-Alter-Adapter-Id", HitInventory.ID)
                .header("X-Alter-Filename", android.net.Uri.encode(name.take(512)))
                .post(cache.asRequestBody(mime)).build()
            return try {
                attachmentHttp.newCall(request).await {
                    if (it.code != 201) throw HitFailure("UPLOAD_HTTP_${it.code}", "Brain 上传失败，请检查节点连接后重试")
                    val id = JSONObject(it.body?.string().orEmpty()).getString("id")
                    UUID.fromString(id)
                    Upload(id, size)
                }
            } catch (e: IOException) {
                android.util.Log.w("AlterHit", "Brain attachment upload failed, exception=" + e.javaClass.simpleName)
                throw HitFailure("UPLOAD_IO", "无法连到 Brain，请检查网络后重试")
            }
            catch (_: org.json.JSONException) { throw HitFailure("UPLOAD_REPLY", "Brain 未返回有效附件 ID") }
            catch (_: IllegalArgumentException) { throw HitFailure("UPLOAD_REPLY", "Brain 未返回有效附件 ID") }
        } finally { cache.delete() }
    }

    private fun remaining(deadline: Long, reserve: Long) = (deadline - SystemClock.elapsedRealtime() - reserve).coerceAtLeast(1)
    private fun flag(args: JSONObject, name: String): Boolean =
        if (args.has(name)) (args.opt(name) as? Boolean ?: throw HitFailure("INVALID_ARGS", "$name 必须是布尔值")) else false
    private fun time(args: JSONObject, name: String) = text(args, name)?.let(::parseTime)
    private fun limit(args: JSONObject): Int {
        if (!args.has("limit")) return 30
        val value = args.opt("limit") as? Number
        val n = value?.toInt()
        if (n == null || n !in 1..200 || n.toDouble() != value.toDouble()) throw HitFailure("INVALID_ARGS", "limit 必须为 1–200 的整数")
        return n
    }
    private fun output(status: String, body: String, error: Boolean = false, attachments: List<String> = emptyList()) =
        ToolOutput("状态：$status" + if (body.isBlank()) "" else "\n$body", error, attachments)
    private fun failure(code: String, message: String) = output("失败 [$code]。$message", "", true)

    private fun guidance(error: HitFailure): String = when (error.code) {
        "BUSY" -> "哈工大桥接忙，请稍后重试。"
        "CANCELLED" -> "哈工大桥接已取消本次操作。如仍需结果，请重新调用。"
        "FORBIDDEN" -> "哈工大桥接拒绝了本次操作。请检查 Alter 与 Vector 模块的安装和作用域，重启哈工大 App 后重试。"
        "HIT_FAILURE" -> "哈工大 App 未能完成本次操作。请确认 App 可正常打开，再重试。"
        "PAGE_TOO_LARGE" -> "哈工大 App 返回的数据超过桥接上限。请在哈工大 App 中查看该会话或文件。"
        "NOT_LOGGED_IN" -> "哈工大 App 尚未登录。请打开 App 完成登录后重试。"
        "IM_NOT_READY" -> "${error.message}。请在哈工大 App 确认网络和会话列表已加载，再重试。"
        "HOOK_ERROR" -> "哈工大 hook 自检失败（${error.message}）。请检查 Vector 作用域和当前 App 版本（已验证 ${HitWire.VERIFIED}），重启 App 后重试。"
        "BRIDGE_LOST" -> "哈工大 App 的桥接已断开，等它重启后重试。"
        "TIMEOUT" -> "哈工大 App 响应超时，请确认网络后重试。"
        "INVALID_ARGS" -> "${error.message.trimEnd('。')}。请按工具说明修改参数后重试。"
        "FILE_NOT_FOUND", "INVALID_REF" -> "哈工大 App 找不到该文件。请用 hit_files 或 hit_messages 刷新文件编号后重试。"
        "FILE_TOO_LARGE" -> FILE_TOO_LARGE_GUIDANCE
        "UPLOAD_REPLY" -> "Brain 未返回有效附件 ID。请检查 Brain 服务状态后重试。"
        "SPACE_PERMISSION_DENIED" -> "哈工大 App 未确认下载权限。请在群空间确认文件访问权限。"
        "SPACE_PERMISSION_TIMEOUT" -> "群空间权限检查超时。请检查网络和群空间后重试。"
        "SPACE_PERMISSION_QUERY_FAILED" -> "哈工大 App 无法查询群空间下载权限。请检查网络并确认群空间可访问后重试。"
        "SPACE_DOWNLOAD_REQUEST_FAILED" -> "哈工大 App 未能取得群空间文件内容。请确认网络与群空间可用后重试。"
        "SPACE_DOWNLOAD_TIMEOUT" -> "群空间文件下载超时。请检查网络和群空间后重试。"
        "DOWNLOAD_PENDING", "SPACE_DOWNLOAD_PENDING" -> "App 中已有待确认的下载，请等待完成或重启哈工大 App 后重试。"
        "NO_LOCAL_FILE", "DECRYPT_FAILED", "DOWNLOAD_IO" -> "节点未能读取文件内容。请在哈工大 App 中确认文件仍可打开后重试。"
        "INVALID_DATE", "AMBIGUOUS_CHAT", "CHAT_NOT_FOUND", "APP_UNAVAILABLE", "IM_ACCOUNT_CHANGED",
        "SIZE_MISMATCH", "UPLOAD_IO", "SYNC_IN_PROGRESS", "SPACE_TIMEOUT", HitWire.SPACE_NOT_INITIALIZED -> error.message
        else -> if (error.code.startsWith("UPLOAD_HTTP_")) error.message
            else "哈工大 App 未能完成本次操作。请在 App 中确认会话或文件可正常打开后重试。"
    }
}
