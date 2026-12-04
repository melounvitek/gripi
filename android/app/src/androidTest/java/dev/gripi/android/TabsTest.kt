package dev.gripi.android

import androidx.test.espresso.action.ViewActions.click
import androidx.test.ext.junit.runners.AndroidJUnit4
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
}
