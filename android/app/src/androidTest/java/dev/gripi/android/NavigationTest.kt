package dev.gripi.android

import android.content.Intent
import androidx.lifecycle.Lifecycle
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.Espresso.pressBack
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.Espresso.pressBackUnconditionally
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.ViewMatchers.withTagValue
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.hamcrest.Matchers.equalTo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NavigationTest : AppHarness() {
    private fun clickLink(id: String, element: String) = js(id, "document.getElementById('$element').click()")

    @Test
    fun linksStayOnTheirServerOpenOtherServersOnTheirTabsAndTheRestInTheBrowser() {
        val office = stub("office")
        val mac = stub("jb-mac")
        office.extra = """
            <a id="mail" href="mailto:vit@example.com">mail</a>
            <a id="out" href="https://example.com/">out</a>
            <a id="blank" href="https://example.com/blank" target="_blank">blank</a>
            <a id="mac" href="${mac.url}?session=a.jsonl">mac</a>
            <a id="same" href="/?session=b.jsonl">same</a>
        """
        launch(office, mac)
        val browsed = captureIntents(Intent.ACTION_VIEW)
        eventually { assertEquals("/", path("office")) }

        // Like the desktop app, only web pages open outside, not whatever app a scheme names.
        clickLink("office", "mail")
        clickLink("office", "out")
        clickLink("office", "blank")
        eventually { assertEquals(listOf("https://example.com/", "https://example.com/blank"), browsed.map { it.dataString }) }
        assertEquals("/", path("office"))

        clickLink("office", "mac")
        eventually { assertEquals("/?session=a.jsonl", path("jb-mac")) }
        assertTrue(isShown("jb-mac"))

        clickLink("office", "same")
        eventually { assertEquals("/?session=b.jsonl", path("office")) }

        js("jb-mac", "location.href = '/download'")
        eventually { assertEquals("${mac.url}download", browsed.last().dataString) }
    }

    @Test
    fun aPageOutOfSightNeitherSwitchesTabsNorOpensTheBrowser() {
        val devbox = stub("jb-devbox")
        launch(stub("office"), stub("jb-mac"), devbox)
        val browsed = captureIntents(Intent.ACTION_VIEW)
        eventually { assertEquals("/?mark_read=0", path("jb-mac")) }

        js("jb-mac", "location.href = 'https://example.com/'")
        Thread.sleep(1000)
        js("jb-mac", "location.href = '${devbox.url}?session=a.jsonl'")
        Thread.sleep(1000)
        js("jb-mac", "location.href = '/download'")
        Thread.sleep(1000)

        assertEquals(emptyList<Intent>(), browsed)
        assertTrue(isShown("office"))
        assertEquals("/?mark_read=0", path("jb-devbox"))
        js("jb-mac", "location.href = '/?session=b.jsonl'")
        eventually { assertEquals("/?session=b.jsonl", path("jb-mac")) }
    }

    @Test
    fun aWindowOpenedOnTheServerLoadsInItsOwnPage() {
        val office = stub("office")
        launch(office)
        eventually { assertEquals("/", path("office")) }

        js("office", "window.open('/?session=a.jsonl&session_only=1', '_blank', 'noopener')")
        eventually { assertEquals("/?session=a.jsonl&session_only=1", path("office")) }

        js("office", "window.open('/hermes', 'gripi-hermes', 'popup,width=480,height=720')")
        eventually { assertEquals("/hermes", path("office")) }
    }

    @Test
    fun backGoesBackInThePageAndThenLeavesTheAppWithItsServersLoaded() {
        // Chromium skips the pages that a script left without a touch when it goes back, so this link takes a tap.
        val office = stub("office").apply { extra = """<a href="/?session=b.jsonl" style="position: fixed; inset: 0">same</a>""" }
        launch(office)
        eventually { assertEquals("/", path("office")) }
        onView(withTagValue(equalTo("office"))).perform(click())
        eventually { assertEquals("/?session=b.jsonl", path("office")) }

        pressBack()
        eventually { assertEquals("/", path("office")) }
        pressBackUnconditionally()

        eventually { assertEquals(Lifecycle.State.CREATED, scenario.state) }
        assertEquals("/", path("office"))
    }
}
