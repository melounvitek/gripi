package dev.gripi.android

import android.Manifest
import android.app.ActivityOptions
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.RootMatchers.isPlatformPopup
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.unifiedpush.android.connector.data.PushMessage

@RunWith(AndroidJUnit4::class)
class NotificationsTest : AppHarness() {
    @get:Rule
    val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS)

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)

    @After
    fun cancelNotifications() = manager.cancelAll()

    // What the distributor hands the app once it decrypted a server's push.
    private fun push(server: String, payload: String, decrypted: Boolean = true) {
        pushService().onMessage(PushMessage(payload.toByteArray(), decrypted), server)
    }

    // Without the summary that Android adds once it groups an app's notifications.
    private fun notifications() = manager.activeNotifications.filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }

    private fun shown() = notifications().map { it.notification.extras }.map {
        listOf(it.getString(Notification.EXTRA_SUB_TEXT), it.getString(Notification.EXTRA_TITLE), it.getCharSequence(Notification.EXTRA_TEXT).toString())
    }

    @Test
    fun aPushShowsWithItsServersNameAndReplacesTheOneWithItsTagWithoutAlertingAgain() {
        saveServers(Server("office", "office", "http://localhost:1/"), Server("mac", "jb-mac", "http://localhost:2/"))

        push("office", """{"type": "gripi-notification", "title": "Fix tests", "body": "**Done**", "tag": "reply:a", "url": "/"}""")
        push("mac", """{"type": "gripi-notification", "title": "Deploy", "body": "Deployed", "tag": "reply:a", "url": "/"}""")
        push("office", """{"type": "gripi-notification", "title": "Fix tests", "body": "Done again", "tag": "reply:a", "url": "/"}""")

        eventually { assertEquals(setOf(listOf("office", "Fix tests", "Done again"), listOf("jb-mac", "Deploy", "Deployed")), shown().toSet()) }
        assertTrue(notifications().all { it.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0 })
    }

    @Test
    fun denyFromTheNotificationCancelsOnItsServerWithoutOpeningThePage() {
        val office = stub("office")
        val mac = stub("mac")
        office.pages["/sudo/cancel"] = """{"ok":true}"""
        saveServers(Server("office", "office", office.url), Server("mac", "mac", mac.url))
        val tag = "gripi-sudo-auto:${"a".repeat(32)}"
        push("office", """{"type":"gripi-notification","title":"Setup","body":"sudo auto-run: true","plain":true,"tag":"$tag","url":"${mac.url}"}""")
        val deny = eventually { notifications().single().notification.actions.single() }
        assertEquals("Deny", deny.title.toString())
        deny.actionIntent.send()
        assertThrows(PendingIntent.CanceledException::class.java) { deny.actionIntent.send() }
        eventually { assertTrue(shown().single().last()!!.startsWith("Denied")) }
        assertTrue(notifications().single().notification.actions.isNullOrEmpty())
        assertEquals(listOf("POST /sudo/cancel id=gripi-sudo-auto%3A${"a".repeat(32)}"), office.sent)
        assertTrue(mac.paths.isEmpty())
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

    // As Android does when the notification is tapped.
    private fun tap(title: String) {
        val notification = eventually { notifications().first { it.notification.extras.getString(Notification.EXTRA_TITLE) == title } }
        val options = ActivityOptions.makeBasic().setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED)
        notification.notification.contentIntent.send(context, 0, null, null, null, null, options.toBundle())
    }

    @Test
    fun tappingANotificationOpensItsPageOnItsServer() {
        val office = stub("office")
        val mac = stub("jb-mac")
        launch(office, mac)
        eventually { assertEquals("/?mark_read=0", path("jb-mac")) }
        onView(withContentDescription("More")).perform(click())
        onView(withText("Servers")).inRoot(isPlatformPopup()).perform(click())

        push("jb-mac", """{"type": "gripi-notification", "title": "Deploy", "body": "Deployed", "tag": "reply:b", "url": "/?session=b.jsonl"}""")
        tap("Deploy")

        eventually { assertEquals("/?session=b.jsonl", path("jb-mac")) }
        assertTrue(isShown("jb-mac"))
        onScreen(withText("+ Add server")).check(notShown())
        eventually { assertEquals("true", js("jb-mac", "document.hasFocus()")) }
    }

    @Test
    fun aNotificationOpensNothingButItsServerForAURLElsewhere() {
        val office = stub("office")
        val mac = stub("jb-mac")
        launch(office, mac)
        eventually { assertEquals("/?mark_read=0", path("jb-mac")) }

        push("jb-mac", """{"type": "gripi-notification", "title": "Deploy", "body": "Deployed", "tag": "reply:b", "url": "${office.url}?session=a.jsonl"}""")
        tap("Deploy")

        eventually { assertTrue(isShown("jb-mac")) }
        assertEquals("/?mark_read=0", path("jb-mac"))
        assertEquals("/", path("office"))
    }

    @Test
    fun aNotificationOpensItsPageWhenTheAppIsNotRunningWithTheOtherServersOutOfSight() {
        val office = stub("office")
        val mac = stub("jb-mac")
        saveServers(Server("office", "office", office.url), Server("jb-mac", "jb-mac", mac.url))

        scenario = ActivityScenario.launch(
            Intent(context, MainActivity::class.java).putExtra(MainActivity.EXTRA_SERVER, "jb-mac").putExtra(MainActivity.EXTRA_URL, "/?session=b.jsonl")
        )

        eventually { assertEquals("/?session=b.jsonl", path("jb-mac")) }
        assertTrue(isShown("jb-mac"))
        eventually { assertEquals(listOf("/?mark_read=0"), office.paths) }
        assertEquals(listOf("/?session=b.jsonl"), mac.paths)

        // Later, the app opens where it was rather than where the notification was.
        tab("office").perform(click())
        scenario.recreate()
        assertTrue(isShown("office"))
    }
}
