package dev.gripi.android

import android.app.Application
import android.content.Context
import android.os.Handler
import android.os.Looper

// The app's process, whose servers' notifications the activity and the push service share.
class App : Application() {
    lateinit var push: Push

    override fun onCreate() {
        super.onCreate()
        val prefs = getSharedPreferences("push", MODE_PRIVATE)
        val handler = Handler(Looper.getMainLooper())
        push = Push(
            UnifiedPushDistributor(this),
            { prefs.getString("registrations", null) },
            { prefs.edit().putString("registrations", it).apply() },
            ::notificationsAllowed,
        ) { delay, action -> handler.postDelayed(action, delay) }
    }
}

val Context.push get() = (applicationContext as App).push
