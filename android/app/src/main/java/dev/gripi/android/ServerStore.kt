package dev.gripi.android

import android.content.Context

// The app's private storage.
class ServerStore(context: Context) {
    private val prefs = context.getSharedPreferences("servers", Context.MODE_PRIVATE)

    var list: ServerList
        get() = ServerList.fromJson(prefs.getString("list", null))
        set(value) = prefs.edit().putString("list", value.toJson()).apply()
}
