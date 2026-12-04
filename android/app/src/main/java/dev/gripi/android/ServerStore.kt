package dev.gripi.android

import android.content.Context

// The app's private storage.
class ServerStore(context: Context) {
    private val prefs = context.getSharedPreferences("servers", Context.MODE_PRIVATE)

    var list: ServerList
        get() = ServerList.fromJson(prefs.getString("list", null))
        set(value) = prefs.edit().putString("list", value.toJson()).apply()

    // The WebView profiles of removed servers that are still to be deleted.
    var profilesToDelete: Set<String>
        get() = prefs.getStringSet("profilesToDelete", null).orEmpty().toSet()
        set(value) = prefs.edit().putStringSet("profilesToDelete", value).apply()
}
