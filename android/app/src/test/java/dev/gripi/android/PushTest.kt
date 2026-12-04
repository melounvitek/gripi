package dev.gripi.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

// The app's side of the bridge contract in PLAN.md, which public/assets/web_push.js is the page's side of.
class PushTest {
    private class FakeDistributor : Distributor {
        val calls = mutableListOf<String>()
        var refusesKey = false

        override fun installed() = true
        override fun choose(activity: android.app.Activity, done: (Boolean) -> Unit) = done(true)
        override fun chosen(requestCode: Int, resultCode: Int, data: android.content.Intent?) {}

        override fun register(server: String, vapidKey: String) {
            if (refusesKey) throw IllegalArgumentException("Not a VAPID key")
            calls += "register $server $vapidKey"
        }

        override fun unregister(server: String) {
            calls += "unregister $server"
        }
    }

    private class FakePage : Page {
        val messages = mutableListOf<String>()

        override fun post(message: String) {
            messages += message
        }
    }

    private val distributor = FakeDistributor()
    private var saved: String? = null
    private var allowed = true
    private val timers = mutableListOf<Pair<Long, () -> Unit>>()
    private var push = newPush()

    // The app again, after Android ended it.
    private fun newPush() = Push(distributor, { saved }, { saved = it }, { allowed }, { delay, action -> timers += delay to action })

    private val first = Subscription("https://ntfy.test/upFirst", "p256dh-first", "auth-first")
    private val next = Subscription("https://ntfy.test/upNext", "p256dh-next", "auth-next")

    private var stopped = 0

    private fun request(page: Page, json: String, preparation: String? = null) = push.receive("office", page, json) { done ->
        done(preparation)
        val stop: () -> Unit = { stopped++ }
        stop
    }

    private fun subscription(s: Subscription?) = s?.let { """{"endpoint":"${it.endpoint}","keys":{"p256dh":"${it.p256dh}","auth":"${it.auth}"}}""" } ?: "null"

    private fun changed(s: Subscription?, previous: Subscription?) =
        """{"type":"push-subscription-changed","subscription":${subscription(s)},"previous":${previous?.let { """{"endpoint":"${it.endpoint}"}""" } ?: "null"}}"""

    private fun assertMessages(page: FakePage, vararg expected: String) =
        assertEquals(expected.map(::JSONObject).map(JSONObject::toString), page.messages.map(::JSONObject).map(JSONObject::toString))

    // A page whose notifications the app turned on, with the first subscription.
    private fun enabledPage() = FakePage().also { page ->
        request(page, """{"id": 1, "type": "push-enable", "vapidKey": "KEY"}""")
        push.newEndpoint("office", first)
        page.messages.clear()
        distributor.calls.clear()
    }

    @Test
    fun pushSubscriptionAnswersAtOnceWithTheSavedSubscription() {
        val page = FakePage()
        request(page, """{"id": 1, "type": "push-subscription"}""")
        enabledPage()

        push = newPush()
        request(page, """{"id": 2, "type": "push-subscription"}""")
        allowed = false
        request(page, """{"id": 3, "type": "push-subscription"}""")

        assertMessages(page, """{"id": 1, "subscription": null}""", """{"id": 2, "subscription": ${subscription(first)}}""", """{"id": 3, "error": "blocked"}""")
    }

    @Test
    fun pushEnableRegistersWithTheServersKeyAndAnswersOnceTheEndpointArrives() {
        val page = FakePage()

        request(page, """{"id": 1, "type": "push-enable", "vapidKey": "KEY"}""")
        assertEquals(listOf("register office KEY"), distributor.calls)
        assertMessages(page)
        push.newEndpoint("office", first)

        assertMessages(page, """{"id": 1, "subscription": ${subscription(first)}}""")
    }

    @Test
    fun pushEnableAnswersWhatTurningOnStoppedAt() {
        val page = FakePage()

        request(page, """{"id": 1, "type": "push-enable", "vapidKey": "KEY"}""", preparation = "blocked")
        request(page, """{"id": 2, "type": "push-enable", "vapidKey": "KEY"}""", preparation = "no-distributor")
        distributor.refusesKey = true
        request(page, """{"id": 3, "type": "push-enable", "vapidKey": "bad"}""")
        distributor.refusesKey = false
        request(page, """{"id": 4, "type": "push-enable", "vapidKey": "KEY"}""")
        push.failed("office")

        assertMessages(page, """{"id": 1, "error": "blocked"}""", """{"id": 2, "error": "no-distributor"}""", """{"id": 3, "error": "failed"}""", """{"id": 4, "error": "failed"}""")
    }

    @Test
    fun aPushEnableThatGetsANewEndpointIsAnsweredRightAfterAnEventWithTheOneThatItReplaces() {
        val page = enabledPage()
        request(page, """{"id": 2, "type": "push-enable", "vapidKey": "KEY"}""")

        push.newEndpoint("office", next)

        // The page deletes the first one then, unless it did, as it replaced it.
        assertMessages(page, changed(next, first), """{"id": 2, "subscription": ${subscription(next)}}""")
    }

    @Test
    fun aRegistrationAfterTheAppGaveUpReachesThePageAsAChange() {
        val page = FakePage()
        request(page, """{"id": 1, "type": "push-subscription"}""")
        request(page, """{"id": 2, "type": "push-enable", "vapidKey": "KEY"}""")
        val (delay, giveUp) = timers.single()
        // Before the page gives up after a minute.
        assertEquals(59_000L, delay)

        giveUp()
        push.newEndpoint("office", first)

        assertMessages(page, """{"id": 1, "subscription": null}""", """{"id": 2, "error": "failed"}""", changed(first, null))
        // Nor does Android's prompt, still on screen, go on to set notifications up.
        assertEquals(1, stopped)
    }

