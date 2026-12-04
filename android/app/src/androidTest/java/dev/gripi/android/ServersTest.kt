package dev.gripi.android

import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.Espresso.pressBack
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.action.ViewActions.pressImeActionButton
import androidx.test.espresso.action.ViewActions.replaceText
import androidx.test.espresso.assertion.ViewAssertions.doesNotExist
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.RootMatchers.isPlatformPopup
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.isEnabled
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.assertion.PositionAssertions.isCompletelyLeftOf
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.hamcrest.Matchers.not
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ServersTest : AppHarness() {
    private val store = ServerStore(InstrumentationRegistry.getInstrumentation().targetContext)

    private fun openServers() {
        onView(withContentDescription("More")).perform(click())
        onView(withText("Servers")).inRoot(isPlatformPopup()).perform(click())
    }

    private fun savedNames() = store.list.servers.map { it.name }

    @Test
    fun theFirstRunAsksForAServerAndOpensIt() {
        val office = stub("office")
        launch()

        onView(withText("Add server")).check(matches(isDisplayed()))
        onView(withText("Cancel")).check(doesNotExist())
        onView(withId(R.id.server_name)).check(doesNotExist())
        onView(withId(R.id.server_url)).perform(replaceText("gripi-office.tail8fd8b2.ts.net"))
        onView(withText("Save")).perform(click())
        onView(withText("Enter an http or https URL.")).check(matches(isDisplayed()))

        // A server without an instance name in its manifest, as before they had one, is named after its hostname.
        onView(withId(R.id.server_url)).perform(replaceText(office.url), pressImeActionButton())

        eventually { tab("localhost").check(matches(isDisplayed())) }
        eventually { assertEquals(listOf("/manifest.webmanifest", "/"), office.paths) }
        assertEquals(listOf("localhost"), savedNames())
    }

    @Test
    fun theMenuReloadsTheServerInFront() {
        val office = stub("office")
        val mac = stub("jb-mac")
        launch(office, mac)
        eventually { assertEquals(listOf("/"), office.paths) }

        onView(withContentDescription("More")).perform(click())
        onView(withText("Reload")).inRoot(isPlatformPopup()).perform(click())

        eventually { assertEquals(listOf("/", "/"), office.paths) }
        assertEquals(listOf("/?mark_read=0"), mac.paths)
    }

    @Test
    fun thePageUnderTheServersListIsNotLookedAt() {
        launch(stub("office"))
        eventually { assertEquals("true", js("office", "document.hasFocus()")) }

        openServers()
        eventually { assertEquals("false", js("office", "document.hasFocus()")) }
        onScreen(withContentDescription("Back")).perform(click())

        eventually { assertEquals("true", js("office", "document.hasFocus()")) }
    }

    @Test
    fun serversMoveUpAndDownInTheListAndOnTheTabs() {
        launch(stub("office"), stub("jb-mac"), stub("jb-devbox"))
        openServers()

        onView(withContentDescription("Move office up")).check(matches(not(isEnabled())))
        onView(withContentDescription("Move jb-devbox down")).check(matches(not(isEnabled())))
        onView(withContentDescription("Move office down")).perform(click())
        assertEquals(listOf("jb-mac", "office", "jb-devbox"), savedNames())
        onView(withContentDescription("Move jb-devbox up")).perform(click())
        assertEquals(listOf("jb-mac", "jb-devbox", "office"), savedNames())

        onScreen(withContentDescription("Back")).perform(click())
        tab("jb-mac").check(isCompletelyLeftOf(withContentDescription("jb-devbox")))
        tab("jb-devbox").check(isCompletelyLeftOf(withContentDescription("office")))
        assertTrue(isShown("office"))
    }

    @Test
    fun aServerIsRenamedFromTheListAndCancelLeavesItAlone() {
        launch(stub("office"), stub("jb-mac"))
        openServers()

        onScreen(withText("jb-mac")).perform(click())
        onView(withText("Edit server")).check(matches(isDisplayed()))
        onView(withId(R.id.server_name)).perform(replaceText("mac"))
        onView(withText("Cancel")).perform(click())
        onScreen(withText("jb-mac")).perform(click())
        onView(withId(R.id.server_name)).perform(replaceText("mac"))
        onView(withText("Save")).perform(click())

        onView(withText("Servers")).check(matches(isDisplayed()))
        onScreen(withText("mac")).check(matches(isDisplayed()))
        pressBack()
        tab("mac").check(matches(isDisplayed()))
        assertEquals(listOf("office", "mac"), savedNames())
    }

    @Test
    fun aServerAddedFromTheListIsNamedAfterItsInstanceAndOpensInFront() {
        val office = stub("office")
        val home = stub("home")
        home.pages["/manifest.webmanifest"] = """{"name": "Gripi (home)", "short_name": "Gripi (home)", "gripi_instance_name": "home"}"""
        launch(office)
        openServers()

        onView(withText("+ Add server")).perform(click())
        onView(withId(R.id.server_url)).perform(replaceText(home.url))
        onView(withText("Save")).perform(click())

        eventually { tab("home").check(matches(isDisplayed())) }
        eventually { assertEquals("/", path(idOf("home"))) }
        assertTrue(isShown(idOf("home")))
        assertEquals(listOf("office", "home"), savedNames())
    }

    @Test
    fun aServerThatTakesLongToTellItsNameIsNamedAfterItsHostname() {
        val slow = stub("slow")
        slow.pages["/manifest.webmanifest"] = """{"gripi_instance_name": "slow"}"""
        // Each byte comes well within a read timeout, but all of them take seconds.
        slow.byteDelays["/manifest.webmanifest"] = 200
        launch()

        onView(withId(R.id.server_url)).perform(replaceText(slow.url))
        onView(withText("Save")).perform(click())

        eventually(4000) { tab("localhost").check(matches(isDisplayed())) }
        assertEquals(listOf("localhost"), savedNames())
    }

    @Test
    fun leavingTheFormWhileTheServerTellsItsNameAddsNothing() {
        val home = stub("home")
        home.pages["/manifest.webmanifest"] = """{"gripi_instance_name": "home"}"""
        home.byteDelays["/manifest.webmanifest"] = 30
        launch(stub("office"))
        openServers()

        onView(withText("+ Add server")).perform(click())
        onView(withId(R.id.server_url)).perform(replaceText(home.url))
        onView(withText("Save")).perform(click())
        onView(withText("Cancel")).perform(click())
        // Past the server's answer and the app's deadline.
        Thread.sleep(3500)

        assertEquals(listOf("/manifest.webmanifest"), home.paths)
        assertEquals(listOf("office"), savedNames())
        onView(withText("Servers")).check(matches(isDisplayed()))
    }

    @Test
    fun removingAServerAsksFirstAndTakesItsLoginWithIt() {
        launch(stub("office"), stub("jb-mac"))
        eventually { assertEquals("/?mark_read=0", path("jb-mac")) }
        openServers()

        onScreen(withText("jb-mac")).perform(click())
        onView(withText("Remove…")).perform(click())
        onView(withText("Cancel")).inRoot(isDialog()).perform(click())
        onView(withText("Remove…")).perform(click())
        onView(withText("Remove")).inRoot(isDialog()).perform(click())

        onView(withText("Servers")).check(matches(isDisplayed()))
        onScreen(withText("jb-mac")).check(doesNotExist())
        assertEquals(listOf("office"), savedNames())
        assertEquals(setOf("gripi-jb-mac"), store.profilesToDelete)
    }

    @Test
    fun aServerMovedToAnotherOriginStartsAfreshWithANewLogin() {
        val office = stub("office")
        val moved = stub("moved")
        launch(office, stub("jb-mac"))
        openServers()

        onScreen(withText("office")).perform(click())
        onView(withId(R.id.server_url)).perform(replaceText(moved.url))
        onView(withText("Save")).perform(click())
        pressBack()

        val server = store.list.servers.first()
        assertEquals(moved.url, server.url)
        assertTrue(server.id != "office")
        eventually { assertEquals(listOf("/"), moved.paths) }
        assertEquals(setOf("gripi-office"), store.profilesToDelete)
    }

    @Test
    fun removingTheLastServerAsksForAnotherOne() {
        launch(stub("office"))
        openServers()

        onScreen(withText("office")).perform(click())
        onView(withText("Remove…")).perform(click())
        onView(withText("Remove")).inRoot(isDialog()).perform(click())

        onView(withText("Add server")).check(matches(isDisplayed()))
        assertEquals(emptyList<String>(), savedNames())
    }

    @Test
    fun theFormsBackArrowReturnsToTheList() {
        launch(stub("office"))
        openServers()

        onScreen(withText("office")).perform(click())
        onScreen(withContentDescription("Back")).perform(click())

        onView(withText("Servers")).check(matches(isDisplayed()))
    }
}
