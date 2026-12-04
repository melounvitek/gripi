package dev.gripi.android

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

// Where a page's link goes, like electron/navigation.js: within its server, to another server's tab, or to the browser.
sealed interface Route {
    data object InPlace : Route
    data class ToServer(val id: String) : Route
    data object ToBrowser : Route
}

// The id stays while the server keeps its origin. It names the server's WebView profile, which holds its login.
data class Server(val id: String, val name: String, val url: String) {
    // The page at a path on the server, which a notification names, and nothing for anything else.
    fun page(path: String): String? {
        val page = runCatching { URI(url).resolve(path).toString() }.getOrNull()
        return page?.takeIf { path.startsWith("/") && origin(it) == origin(url) }
    }
}

// The servers in the order of their tabs, and the one in front, normalized like electron/gateway_config.js.
data class ServerList(val servers: List<Server> = emptyList(), val activeId: String? = null) {
    val active: Server? get() = byId(activeId)

    fun byId(id: String?) = servers.firstOrNull { it.id == id }

    fun add(url: String, name: String, id: String): ServerList? {
        val server = server(id, url, name) ?: return null
        return ServerList(servers + server, server.id)
    }

    // A server moved to another origin is another server, with a login of its own.
    fun edit(id: String, url: String, name: String, newId: String): ServerList? {
        val old = byId(id) ?: return null
        val server = server(if (origin(url) == origin(old.url)) id else newId, url, name) ?: return null
        return ServerList(servers.map { if (it.id == id) server else it }, if (activeId == id) server.id else activeId)
    }

    fun remove(id: String) = ServerList(servers.filterNot { it.id == id }).withActive(activeId)

    fun move(id: String, by: Int): ServerList {
        val from = servers.indexOfFirst { it.id == id }
        val to = from + by
        if (from == -1 || to !in servers.indices) return this
        return copy(servers = servers.toMutableList().apply { add(to, removeAt(from)) })
    }

    fun activate(id: String) = withActive(id)

    // Whether another server is on the URL's host, with which it would share cookies without profiles of their own.
    fun sharesHost(url: String, exceptId: String?): Boolean {
        val host = normalizeUrl(url)?.let { URI(it).host } ?: return false
        return servers.any { it.id != exceptId && URI(it.url).host == host }
    }

    fun route(url: String, fromId: String): Route {
        val target = origin(url) ?: return Route.ToBrowser
        if (target == byId(fromId)?.url?.let(::origin)) return Route.InPlace
        // Cloudflare Access ties its login to cookies set in the page that it returns to.
        if (target.startsWith("https://") && URI(target).host.endsWith(".cloudflareaccess.com")) return Route.InPlace
        return servers.firstOrNull { origin(it.url) == target }?.let { Route.ToServer(it.id) } ?: Route.ToBrowser
    }

    fun toJson(): String = JSONObject()
        .put("servers", JSONArray(servers.map { JSONObject().put("id", it.id).put("name", it.name).put("url", it.url) }))
        .put("activeId", activeId)
        .toString()

    private fun withActive(id: String?) = copy(activeId = (byId(id) ?: servers.firstOrNull())?.id)

    companion object {
        fun fromJson(json: String?): ServerList {
            val data = runCatching { JSONObject(json!!) }.getOrNull() ?: return ServerList()
            val entries = data.optJSONArray("servers") ?: JSONArray()
            val servers = (0 until entries.length()).mapNotNull { index ->
                entries.optJSONObject(index)?.let { server(it.optString("id"), it.optString("url"), it.optString("name")) }
            }
            return ServerList(servers).withActive(data.optString("activeId"))
        }
    }
}

private fun server(id: String, url: String, name: String): Server? {
    val normalizedUrl = normalizeUrl(url) ?: return null
    if (id.isBlank()) return null
    return Server(id, name.trim().ifEmpty { defaultName(normalizedUrl) }, normalizedUrl)
}

// gripi-office for gripi-office.tail8fd8b2.ts.net, and the whole address for an IP address.
private fun defaultName(url: String): String {
    val host = URI(url).host
    return if (host.startsWith("[") || host.matches(Regex("""\d+(\.\d+){3}"""))) host else host.substringBefore('.')
}

// The instance name that the Gripi server at the URL tells in its web app manifest, which needs no login, or null when it
// doesn't tell it in time. It follows no redirect, which could lead to another server. Not on Android's main thread.
fun fetchInstanceName(url: String): String? = runCatching {
    val connection = URL(URL(url), "/manifest.webmanifest").openConnection() as HttpURLConnection
    try {
        connection.connectTimeout = 3000
        connection.readTimeout = 3000
        connection.instanceFollowRedirects = false
        if (connection.responseCode != 200) return@runCatching null
        // The timeouts bound each wait, so a server that keeps sending gets 3 seconds and 64 KB in all.
        val deadline = System.nanoTime() + 3_000_000_000
        val input = connection.inputStream
        val manifest = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val read = input.read(buffer)
            if (read == -1) break
            manifest.write(buffer, 0, read)
            if (manifest.size() > 65536 || System.nanoTime() > deadline) return@runCatching null
        }
        instanceName(manifest.toString(Charsets.UTF_8.name()))
    } finally {
        connection.disconnect()
    }
}.getOrNull()

fun instanceName(manifest: String): String? = runCatching { JSONObject(manifest).opt("gripi_instance_name") as? String }.getOrNull()

// Null for anything but an http or https URL with a host.
fun normalizeUrl(candidate: String): String? {
    val uri = runCatching { URI(candidate.trim()) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase()
    val host = uri.host?.lowercase()
    if (scheme !in listOf("http", "https") || host.isNullOrEmpty()) return null
    val port = if (uri.port == -1 || uri.port == (if (scheme == "https") 443 else 80)) "" else ":${uri.port}"
    return "$scheme://$host$port${uri.rawPath.ifEmpty { "/" }}${uri.rawQuery?.let { "?$it" } ?: ""}"
}

fun origin(url: String) = normalizeUrl(url)?.let { URI(it).run { "$scheme://$rawAuthority" } }