    @Test
    fun newEndpointsReachThePageInOrderWithTheEndpointItHadAsPrevious() {
        val page = enabledPage()

        // Registering again, as on every start, gives the same endpoint, or another one.
        push.registerAll()
        push.newEndpoint("office", first)
        push.newEndpoint("office", next)
        push.newEndpoint("office", first)

        assertEquals(listOf("register office KEY"), distributor.calls)
        assertMessages(page, changed(next, first), changed(first, next))
    }

    @Test
    fun eventsGoToThePagesLatestLoad() {
        val earlier = enabledPage()
        push.newEndpoint("office", next)
        val later = FakePage()

        request(later, """{"id": 1, "type": "push-subscription"}""")
        push.newEndpoint("office", first)

        assertMessages(earlier, changed(next, first))
        assertMessages(later, """{"id": 1, "subscription": ${subscription(next)}}""", changed(first, next))
    }

    @Test
    fun aPageLoadedAfterAChangeWithoutAPageDeletesTheEndpointThatTheServersPagesStored() {
        val earlier = enabledPage()
        // The page went, and then the app's process.
        push.left("office")
        push.newEndpoint("office", next)
        push = newPush()
        val page = FakePage()
        request(page, """{"id": 1, "type": "push-subscription"}""")

        push.left("office")
        push.unregistered("office")
        push = newPush()
        val later = FakePage()
        request(later, """{"id": 1, "type": "push-subscription"}""")

        // Before the answer, which the page stores then, rather than twice.
        assertMessages(earlier)
        assertMessages(page, changed(next, first), """{"id": 1, "subscription": ${subscription(next)}}""")
        assertMessages(later, changed(null, next), """{"id": 1, "subscription": null}""")
    }

    @Test
    fun aPageThatFirstHearsOfASubscriptionInAnAnswerDeletesItLaterAfterARestart() {
        val earlier = FakePage()
        request(earlier, """{"id": 1, "type": "push-enable", "vapidKey": "KEY"}""")
        push.left("office")
        push.newEndpoint("office", first)
        val page = FakePage()
        request(page, """{"id": 1, "type": "push-subscription"}""")

        push = newPush()
        push.unregistered("office")
        request(page, """{"id": 2, "type": "push-subscription"}""")

        assertMessages(page, """{"id": 1, "subscription": ${subscription(first)}}""", changed(null, first), """{"id": 2, "subscription": null}""")
    }

    @Test
    fun turningOnAgainFromAPageThatDoesntKnowTheStoredEndpointDeletesIt() {
        enabledPage()
        allowed = false
        val blocked = FakePage()
        request(blocked, """{"id": 1, "type": "push-subscription"}""")

        allowed = true
        request(blocked, """{"id": 2, "type": "push-enable", "vapidKey": "KEY"}""")
        push.newEndpoint("office", next)

        assertMessages(blocked, """{"id": 1, "error": "blocked"}""", changed(next, first), """{"id": 2, "subscription": ${subscription(next)}}""")
    }

    @Test
    fun aRegistrationThatFinishesAfterAndroidBlockedNotificationsAnswersBlocked() {
        val page = enabledPage()
        request(page, """{"id": 2, "type": "push-enable", "vapidKey": "KEY"}""")

        allowed = false
        push.newEndpoint("office", next)
        allowed = true
        request(page, """{"id": 3, "type": "push-subscription"}""")

        assertMessages(page, """{"id": 2, "error": "blocked"}""", changed(next, first), """{"id": 3, "subscription": ${subscription(next)}}""")
    }

    @Test
    fun whileAndroidBlocksNotificationsANewEndpointWaitsForThePageToAskAgain() {
        val page = enabledPage()
        allowed = false

        push.newEndpoint("office", next)
        allowed = true
        request(page, """{"id": 2, "type": "push-subscription"}""")

        assertMessages(page, changed(next, first), """{"id": 2, "subscription": ${subscription(next)}}""")
    }

    @Test
    fun aDroppedRegistrationTurnsNotificationsOff() {
        val page = enabledPage()

        push.unregistered("office")
        request(page, """{"id": 2, "type": "push-subscription"}""")
        push.registerAll()

        assertMessages(page, changed(null, first), """{"id": 2, "subscription": null}""")
        assertEquals(emptyList<String>(), distributor.calls)
    }

    @Test
    fun pushDisableUnregistersAndAnEndpointArrivingLaterToo() {
        val page = enabledPage()

        request(page, """{"id": 2, "type": "push-disable"}""")
        push.newEndpoint("office", next)
        request(page, """{"id": 3, "type": "push-subscription"}""")

        assertMessages(page, """{"id": 2, "ok": true}""", """{"id": 3, "subscription": null}""")
        assertEquals(listOf("unregister office", "unregister office"), distributor.calls)
    }

    @Test
    fun aRemovedServerIsUnregisteredAndForgottenWithTheEndpointThatItsPagesStored() {
        val page = enabledPage()
        // Which the page doesn't hear of while Android blocks notifications.
        allowed = false
        push.newEndpoint("office", next)

        assertEquals(first.endpoint, push.remove("office"))
        push.newEndpoint("office", next)

        assertMessages(page)
        assertEquals(listOf("unregister office", "unregister office"), distributor.calls)
        assertEquals(null, push.remove("office"))
    }
}
