package dev.gripi.android

import android.view.WindowInsets
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withTagValue
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.hamcrest.Matchers.equalTo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TabsTest : AppHarness() {
    @Test
    fun aTabShowsItsServerAndGivesItFocusOnTheFirstTap() {
        val office = stub("office")
        val mac = stub("jb-mac")
        launch(office, mac)

        eventually { assertEquals("true", js("office", "document.hasFocus()")) }
        assertTrue(isShown("office"))
        assertFalse(isShown("jb-mac"))
        assertEquals("false", js("jb-mac", "document.hasFocus()"))

        tab("jb-mac").perform(click())

        eventually { assertEquals("true", js("jb-mac", "document.hasFocus()")) }
        assertTrue(isShown("jb-mac"))
        assertFalse(isShown("office"))
        assertEquals("false", js("office", "document.hasFocus()"))
    }

    @Test
    fun switchingTabsPutsTheKeyboardAway() {
        val office = stub("office").apply { extra = """<textarea style="position: fixed; inset: 0"></textarea>""" }
        launch(office, stub("jb-mac"))
        eventually { assertEquals("/", path("office")) }
        val keyboardShown = { onActivity { it.window.decorView.rootWindowInsets.isVisible(WindowInsets.Type.ime()) } }

        // The page's textarea, which the keyboard sometimes misses while the page is still settling.
        eventually {
            if (!keyboardShown()) onView(withTagValue(equalTo("office"))).perform(click())
            assertTrue(keyboardShown())
        }
        tab("jb-mac").perform(click())

        eventually { assertFalse(keyboardShown()) }
    }

    @Test
    fun serversNotInFrontLoadWithoutMarkingTheirSessionsRead() {
        val office = stub("office")
        val mac = stub("jb-mac")
        launch(office, mac, active = "jb-mac")

        eventually {
            assertEquals("/", path("jb-mac"))
            assertEquals("/?mark_read=0", office.paths.first())
        }
        assertEquals("/", mac.paths.first())
    }

    @Test
    fun eachServerKeepsItsCookiesInAProfileOfItsOwn() {
        val office = stub("office")
        val mac = stub("jb-mac")
        launch(office, mac)
        eventually { assertEquals("/" to "/?mark_read=0", path("office") to path("jb-mac")) }

        // Cookies are per host, not per port, so without profiles of their own both servers would see both.
        js("office", "document.cookie = 'login=office'")
        js("jb-mac", "document.cookie = 'login=mac'")

        assertEquals("\"login=office\"", js("office", "document.cookie"))
        assertEquals("\"login=mac\"", js("jb-mac", "document.cookie"))
    }

    @Test
    fun aTabShowsWhetherPiWorksOnItsServerAndWhetherASessionThereIsUnread() {
        val office = stub("office").apply { sidebar = """data-unread-session-count="0" data-sessions-working""" }
        val mac = stub("jb-mac").apply { sidebar = """data-unread-session-count="2"""" }
        val devbox = stub("jb-devbox").apply { sidebar = """data-unread-session-count="0" data-current-session-unread""" }
        val work = stub("work").apply { sidebar = """data-unread-session-count="0"""" }
        launch(office, mac, devbox, work)

        eventually {
            tab("office").check(matches(withContentDescription("office · Pi is working")))
            tab("jb-mac").check(matches(withContentDescription("jb-mac · unread")))
            tab("jb-devbox").check(matches(withContentDescription("jb-devbox · unread")))
            tab("work").check(matches(withContentDescription("work")))
        }

        // The session open on the server in front shows on its page, so its tab tells only of the others.
        tab("jb-devbox").perform(click())
        eventually { tab("jb-devbox").check(matches(withContentDescription("jb-devbox"))) }

        js("work", "document.querySelector('.session-sidebar').dataset.unreadSessionCount = '1'")
        eventually { tab("work").check(matches(withContentDescription("work · unread"))) }
    }
}
