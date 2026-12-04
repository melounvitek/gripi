package dev.gripi.android

import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.action.ViewActions.replaceText
import androidx.test.espresso.assertion.ViewAssertions.doesNotExist
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.RootMatchers.isPlatformPopup
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RecoveryTest : AppHarness() {
    @Test
    fun aServerThatIsNotReachableSaysSoWithRetryAndEdit() {
        val gone = stub("office").apply { shutdown() }
        launch(gone, stub("jb-mac"))

        eventually { onView(withText("office is not reachable")).check(matches(isDisplayed())) }
        tab("jb-mac").perform(click())
        onView(withText("office is not reachable")).check(doesNotExist())
        tab("office").perform(click())

        val office = stub("office", gone.port)
        onView(withText("Retry")).perform(click())
        eventually { onView(withText("office is not reachable")).check(doesNotExist()) }
        assertEquals(listOf("/"), office.paths)
        assertTrue(isShown("office"))
    }

    @Test
    fun aServerThatWasNotReachableShowsItsPageOnceItLoadsAnyWay() {
        val gone = stub("office").apply { shutdown() }
        val mac = stub("jb-mac").apply { extra = """<a id="office" href="${gone.url}?session=a.jsonl">office</a>""" }
        launch(gone, mac)
        eventually { onView(withText("office is not reachable")).check(matches(isDisplayed())) }
        tab("jb-mac").perform(click())

        stub("office", gone.port)
        js("jb-mac", "document.getElementById('office').click()")

        eventually { assertEquals("/?session=a.jsonl", path("office")) }
        eventually { onView(withText("office is not reachable")).check(doesNotExist()) }
    }

    @Test
    fun savingTheFormOfAServerThatIsNotReachableTriesItAgain() {
        val gone = stub("office").apply { shutdown() }
        launch(gone)

        eventually { onView(withText("Edit")).perform(click()) }
        onView(withId(R.id.server_url)).check(matches(withText(gone.url))).perform(replaceText("${gone.url}sessions"))
        val office = stub("office", gone.port)
        onView(withText("Save")).perform(click())

        eventually { onView(withText("office is not reachable")).check(doesNotExist()) }
        assertEquals(listOf("/sessions"), office.paths)
        assertTrue(isShown("office"))
    }

    @Test
    fun aPageWhoseRendererEndedLoadsAgain() {
        val office = stub("office")
        val mac = stub("jb-mac")
        launch(office, mac)
        eventually { assertEquals("/?mark_read=0", path("jb-mac")) }
        onView(withContentDescription("More")).perform(click())
        onView(withText("Servers")).inRoot(isPlatformPopup()).perform(click())
        onScreen(withText("office")).perform(click())
        onView(withId(R.id.server_url)).perform(replaceText("${office.url}?session=a.jsonl"))
        onView(withText("Save")).perform(click())
        onScreen(withContentDescription("Back")).perform(click())
        val crashed = webView("office")

        onActivity { crashed.loadUrl("chrome://crash") }

        eventually {
            assertTrue(webView("office") !== crashed)
            assertEquals("/?session=a.jsonl", path("office"))
            assertEquals("/?mark_read=0", path("jb-mac"))
        }
        assertTrue(isShown("office"))
        eventually { assertEquals("true", js("office", "document.hasFocus()")) }
    }

    @Test
    fun theAppOpensOnTheServerThatWasInFront() {
        launch(stub("office"), stub("jb-mac"))
        tab("jb-mac").perform(click())

        relaunch()

        assertTrue(isShown("jb-mac"))
    }
}
