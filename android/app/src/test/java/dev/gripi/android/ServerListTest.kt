package dev.gripi.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerListTest {
    private val office = Server("office", "office", "https://gripi-office.tail8fd8b2.ts.net/")
    private val mac = Server("mac", "jb-mac", "https://gripi-office.tail8fd8b2.ts.net:8443/")
    private val home = Server("home", "home", "http://10.0.2.2:4567/")
    private val list = ServerList(listOf(office, mac, home), "mac")

    @Test
    fun `URLs get a trailing slash, lowercase and no default port`() {
        assertEquals("https://gripi-office.tail8fd8b2.ts.net/", normalizeUrl("https://gripi-office.tail8fd8b2.ts.net"))
        assertEquals("https://gripi-office.ts.net/", normalizeUrl(" HTTPS://Gripi-Office.ts.net:443 "))
        assertEquals("http://10.0.2.2:4567/", normalizeUrl("http://10.0.2.2:4567"))
        assertEquals("https://example.com/gripi/?a=1", normalizeUrl("https://example.com/gripi/?a=1"))
    }

    @Test
    fun `only http and https URLs with a host are servers`() {
        for (url in listOf("ftp://example.com", "gripi-office.ts.net", "", "https://", "https://exa mple.com", "javascript:alert(1)")) {
            assertNull(url, normalizeUrl(url))
        }
    }

    @Test
    fun `a missing name becomes the start of the hostname`() {
        assertEquals("gripi-office", ServerList().add("https://gripi-office.tail8fd8b2.ts.net", "  ", "new")!!.servers.single().name)
        assertEquals("10.0.2.2", ServerList().add("http://10.0.2.2:4567", "", "new")!!.servers.single().name)
        assertEquals("work", ServerList().add("https://gripi-office.tail8fd8b2.ts.net", " work ", "new")!!.servers.single().name)
    }

    @Test
    fun `a server's manifest names it after its instance name`() {
        assertEquals("office", instanceName("""{"name": "Gripi (office)", "short_name": "Gripi (office)", "gripi_instance_name": "office"}"""))
        for (manifest in listOf("""{"name": "Gripi (office)", "short_name": "Gripi (office)"}""", """{"gripi_instance_name": 1}""", "<!doctype html>", "")) {
            assertNull(manifest, instanceName(manifest))
        }
    }

    @Test
    fun `an added server comes last and in front`() {
        val added = list.add("https://gripi-jb-devbox.tail8fd8b2.ts.net", "", "devbox")!!

        assertEquals(listOf("office", "mac", "home", "devbox"), added.servers.map { it.id })
        assertEquals("devbox", added.active!!.id)
        assertNull(list.add("gripi-jb-devbox.tail8fd8b2.ts.net", "", "devbox"))
    }

    @Test
    fun `an edited server keeps its id on the same origin`() {
        val edited = list.edit("mac", "https://GRIPI-office.tail8fd8b2.ts.net:8443/sessions", "mac", "unused")!!

        assertEquals(Server("mac", "mac", "https://gripi-office.tail8fd8b2.ts.net:8443/sessions"), edited.servers[1])
        assertEquals("mac", edited.activeId)
    }

    @Test
    fun `a server edited to another origin gets a new id in its place, so its login stays behind`() {
        val edited = list.edit("mac", "https://gripi-mac.tail8fd8b2.ts.net", "", "new-mac")!!

        assertEquals(listOf("office", "new-mac", "home"), edited.servers.map { it.id })
        assertEquals("gripi-mac", edited.servers[1].name)
        assertEquals("new-mac", edited.activeId)
        assertEquals("mac", list.edit("office", "https://gripi-office.tail8fd8b2.ts.net:443", "", "new")!!.activeId)
        assertNull(list.edit("mac", "ftp://gripi-mac", "", "new-mac"))
    }

    @Test
    fun `servers on another port of a host share the host`() {
        assertEquals(true, list.sharesHost("https://GRIPI-office.tail8fd8b2.ts.net:9000/", null))
        assertEquals(true, list.sharesHost("https://gripi-office.tail8fd8b2.ts.net:8443/", "office"))
        assertEquals(false, ServerList(listOf(office, home)).sharesHost("https://gripi-office.tail8fd8b2.ts.net:8443/", "office"))
        assertEquals(false, list.sharesHost("https://gripi-home.tail8fd8b2.ts.net/", null))
        assertEquals(false, list.sharesHost("not a url", null))
    }

    @Test
    fun `servers move one place at a time within the list`() {
        assertEquals(listOf("mac", "office", "home"), list.move("mac", -1).servers.map { it.id })
        assertEquals(listOf("office", "home", "mac"), list.move("mac", 1).servers.map { it.id })
        assertEquals(list, list.move("office", -1))
        assertEquals(list, list.move("home", 1))
    }

    @Test
    fun `removing the server in front brings the first one forward`() {
        assertEquals(ServerList(listOf(office, home), "office"), list.remove("mac"))
        assertEquals(ServerList(listOf(office, mac), "mac"), list.remove("home"))
        assertEquals(ServerList(), ServerList(listOf(office), "office").remove("office"))
    }

    @Test
    fun `the saved list reads back`() {
        assertEquals(list, ServerList.fromJson(list.toJson()))
        assertEquals(list.activate("home"), ServerList.fromJson(list.activate("home").toJson()))
    }

    @Test
    fun `reading drops broken servers and normalizes the rest`() {
        val json = """{"servers": [
            {"id": "office", "name": "", "url": "https://Gripi-Office.tail8fd8b2.ts.net"},
            {"id": "", "name": "no id", "url": "https://example.com"},
            {"id": "bad", "name": "bad url", "url": "example.com"},
            {"name": "missing id", "url": "https://example.com"}
        ], "activeId": "bad"}"""

        assertEquals(ServerList(listOf(Server("office", "gripi-office", "https://gripi-office.tail8fd8b2.ts.net/")), "office"), ServerList.fromJson(json))
        assertEquals(ServerList(), ServerList.fromJson(null))
        assertEquals(ServerList(), ServerList.fromJson("not json"))
    }
}
