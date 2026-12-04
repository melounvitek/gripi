package dev.gripi.android

import android.Manifest
import android.app.Activity
import android.content.Intent
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.action.ViewActions.replaceText
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.RootMatchers.isPlatformPopup
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.unifiedpush.android.connector.data.PublicKeySet
import org.unifiedpush.android.connector.data.PushEndpoint
import java.util.concurrent.CopyOnWriteArrayList

// The bridge contract in PLAN.md, with a page that speaks it as public/assets/web_push.js does, and a distributor that the
// test answers for.
@RunWith(AndroidJUnit4::class)
class BridgeTest : AppHarness() {
    @get:Rule
    val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS)

    private class FakeDistributor : Distributor {
        val calls = CopyOnWriteArrayList<String>()
        @Volatile var installed = true

        override fun installed() = installed
        override fun choose(activity: Activity, done: (Boolean) -> Unit) = done(true)
        override fun chosen(requestCode: Int, resultCode: Int, data: Intent?) {}

        override fun register(server: String, vapidKey: String) {
            calls += "register $server $vapidKey"
        }

        override fun unregister(server: String) {
            calls += "unregister $server"
        }
    }

    private val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as App
    private val distributor = FakeDistributor()
    private lateinit var realDistributor: Distributor

    @Before
    fun useFakeDistributor() {
        realDistributor = app.push.distributor
        app.push.distributor = distributor
    }

    @After
    fun useRealDistributor() {
        app.push.distributor = realDistributor
    }

    private fun office() = stub("office").apply { extra = PAGE }

    // What the page got from the app, in order, as the page's JSON.
    private fun received(id: String = "office") = JSONObject("{\"received\": ${js(id, "JSON.stringify(received)")}}").getString("received")

    private fun ask(request: String, id: String = "office") = js(id, "ask($request)")

    private fun endpoint(subscription: String) =
        pushService().onNewEndpoint(PushEndpoint("https://ntfy.test/$subscription", PublicKeySet("p256dh-$subscription", "auth-$subscription"), false), "office")

    private fun subscription(name: String) = """{"endpoint":"https://ntfy.test/$name","keys":{"p256dh":"p256dh-$name","auth":"auth-$name"}}"""

    // The office's page, whose notifications the app turned on with the first subscription.
    private fun turnedOn() = office().also { office ->
        launch(office)
        eventually { assertEquals("""[{"id":1,"subscription":null}]""", received()) }
        ask("""{ id: 2, type: "push-enable", vapidKey: "KEY" }""")
        eventually { assertEquals(listOf("register office KEY"), distributor.calls) }
        endpoint("first")
        eventually { assertEquals("""[{"id":1,"subscription":null},{"id":2,"subscription":${subscription("first")}}]""", received()) }
    }

    @Test
    fun theBridgeIsOnlyForTheServersOwnPageInItsMainFrame() {
        val elsewhere = stub("elsewhere").apply { extra = """<script>parent.postMessage(typeof gripiAndroid, "*")</script>""" }
        val office = office().apply {
            pages["/frame"] = "<script>$SCRIPT</script>"
            extra += """<iframe src="/frame"></iframe><iframe src="${elsewhere.url.replace("localhost", "127.0.0.1")}"></iframe>"""
            extra += """<script>addEventListener("message", (event) => { window.elsewhere = event.data })</script>"""
        }
        launch(office)

        eventually { assertEquals("\"undefined\"", js("office", "window.elsewhere")) }
        eventually { assertEquals("""[{"id":1,"subscription":null}]""", received()) }
        assertEquals("\"object\"", js("office", "typeof frames[0].gripiAndroid"))
        assertEquals("\"[]\"", js("office", "JSON.stringify(frames[0].received)"))

        // Nor does a message other than a string get anywhere.
        js("office", "gripiAndroid.postMessage(new ArrayBuffer(8))")
        ask("""{ id: 2, type: "push-subscription" }""")
        eventually { assertEquals("""[{"id":1,"subscription":null},{"id":2,"subscription":null}]""", received()) }
    }

    @Test
    fun onlyThePageOnScreenTurnsNotificationsOn() {
        launch(office(), stub("jb-mac").apply { extra = PAGE })
        eventually { assertEquals("""[{"id":1,"subscription":null}]""", received("jb-mac")) }

        ask("""{ id: 2, type: "push-enable", vapidKey: "KEY" }""", "jb-mac")

        eventually { assertEquals("""[{"id":1,"subscription":null},{"id":2,"error":"failed"}]""", received("jb-mac")) }
        assertEquals(emptyList<String>(), distributor.calls)
    }

    @Test
    fun turningOnRegistersTheServerWithItsKeyAndAnswersOnceTheEndpointArrives() {
        turnedOn()

        relaunch()

        eventually { assertEquals("""[{"id":1,"subscription":${subscription("first")}}]""", received()) }
        // Registering again on every start.
        assertEquals(listOf("register office KEY", "register office KEY"), distributor.calls)
        // The page loaded again hears of a new endpoint, having only asked once.
        endpoint("next")
        eventually {
            val event = """{"type":"push-subscription-changed","subscription":${subscription("next")},"previous":{"endpoint":"https://ntfy.test/first"}}"""
            assertEquals("""[{"id":1,"subscription":${subscription("first")}},$event]""", received())
        }
    }

    @Test
    fun newAndDroppedRegistrationsReachThePageWithTheEndpointItHad() {
        turnedOn()

        endpoint("next")
        pushService().onUnregistered("office")

        val events = """{"type":"push-subscription-changed","subscription":${subscription("next")},"previous":{"endpoint":"https://ntfy.test/first"}},""" +
            """{"type":"push-subscription-changed","subscription":null,"previous":{"endpoint":"https://ntfy.test/next"}}"""
        eventually { assertEquals("""[{"id":1,"subscription":null},{"id":2,"subscription":${subscription("first")}},$events]""", received()) }
    }

    @Test
    fun turningOffUnregistersTheServer() {
        turnedOn()

        ask("""{ id: 3, type: "push-disable" }""")

        eventually { assertEquals("""{"id":3,"ok":true}""", JSONArray(received()).getJSONObject(2).toString()) }
        assertEquals(listOf("register office KEY", "unregister office"), distributor.calls)
    }

    @Test
    fun withoutADistributorTheAppLinksToNtfyOnTheFirstTap() {
        distributor.installed = false
        val opened = captureIntents(Intent.ACTION_VIEW)
        launch(office())
        eventually { assertEquals("""[{"id":1,"subscription":null}]""", received()) }

        ask("""{ id: 2, type: "push-enable", vapidKey: "KEY" }""")
        onView(withText("F-Droid")).inRoot(isDialog()).perform(click())
        ask("""{ id: 3, type: "push-enable", vapidKey: "KEY" }""")
        onView(withText("Play Store")).inRoot(isDialog()).perform(click())

        eventually {
            assertEquals(listOf("https://f-droid.org/packages/io.heckel.ntfy/", "https://play.google.com/store/apps/details?id=io.heckel.ntfy"), opened.map { it.dataString })
        }
        assertEquals("""[{"id":1,"subscription":null},{"id":2,"error":"no-distributor"},{"id":3,"error":"no-distributor"}]""", received())
        assertEquals(emptyList<String>(), distributor.calls)
    }

    private fun openServers() {
        onView(withContentDescription("More")).perform(click())
        onView(withText("Servers")).inRoot(isPlatformPopup()).perform(click())
    }

    @Test
    fun removingAServerTurnsItsNotificationsOffOnItAndOnThePhone() {
        val office = turnedOn()
        openServers()

        onScreen(withText("office")).perform(click())
        onView(withText("Remove…")).perform(click())
        onView(withText("Remove")).inRoot(isDialog()).perform(click())

        eventually { assertEquals(listOf("""DELETE /web-push/subscription {"endpoint":"https://ntfy.test/first"}"""), office.sent) }
        eventually { assertEquals(listOf("register office KEY", "unregister office"), distributor.calls) }
    }

    @Test
    fun movingAServerToAnotherOriginTurnsItsNotificationsOffLikeRemovingIt() {
        val office = turnedOn()
        val moved = stub("moved")
        openServers()

        onScreen(withText("office")).perform(click())
        onView(withId(R.id.server_url)).perform(replaceText(moved.url))
        onView(withText("Save")).perform(click())

        eventually { assertEquals(listOf("""DELETE /web-push/subscription {"endpoint":"https://ntfy.test/first"}"""), office.sent) }
        eventually { assertEquals(listOf("register office KEY", "unregister office"), distributor.calls) }
    }

    companion object {
        // Records the app's messages, and asks as the page does on every load.
        private const val SCRIPT = """
            window.received = [];
            gripiAndroid.addEventListener("message", (event) => received.push(JSON.parse(event.data)));
            window.ask = (request) => gripiAndroid.postMessage(JSON.stringify(request));
            ask({ id: 1, type: "push-subscription" });
        """
        private const val PAGE = "<script>$SCRIPT</script>"
    }
}
