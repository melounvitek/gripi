package dev.gripi.android

import android.content.Context

// The app's private storage.
class ServerStore(context: Context) {
    private val prefs = context.getSharedPreferences("servers", Context.MODE_PRIVATE)

    val list: ServerList get() = ServerList.fromJson(prefs.getString("list", null))

    // The WebView profiles of removed servers that are still to be deleted.
    var profilesToDelete: Set<String>
        get() = prefs.getStringSet("profilesToDelete", null).orEmpty().toSet()
        set(value) = prefs.edit().putStringSet("profilesToDelete", value).apply()

    // A removed server's profile, with its login, joins the ones to delete in the same write, so it can't be forgotten.
    fun save(newList: ServerList) {
        val removed = list.servers.filter { newList.byId(it.id) == null }.map { profileName(it.id) }
        prefs.edit().putString("list", newList.toJson()).putStringSet("profilesToDelete", profilesToDelete + removed).apply()
    }
}

fun profileName(id: String) = "gripi-$id"
