package dev.gripi.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// The cases of the page's own tests of notification_preview.js, in test/frontend.test.mjs.
class NotificationPreviewTest {
    @Test
    fun previewsPreserveLiteralMarkdownPunctuation() {
        assertEquals("Branch: feat/my_branch_name", notificationPreview("Branch: feat/my_branch_name"))
        assertEquals("Use snake_case at https://example.test/a_b", notificationPreview("Use snake_case at https://example.test/a_b"))
        assertEquals("URLs: https://example.test/a(*b*) and https://example.test/a_b", notificationPreview("URLs: https://example.test/a(*b*) and <https://example.test/a_b>"))
        assertEquals("Calculate 3 * 4 and open ~/project", notificationPreview("Calculate 3 * 4 and open ~/project"))
        assertEquals("Keep unmatched *stars, _underscores, and ~tildes", notificationPreview("Keep unmatched *stars, _underscores, and ~tildes"))
        assertEquals("Use code_with_*_markers and more_`code`_*", notificationPreview("Use `code_with_*_markers` and ``more_`code`_*``"))
        assertEquals("See https://example.testcode", notificationPreview("See https://example.test`code`"))
        assertEquals("Pipe a | b into c", notificationPreview("Pipe a | b into c"))
        assertEquals("Bold, italic, strong, emphasis, and strike", notificationPreview("**Bold**, *italic*, __strong__, _emphasis_, and ~~strike~~"))
        assertEquals("Bold italic, three four, and nested", notificationPreview("***Bold italic***, **three *four***, and ~~**nested**~~"))
    }

    @Test
    fun previewsShowOnlyProseAroundTablesAndCodeBlocks() {
        val reply = listOf(
            "All five defaults are decided:",
            "",
            "| # | Topic | Decision |",
            "|---|:------|--------:|",
            "| 1 | How far back | last 12 months |",
            "",
            "Run this:",
            "```sh",
            "npm test | tee log",
            "```",
            "Ready to draft it?",
        ).joinToString("\n")

        assertEquals("All five defaults are decided: Run this: Ready to draft it?", notificationPreview(reply))
        assertEquals("Done.", notificationPreview("Topic | Decision\r\n--- | ---\r\nGift sets | skip\r\nDone."))
        assertEquals("New reply.", notificationPreview("Only\n| --- |\n| table |"))
        assertEquals("Done.", notificationPreview("> | A | B |\n> | --- | --- |\n> | x | y |\n\n> ```js\n> const foo = 1\n> ```\n\nDone."))
        assertEquals("Before After", notificationPreview("Before\n```js title=sample\nconst marker = \"```\";\n```\nAfter"))
        assertEquals("Before After", notificationPreview("Before\n~~~js\nconst foo_bar = 1\n~~~\nAfter"))
        assertEquals("New reply.", notificationPreview("```js\nconst foo_bar = 1\n```"))
    }

    @Test
    fun previewsHandleLargeMalformedBlocksQuickly() {
        val started = System.nanoTime()

        assertEquals("Intro", notificationPreview("Intro\n```js\n${"foo_bar * ".repeat(10_000)}"))
        assertEquals("a|b |--- x", notificationPreview("a|b\n|---${" ".repeat(100_000)}x"))
        assertTrue((System.nanoTime() - started) / 1_000_000 < 1000)
    }

    @Test
    fun previewPlaceholdersCannotBeCreatedByCleanup() {
        val marker = "\uE000"

        assertEquals("$marker${marker}0$marker$marker", notificationPreview("$marker![](x)${marker}0$marker![](y)$marker"))
    }

    @Test
    fun previewTruncationPreservesCompleteUnicodeCharacters() {
        val reply = "🙂".repeat(180)

        assertEquals(reply, notificationPreview(reply))
        assertEquals("${"🙂".repeat(177)}…", notificationPreview("🙂".repeat(181)))
    }

    @Test
    fun previewsDropMarkdownAroundText() {
        assertEquals("Bold and code Label", notificationPreview("**Bold** and `code` [Label](https://example.com)"))
    }
}
