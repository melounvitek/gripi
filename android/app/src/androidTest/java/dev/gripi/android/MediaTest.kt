package dev.gripi.android

import android.Manifest
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.ViewMatchers.withTagValue
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import org.hamcrest.Matchers.equalTo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class MediaTest : AppHarness() {
    @get:Rule
    val microphone: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    private fun image(name: String) = Uri.fromFile(File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, name).apply { writeText(name) })

    @Test
    fun theComposersImageButtonOpensAndroidsFilePickerOnTheFirstTap() {
        val office = stub("office").apply {
            extra = """<input type="file" accept="image/*" multiple style="position: fixed; inset: 0; opacity: 0">"""
        }
        val picked = Intent().apply { clipData = ClipData.newRawUri("", image("a.png")).apply { addItem(ClipData.Item(image("b.png"))) } }
        val pickers = captureIntents(Intent.ACTION_GET_CONTENT, picked)
        launch(office)
        eventually { assertEquals("/", path("office")) }

        onView(withTagValue(equalTo("office"))).perform(click())

        eventually { assertEquals("\"a.png b.png\"", js("office", "[...document.querySelector('input').files].map((file) => file.name).join(' ')")) }
        assertEquals(true, pickers.single().getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
    }

    @Test
    fun theMicrophoneIsForTheServersOwnPagesOnly() {
        val elsewhere = stub("elsewhere").apply { extra = MICROPHONE_SCRIPT }
        val office = stub("office").apply {
            extra = """$MICROPHONE_SCRIPT<iframe src="${elsewhere.url.replace("localhost", "127.0.0.1")}" allow="microphone"></iframe>"""
        }
        launch(office)

        // The emulator may have no microphone to hear, but the page got past the permission.
        eventually { assertNotEquals("null", js("office", "window.microphone")) }
        assertNotEquals("\"NotAllowedError\"", js("office", "window.microphone"))
        eventually { assertEquals("\"NotAllowedError\"", js("office", "window.frameMicrophone")) }
    }

    companion object {
        // What getUserMedia answered, which a frame tells the page too.
        private const val MICROPHONE_SCRIPT = """<script>
            window.microphone = null;
            addEventListener("message", (event) => { window.frameMicrophone = event.data; });
            navigator.mediaDevices.getUserMedia({ audio: true }).then(() => "on", (error) => error.name).then((answer) => {
              window.microphone = answer;
              if (parent !== window) parent.postMessage(answer, "*");
            });
        </script>"""
    }
}
