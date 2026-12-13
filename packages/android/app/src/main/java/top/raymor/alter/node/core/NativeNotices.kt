package top.raymor.alter.node.core

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import org.json.JSONArray

internal class NativeNotices(private val app: Context) {
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val shown = mutableMapOf<String, String>()
    private val channel = "alter.native"

    fun sync(items: JSONArray) {
        if (!manager.areNotificationsEnabled()) return
        manager.createNotificationChannel(NotificationChannel(channel, "插件通知", NotificationManager.IMPORTANCE_HIGH))
        val now = System.currentTimeMillis()
        val live = items.objects().filter { it.optLong("expiresAt", Long.MAX_VALUE) > now }
            .associateBy { it.getString("id") }
        shown.keys.retainAll(live.keys)
        for (notice in manager.activeNotifications) {
            if (notice.notification.channelId == channel && notice.tag !in live) manager.cancel(notice.tag, notice.id)
        }
        for ((id, item) in live) {
            val title = item.getString("title")
            val snapshot = item.toString()
            if (shown[id] == snapshot) continue
            val builder = Notification.Builder(app, channel).setSmallIcon(android.R.drawable.sym_action_chat)
                .setContentTitle(title).setContentText(item.string("body")).setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE).setOngoing(item.optBoolean("ongoing"))
                .setAutoCancel(!item.optBoolean("ongoing"))
            if (item.has("expiresAt")) builder.setTimeoutAfter(item.getLong("expiresAt") - now)
            try {
                manager.notify(id, 2, builder.build())
                shown[id] = snapshot
            } catch (_: SecurityException) { return }
        }
    }
}
