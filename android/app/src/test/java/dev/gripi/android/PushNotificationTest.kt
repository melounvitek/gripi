package dev.gripi.android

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
