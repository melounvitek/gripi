package dev.gripi.android

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// Pushes show like in public/assets/web_push_worker.js.
class PushNotificationTest {
    @Test
    fun aReplyShowsItsMarkdownAsAPreview() {
        val payload = """{"type": "gripi-notification", "title": "Fix tests", "body": "**Finished** `work`", "tag": "reply:a", "url": "/?session=a.jsonl"}"""

        assertEquals(PushNotification("Fix tests", "Finished work", "reply:a", "/?session=a.jsonl"), PushNotification.parse(payload))
    }

    @Test
    fun aPlainPushShowsItsBodyAsItIs() {
        val payload = """{"type": "gripi-notification", "title": "Setup", "body": "sudo: echo `id` <b>", "plain": true, "tag": "sudo:a", "url": "/"}"""

        assertEquals("sudo: echo `id` <b>", PushNotification.parse(payload)?.body)
    }

    @Test
    fun denialPostsOnlyTheTagToTheConfiguredServerAndDoesNotTrustRedirectsOrLoginPages() {
        MockWebServer().use { gateway ->
            val server = Server("office", "office", gateway.url("/other?query").toString())
            val tag = "gripi-sudo-auto:${"a".repeat(32)}"
            gateway.enqueue(MockResponse().setBody("""{"ok":true}"""))
            assertEquals("Denied", denySudo(server, tag, "gripi_browser=token"))
            val request = gateway.takeRequest()
            assertEquals("POST /sudo/cancel HTTP/1.1", request.requestLine)
            assertEquals("id=gripi-sudo-auto%3A${"a".repeat(32)}", request.body.readUtf8())
            assertEquals("gripi_browser=token", request.getHeader("Cookie"))
            gateway.enqueue(MockResponse().setResponseCode(409))
            assertEquals("No longer pending — may have run", denySudo(server, tag, null))
            gateway.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "/sudo/answer"))
            gateway.enqueue(MockResponse().setBody("login"))
            repeat(2) { assertEquals("Denial not confirmed — may have run", denySudo(server, tag, null)) }
            assertEquals(4, gateway.requestCount)
        }
    }

    @Test
    fun missingFieldsHaveTheWorkersDefaults() {
        assertEquals(
            PushNotification("Gripi", "Notifications are working.", "gripi-notification-test", "/notification-test"),
            PushNotification.parse("""{"type": "gripi-notification-test", "title": ""}"""),
        )
        assertEquals(PushNotification("Gripi", "Notifications are working.", "gripi-notification", "/"), PushNotification.parse("""{"type": "gripi-notification"}"""))
        assertEquals("", PushNotification.parse("""{"type": "gripi-notification", "plain": true}""")?.body)
    }

    @Test
    fun onlyGripisNotificationsShow() {
        assertNull(PushNotification.parse("""{"type": "gripi-presence", "title": "a"}"""))
        assertNull(PushNotification.parse("""{"title": "a"}"""))
        assertNull(PushNotification.parse("not JSON"))
    }
}
