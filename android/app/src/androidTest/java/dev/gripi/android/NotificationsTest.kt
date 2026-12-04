package dev.gripi.android

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.test.rule.ServiceTestRule
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushMessage

@RunWith(AndroidJUnit4::class)
class NotificationsTest : AppHarness() {
    @get:Rule
    val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS)

    @get:Rule
    val serviceRule = ServiceTestRule()

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)

    @After
    fun cancelNotifications() = manager.cancelAll()

    // What the distributor hands the app once it decrypted a server's push.
    private fun push(server: String, payload: String, decrypted: Boolean = true) {
        val binder = serviceRule.bindService(Intent(context, UnifiedPushService::class.java)) as PushService.PushBinder
        binder.getService().onMessage(PushMessage(payload.toByteArray(), decrypted), server)
    }

    private fun shown() = manager.activeNotifications.map { it.notification.extras }.map {
        listOf(it.getString(Notification.EXTRA_SUB_TEXT), it.getString(Notification.EXTRA_TITLE), it.getCharSequence(Notification.EXTRA_TEXT).toString())
    }

    @Test
    fun aPushShowsWithItsServersNameAndReplacesTheOneWithItsTagWithoutAlertingAgain() {
        saveServers(Server("office", "office", "http://localhost:1/"), Server("mac", "jb-mac", "http://localhost:2/"))

        push("office", """{"type": "gripi-notification", "title": "Fix tests", "body": "**Done**", "tag": "reply:a", "url": "/"}""")
        push("mac", """{"type": "gripi-notification", "title": "Deploy", "body": "Deployed", "tag": "reply:a", "url": "/"}""")
        push("office", """{"type": "gripi-notification", "title": "Fix tests", "body": "Done again", "tag": "reply:a", "url": "/"}""")

        eventually { assertEquals(setOf(listOf("office", "Fix tests", "Done again"), listOf("jb-mac", "Deploy", "Deployed")), shown().toSet()) }
        assertTrue(manager.activeNotifications.all { it.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0 })
    }

    @Test
    fun onlyGripisNotificationsFromConfiguredServersShow() {
        saveServers(Server("office", "office", "http://localhost:1/"))

        push("office", """{"type": "something-else", "title": "a"}""")
        push("office", """{"type": "gripi-notification", "title": "b"}""", decrypted = false)
        push("removed", """{"type": "gripi-notification", "title": "c"}""")
        push("office", """{"type": "gripi-notification-test", "title": "Gripi", "body": "Notifications work."}""")

        eventually { assertEquals(listOf(listOf("office", "Gripi", "Notifications work.")), shown()) }
    }
}
