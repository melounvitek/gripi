package dev.gripi.android

import android.Manifest
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.ViewMatchers.withTagValue
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import org.hamcrest.Matchers.equalTo
import org.junit.Assert.assertEquals
import org.junit.After
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class MediaTest : AppHarness() {
    @get:Rule
    val microphone: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val images = mutableListOf<Uri>()

    // An image that the app shares through Android's media store, as a picker does.
    private fun image(name: String): Uri {
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, name)
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
        }
        return context.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)!!.also { uri ->
            context.contentResolver.openOutputStream(uri)!!.use { it.write(name.toByteArray()) }
            images += uri
        }
    }

    @After
    fun deleteImages() = images.forEach { context.contentResolver.delete(it, null, null) }

    @Test
    fun theComposersImageButtonOpensAndroidsFilePickerOnTheFirstTap() {
        val office = stub("office").apply {
            extra = """<input type="file" accept="image/*" multiple style="position: fixed; inset: 0; opacity: 0">"""
        }
        // A picking app could also answer with the app's own files, which the page must not get.
        val secret = Uri.fromFile(File(context.filesDir, "secret.png").apply { writeText("secret") })
        val picked = Intent().apply {
            clipData = ClipData.newRawUri("", image("a.png")).apply {
                listOf(image("b.png"), secret).forEach { addItem(ClipData.Item(it)) }
                addItem(ClipData.Item("text, which has no URI"))
            }
        }
        val pickers = captureIntents(Intent.ACTION_GET_CONTENT, picked)
        launch(office)
        eventually { assertEquals("/", path("office")) }

        onView(withTagValue(equalTo("office"))).perform(click())

        eventually { assertEquals("\"a.png b.png\"", js("office", "[...document.querySelector('input').files].map((file) => file.name).join(' ')")) }
        assertEquals(true, pickers.single().getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
    }

    @Test
    fun theMicrophoneIsForThePageInFrontOnlyAndNotForFramesFromElsewhere() {
        val elsewhere = stub("elsewhere").apply { extra = MICROPHONE_SCRIPT }
        val office = stub("office").apply {
            extra = """$MICROPHONE_SCRIPT<iframe src="${elsewhere.url.replace("localhost", "127.0.0.1")}" allow="microphone"></iframe>"""
        }
        val hidden = stub("jb-mac").apply { extra = MICROPHONE_SCRIPT }
        launch(office, hidden)

        // The emulator may have no microphone to hear, but the page got past the permission.
        eventually { assertNotEquals("null", js("office", "window.microphone")) }
        assertNotEquals("\"NotAllowedError\"", js("office", "window.microphone"))
        eventually { assertEquals("\"NotAllowedError\"", js("office", "window.frameMicrophone")) }
        // Nor may a page out of sight.
        eventually { assertEquals("\"NotAllowedError\"", js("jb-mac", "window.microphone")) }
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
