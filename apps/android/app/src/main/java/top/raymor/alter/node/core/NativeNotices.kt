package top.raymor.alter.node.core

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import org.json.JSONObject
import top.raymor.alter.node.ui.NoticeActivity
import org.json.JSONArray

internal class NativeNotices(private val app: Context) {
    companion object {
        // Pending intents contain IDs only. Resolve against the latest sync, including disabled/expiry changes.
        private var current = emptyMap<String, JSONObject>()
        fun lookup(id: String) = current[id]?.takeIf {
            it.optLong("expiresAt", Long.MAX_VALUE) > System.currentTimeMillis()
        }

        // While the app is on screen its web layer already shows live notices; a heads-up on top would be a duplicate.
        @Volatile private var foreground = false
        private var active: NativeNotices? = null
        fun foreground(value: Boolean) {
            foreground = value
            active?.let { it.sync(it.last) }
        }
    }

    init { active = this }
    private var last = JSONArray()

    private fun pending(id: String, actionId: String? = null): PendingIntent {
        val intent = Intent(app, NoticeActivity::class.java).apply {
            data = Uri.Builder().scheme("alter").authority("notice").appendPath(id)
                .apply { if (actionId != null) appendPath(actionId) }.build()
        }
        return PendingIntent.getActivity(app, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    }

    private val manager = app.getSystemService(NotificationManager::class.java)
    private val shown = mutableMapOf<String, String>()
    private val channel = "alter.native"
    // Ongoing notices with actions (e.g. a ringing call) need heads-up on every device, so they get their own
    // high-importance channel instead of inheriting whatever the OS or the user set for ordinary notices.
    private val liveChannel = "alter.live"

    @Synchronized fun sync(items: JSONArray) {
        last = items
        manager.createNotificationChannel(NotificationChannel(channel, "插件通知", NotificationManager.IMPORTANCE_HIGH))
        manager.createNotificationChannel(NotificationChannel(liveChannel, "实时通知", NotificationManager.IMPORTANCE_HIGH))
        val now = System.currentTimeMillis()
        val live = items.objects().filter { it.optLong("expiresAt", Long.MAX_VALUE) > now }
            .associateBy { it.getString("id") }
        current = live
        shown.keys.retainAll(live.keys)
        if (!manager.areNotificationsEnabled()) return
        for (notice in manager.activeNotifications) {
            if (notice.notification.channelId in listOf(channel, liveChannel) && notice.tag !in live) manager.cancel(notice.tag, notice.id)
        }
        for ((id, item) in live) {
            val actions = item.actions()
            val ongoing = item.optBoolean("ongoing")
            if (foreground && ongoing && actions.isNotEmpty()) {
                if (shown.remove(id) != null) manager.cancel(id, 2)
                continue
            }
            val title = item.getString("title")
            val snapshot = item.toString()
            if (shown[id] == snapshot) continue
            val builder = Notification.Builder(app, if (ongoing && actions.isNotEmpty()) liveChannel else channel).setSmallIcon(android.R.drawable.sym_action_chat)
                .setContentTitle(title).setContentText(item.string("body")).setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE).setOngoing(ongoing)
                .setAutoCancel(!ongoing)
            if (actions.isNotEmpty()) {
                builder.setContentIntent(pending(id))
                for (action in actions.filter { it.enabled }.sortedBy { it.style !in listOf("primary", "danger") }.take(3)) {
                    val button = Notification.Action.Builder(null, action.label, pending(id, action.id))
                    if (android.os.Build.VERSION.SDK_INT >= 31) button.setAuthenticationRequired(true)
                    builder.addAction(button.build())
                }
            }
            if (item.has("expiresAt")) builder.setTimeoutAfter(item.getLong("expiresAt") - now)
            try {
                manager.notify(id, 2, builder.build())
                shown[id] = snapshot
            } catch (_: SecurityException) { return }
        }
    }
}
