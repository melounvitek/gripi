package dev.gripi.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.webkit.CookieManager
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import kotlin.concurrent.thread

// Only the immutable notification action reaches this receiver, including when no page is open.
class DenySudoReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val server = ServerStore(context).list.byId(intent.getStringExtra("server")) ?: return
        val notification = PushNotification(
            intent.getStringExtra("title").orEmpty(), intent.getStringExtra("body").orEmpty(),
            intent.getStringExtra("tag") ?: return, intent.getStringExtra("url").orEmpty(),
        )
        // ProfileStore needs the main thread. Never substitute another profile's login.
        val cookies = runCatching {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                ProfileStore.getInstance().getProfile(profileName(server.id))?.cookieManager
            } else CookieManager.getInstance()
        }.getOrNull()
        val pending = goAsync()
        thread {
            try {
                val cookie = runCatching { cookies?.getCookie(server.page("/sudo/cancel")) }.getOrNull()
                context.show(server, notification, denySudo(server, notification.tag, cookie))
            } finally {
                pending.finish()
            }
        }
    }
}

// The destination is fixed by the configured server, not the notification's tap URL.
fun denySudo(server: Server, tag: String, cookie: String?): String = runCatching {
    val connection = URL(server.page("/sudo/cancel")).openConnection() as HttpURLConnection
    try {
        connection.connectTimeout = 3000
        connection.readTimeout = 3000
        connection.instanceFollowRedirects = false
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
        connection.setRequestProperty("Accept", "application/json")
        if (cookie != null) connection.setRequestProperty("Cookie", cookie)
        connection.outputStream.use { it.write("id=${URLEncoder.encode(tag, "UTF-8")}".toByteArray()) }
        if (connection.responseCode == 409) return "No longer pending — may have run"
        check(connection.responseCode == 200)
        // A login page can return 200 too. The gateway's confirmation fits in a few bytes.
        val input = connection.inputStream.bufferedReader()
        val reply = buildString {
            while (length < 256) {
                val ch = input.read()
                if (ch == -1) break
                append(ch.toChar())
            }
        }
        check(JSONObject(reply).opt("ok") == true)
        "Denied"
    } finally {
        connection.disconnect()
    }
}.getOrDefault("Denial not confirmed — may have run")
