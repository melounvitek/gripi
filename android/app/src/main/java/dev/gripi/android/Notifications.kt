package dev.gripi.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import org.json.JSONObject

// What a server's push shows, as public/assets/web_push_worker.js shows it in a browser.
data class PushNotification(val title: String, val body: String, val tag: String, val url: String) {
    companion object {
        fun parse(payload: String): PushNotification? {
            val data = runCatching { JSONObject(payload) }.getOrNull() ?: return null
            val test = when (data.optString("type")) {
                "gripi-notification" -> false
                "gripi-notification-test" -> true
                else -> return null
            }
            fun text(name: String) = (data.opt(name) as? String)?.ifEmpty { null }
            return PushNotification(
                text("title") ?: "Gripi",
                if (data.optBoolean("plain")) text("body").orEmpty() else notificationPreview(text("body") ?: "Notifications are working."),
                text("tag") ?: if (test) "gripi-notification-test" else "gripi-notification",
                text("url") ?: if (test) "/notification-test" else "/",
            )
        }
    }
}

// Whether Android lets the app show notifications: they are on for the app and its channel.
fun Context.notificationsAllowed(): Boolean {
    val manager = getSystemService(NotificationManager::class.java)
    return manager.areNotificationsEnabled() && manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
}

// Each server's notification with a tag replaces its earlier one without alerting again, as the browser's do.
fun Context.show(server: Server, notification: PushNotification, outcome: String? = null) {
    val manager = getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(NotificationChannel(CHANNEL, "Notifications", NotificationManager.IMPORTANCE_HIGH))
    val key = "${server.id}:${notification.tag}"
    val tap = Intent(this, MainActivity::class.java)
        // Tells apart the intents, whose extras don't count, of the notifications that show at once.
        .setIdentifier(key)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        .putExtra(MainActivity.EXTRA_SERVER, server.id)
        .putExtra(MainActivity.EXTRA_URL, notification.url)
    val body = if (outcome == null) notification.body else "$outcome: ${notification.body}"
    manager.notify(
        key,
        0,
        Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.notification_badge)
            .setContentTitle(notification.title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setSubText(server.name)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(this, 0, tap, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
            .apply {
                if (outcome == null && notification.tag.matches(Regex("gripi-sudo-auto:[a-f0-9]{32}"))) {
                    val deny = Intent(this@show, DenySudoReceiver::class.java)
                        .setIdentifier(key)
                        .putExtra("server", server.id)
                        .putExtra("tag", notification.tag)
                        .putExtra("title", notification.title)
                        .putExtra("body", notification.body)
                        .putExtra("url", notification.url)
                    val action = PendingIntent.getBroadcast(this@show, 0, deny, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
                    addAction(Notification.Action.Builder(null, "Deny", action).build())
                }
            }
            .build(),
    )
}

private const val CHANNEL = "notifications"
