package dev.gripi.android

import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.content.Intent
import android.view.View
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.ViewAssertion
import androidx.test.espresso.ViewInteraction
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.ServiceTestRule
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import androidx.test.espresso.matcher.ViewMatchers.isDescendantOfA
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.withId
import org.hamcrest.Matcher
import org.hamcrest.Matchers.allOf
import org.hamcrest.Matchers.anyOf
import org.hamcrest.Matchers.equalTo
import org.hamcrest.Matchers.startsWith
import org.json.JSONObject
import org.unifiedpush.android.connector.PushService
import org.junit.After
import org.junit.Rule
import org.junit.Assert.assertTrue
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

// A server of the test's own, inside the test's process, with a page that shows the path asked for.
class StubServer(val name: String, port: Int = 0) {
    private val server = MockWebServer()
    val paths = CopyOnWriteArrayList<String>()
    // The requests with a body, with it.
    val sent = CopyOnWriteArrayList<String>()

    // The attributes of the page's sidebar, which the tabs read, and anything else the test wants on the page, or a page of
    // its own for a path.
    @Volatile var sidebar = ""
    @Volatile var extra = ""
    val pages = mutableMapOf<String, String>()
    // How long a page of its own takes for each byte, in milliseconds.
    val byteDelays = mutableMapOf<String, Long>()

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path!!
                if (path == "/favicon.ico") return MockResponse().setResponseCode(404)
                paths += path
                if (request.bodySize > 0) sent += "${request.method} $path ${request.body.readUtf8()}"
                if (path == "/download") return MockResponse().setHeader("Content-Disposition", "attachment; filename=a.bin").setBody("a")
                pages[path]?.let { page ->
                    return MockResponse().setHeader("Content-Type", "text/html").setBody(page).apply { byteDelays[path]?.let { throttleBody(1, it, TimeUnit.MILLISECONDS) } }
                }
                return MockResponse().setHeader("Content-Type", "text/html").setBody(
                    """<!doctype html><title>$path</title><p>$path</p><aside class="session-sidebar" $sidebar></aside>$extra"""
                )
            }
        }
        server.start(port)
    }

    val url = server.url("/").toString()
    val port = server.port

    fun shutdown() = server.shutdown()
}

abstract class AppHarness {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val stubs = mutableListOf<StubServer>()
    private val monitors = mutableListOf<Instrumentation.ActivityMonitor>()
    lateinit var scenario: ActivityScenario<MainActivity>

    @get:Rule
    val serviceRule = ServiceTestRule()

    // The app's push service, which the distributor tells of endpoints and pushes.
    fun pushService(): PushService = (serviceRule.bindService(Intent(context, UnifiedPushService::class.java)) as PushService.PushBinder).getService()

    fun stub(name: String, port: Int = 0) = StubServer(name, port).also { stubs += it }

    // Starts the app with a server for each stub, named like it, with the first one in front unless told otherwise.
    fun launch(vararg servers: StubServer, active: String? = servers.firstOrNull()?.name): ActivityScenario<MainActivity> {
        saveServers(*servers.map { Server(it.name, it.name, it.url) }.toTypedArray(), active = active)
        scenario = ActivityScenario.launch(MainActivity::class.java)
        return scenario
    }

    fun saveServers(vararg servers: Server, active: String? = servers.firstOrNull()?.id) = ServerStore(context).save(ServerList(servers.toList(), active))

    // Starts the app again, as after Android ended it.
    fun relaunch() {
        scenario.close()
        scenario = ActivityScenario.launch(MainActivity::class.java)
    }

    // The app's intents with this action, which go nowhere and get the given result instead.
    fun captureIntents(action: String, result: Intent? = null): List<Intent> {
        val intents = CopyOnWriteArrayList<Intent>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != action) return null
                intents += intent
                return Instrumentation.ActivityResult(Activity.RESULT_OK, result)
            }
        }
        instrumentation.addMonitor(monitor)
        monitors += monitor
        return intents
    }

    @After
    fun cleanUp() {
        monitors.forEach(instrumentation::removeMonitor)
        if (::scenario.isInitialized) scenario.close()
        stubs.forEach { it.shutdown() }
        // The app's process outlives the test, and with it what the app keeps of the test's servers' notifications.
        instrumentation.runOnMainSync { ServerStore(context).list.servers.forEach { context.push.remove(it.id) } }
        ServerStore(context).apply {
            save(ServerList())
            profilesToDelete = emptySet()
        }
        context.getSharedPreferences("push", Context.MODE_PRIVATE).edit().clear().commit()
    }

    fun tab(name: String): ViewInteraction = onView(withContentDescription(anyOf(equalTo(name), startsWith("$name · "))))

    // A view on the screen in front, rather than on the tabs or a screen under it.
    fun onScreen(matcher: Matcher<View>): ViewInteraction = onView(allOf(matcher, isDescendantOfA(withId(R.id.screen)), isDisplayed()))

    // Not on screen, whether it's there hidden or not there at all.
    fun notShown() = ViewAssertion { view, _ -> assertTrue(view == null || !view.isShown) }

    fun idOf(name: String) = ServerStore(context).list.servers.first { it.name == name }.id

    fun <T> onActivity(block: (MainActivity) -> T): T {
        var result: T? = null
        scenario.onActivity { result = block(it) }
        @Suppress("UNCHECKED_CAST")
        return result as T
    }

    fun webView(id: String): WebView = onActivity { it.webView(id) }

    fun isShown(id: String) = onActivity { it.webView(id).visibility == View.VISIBLE }

    // The page's answer to the script, as JSON.
    fun js(id: String, script: String): String {
        val result = ArrayBlockingQueue<String>(1)
        scenario.onActivity { activity -> activity.webView(id).evaluateJavascript(script) { result.put(it) } }
        return result.poll(10, TimeUnit.SECONDS) ?: error("No answer to $script")
    }

    fun path(id: String): String = JSONObject("{\"path\": ${js(id, "location.pathname + location.search")}}").getString("path")

    private fun MainActivity.webView(id: String): WebView = window.decorView.findViewWithTag(id)

    fun <T> eventually(timeoutMillis: Long = 10_000, assertion: () -> T): T {
        val end = System.currentTimeMillis() + timeoutMillis
        while (true) {
            try {
                return assertion()
            } catch (error: Throwable) {
                if (System.currentTimeMillis() > end) throw error
                Thread.sleep(100)
            }
        }
    }
}
