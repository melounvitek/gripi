package dev.gripi.android

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.TimeUnit

class FetchInstanceNameTest {
    private val servers = mutableListOf<MockWebServer>()

    // A server whose next answer is this one.
    private fun serve(response: MockResponse) = MockWebServer().apply {
        enqueue(response)
        start()
        servers += this
    }.url("/").toString()

    @After
    fun stop() = servers.forEach { it.shutdown() }

    @Test
    fun `a server tells its instance name in its manifest`() {
        assertEquals("office", fetchInstanceName(serve(MockResponse().setBody("""{"gripi_instance_name": "office"}"""))))
    }

    @Test
    fun `a redirect, which could lead to another server, isn't followed`() {
        val other = serve(MockResponse().setBody("""{"gripi_instance_name": "other"}"""))

        assertNull(fetchInstanceName(serve(MockResponse().setResponseCode(302).setHeader("Location", "${other}manifest.webmanifest"))))
    }

    @Test
    fun `a server that keeps sending gets 3 seconds and 64 KB in all`() {
        val manifest = """{"gripi_instance_name": "office", "more": "${" ".repeat(100_000)}"}"""
        val slow = serve(MockResponse().setBody(manifest).throttleBody(1, 10, TimeUnit.MILLISECONDS))

        val start = System.nanoTime()
        assertNull(fetchInstanceName(slow))
        assertTrue(System.nanoTime() - start < 4_000_000_000)
        assertNull(fetchInstanceName(serve(MockResponse().setBody(manifest))))
    }
}
