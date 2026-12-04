package dev.gripi.android

import org.junit.Assert.assertEquals
import org.junit.Test

class RouteTest {
    private val list = ServerList(
        listOf(
            Server("office", "office", "https://gripi-office.tail8fd8b2.ts.net/"),
            Server("mac", "jb-mac", "https://gripi-office.tail8fd8b2.ts.net:8443/"),
        ),
        "office",
    )

    @Test
    fun `links within the server stay in its page`() {
        assertEquals(Route.InPlace, list.route("https://gripi-office.tail8fd8b2.ts.net/?session=a.jsonl", "office"))
        assertEquals(Route.InPlace, list.route("https://GRIPI-office.tail8fd8b2.ts.net:443/hermes", "office"))
    }

    @Test
    fun `links to another server open on its tab`() {
        assertEquals(Route.ToServer("mac"), list.route("https://gripi-office.tail8fd8b2.ts.net:8443/?session=b.jsonl", "office"))
        assertEquals(Route.ToServer("office"), list.route("https://gripi-office.tail8fd8b2.ts.net/", "mac"))
    }

    @Test
    fun `Cloudflare Access logins stay in the page, which needs their cookies`() {
        assertEquals(Route.InPlace, list.route("https://team.cloudflareaccess.com/cdn-cgi/access/login", "office"))
        assertEquals(Route.InPlace, list.route("https://team.cloudflareaccess.com:8443/", "office"))
        assertEquals(Route.ToBrowser, list.route("http://team.cloudflareaccess.com/", "office"))
        assertEquals(Route.ToBrowser, list.route("https://cloudflareaccess.com.example.com/", "office"))
    }

    @Test
    fun `everything else opens in the browser`() {
        assertEquals(Route.ToBrowser, list.route("https://example.com/", "office"))
        assertEquals(Route.ToBrowser, list.route("https://gripi-office.tail8fd8b2.ts.net:9000/", "office"))
        assertEquals(Route.ToBrowser, list.route("http://gripi-office.tail8fd8b2.ts.net/", "office"))
        assertEquals(Route.ToBrowser, list.route("mailto:vit@example.com", "office"))
    }

    @Test
    fun `a notification opens its page only on its own server`() {
        val mac = list.byId("mac")!!

        assertEquals("https://gripi-office.tail8fd8b2.ts.net:8443/?session=b.jsonl", mac.page("/?session=b.jsonl"))
        assertEquals("https://gripi-office.tail8fd8b2.ts.net:8443/hermes", mac.page("/hermes"))
        for (url in listOf("https://gripi-office.tail8fd8b2.ts.net/", "https://example.com/", "//example.com/", "javascript:alert(1)", "hermes", "")) {
            assertEquals(url, null, mac.page(url))
        }
    }
}
