package dev.gripi.android

// A port of public/assets/notification_preview.js, which the page's service worker shows a reply's Markdown with: prose
// only, at most 180 characters. Keep the two in step.

// JavaScript's \s, its ^ and $ in multiline mode, its ., and its \b before a word, which Java's and Android's regular
// expressions differ from in spaces, line terminators and letters other than ASCII ones. Its \d and [a-z] with the i flag
// are ASCII only too.
private const val SPACE = """\t\n\u000B\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"""
private const val S = "[$SPACE]"
private const val NOT_S = "[^$SPACE]"
private const val LINE_START = """(?<![^\n\r\u2028\u2029])"""
private const val LINE_END = """(?![^\n\r\u2028\u2029])"""
private const val ANY = """[^\n\r\u2028\u2029]"""
private const val WORD_START = """(?<![A-Za-z0-9_])"""

private val FENCE_OPENING = Regex("""$S{0,3}(`{3,}|~{3,})($ANY*)""")
private val FENCE_CLOSING = Regex("""$S{0,3}(`{3,}|~{3,})[ \t]*""")
private val TABLE_DELIMITER_CELL = Regex(":?-+:?")
private val QUOTE = Regex("""$LINE_START$S{0,3}>$S?""")
private val IMAGE = Regex("""!\[([^\]]*)\]\([^)]+\)""")
private val LINK = Regex("""\[([^\]]+)\]\([^)]+\)""")
private val ANGLE_URL = Regex("""<((?i:https?)://[^>$SPACE]+)>""")
private val URL = Regex("""$WORD_START(?i:https?)://[^$SPACE<]+""")
private val HEADING = Regex("""$LINE_START$S{0,3}#{1,6}$S+""")
private val LIST_MARKER = Regex("""$LINE_START$S*(?:[-*+] |[0-9]+[.)]$S+)""")
private val RULE = Regex("""$LINE_START$S*[-*_]{3,}$S*$LINE_END""")
private val TAG = Regex("""</?[A-Za-z][^>]*>""")
private val JAVASCRIPT = Regex("""$WORD_START(?i:javascript):""")
private val LINE_BREAK = Regex("\r\n?")
private val SPACES = Regex("$S+")
private val ONE_SPACE = Regex(S)

private const val BEFORE = """($LINE_START|[$SPACE(\[{>"'])"""
private const val AFTER = """(?=$LINE_END|[$SPACE)\]}>,.!?;:"'])"""
private val NESTED_EMPHASIS = listOf(
    Regex("""$BEFORE\*\*(?=$NOT_S)([^*\n]*?)\*([^*\n]+)\*\*\*$AFTER"""),
    Regex("""$BEFORE\*(?=$NOT_S)([^*\n]*?)\*\*([^*\n]+)\*\*\*$AFTER"""),
)
private val EMPHASIS = listOf(
    Regex("""$BEFORE\*\*\*(?=$NOT_S)([^*\n]*?$NOT_S)\*\*\*$AFTER"""),
    Regex("""${BEFORE}___(?=$NOT_S)([^_\n]*?$NOT_S)___$AFTER"""),
    Regex("""$BEFORE~~(?=$NOT_S)([^~\n]*?$NOT_S)~~$AFTER"""),
    Regex("""$BEFORE\*\*(?=$NOT_S)([^*\n]*?$NOT_S)\*\*$AFTER"""),
    Regex("""${BEFORE}__(?=$NOT_S)([^_\n]*?$NOT_S)__$AFTER"""),
    Regex("""$BEFORE\*(?=$NOT_S)([^*\n]*?$NOT_S)\*$AFTER"""),
    Regex("""${BEFORE}_(?=$NOT_S)([^_\n]*?$NOT_S)_$AFTER"""),
)

private fun removeFencedCode(source: String): String {
    val lines = source.split("\n")
    val output = mutableListOf<String>()
    var index = 0
    while (index < lines.size) {
        val opening = FENCE_OPENING.matchEntire(lines[index])
        val fence = opening?.groupValues?.get(1)
        if (fence == null || (fence[0] == '`' && '`' in opening.groupValues[2])) {
            output += lines[index++]
            continue
        }

        var closingIndex = index + 1
        while (closingIndex < lines.size) {
            val closing = FENCE_CLOSING.matchEntire(lines[closingIndex])?.groupValues?.get(1)
            if (closing != null && closing[0] == fence[0] && closing.length >= fence.length) break
            closingIndex++
        }

        output += ""
        index = closingIndex + 1
    }
    return output.joinToString("\n")
}

private fun tableCells(line: String) = line.jsTrim().removePrefix("|").removeSuffix("|").split("|").map { it.jsTrim() }

private fun removeTables(source: String): String {
    val lines = source.split("\n")
    val output = mutableListOf<String>()
    var index = 0
    while (index < lines.size) {
        val delimiter = lines.getOrNull(index + 1)?.takeIf { '|' in it }?.let(::tableCells).orEmpty()
        if (delimiter.isEmpty() || !delimiter.all(TABLE_DELIMITER_CELL::matches) || tableCells(lines[index]).size != delimiter.size) {
            output += lines[index++]
            continue
        }

        index += 2
        while (index < lines.size && '|' in lines[index]) index++
        output += ""
    }
    return output.joinToString("\n")
}

private fun protectInlineCode(source: String, protect: (String) -> String): String {
    // Each run of backticks, by where it starts and ends.
    val runs = mutableListOf<IntRange>()
    var index = 0
    while (index < source.length) {
        if (source[index] == '`') {
            var end = index + 1
            while (end < source.length && source[end] == '`') end++
            runs += index until end
            index = end
        } else {
            index++
        }
    }

    // The next run as long as each one, which closes it.
    val nextMatchingRun = arrayOfNulls<Int>(runs.size)
    val nextByLength = mutableMapOf<Int, Int>()
    for (run in runs.indices.reversed()) {
        nextMatchingRun[run] = nextByLength[runs[run].count()]
        nextByLength[runs[run].count()] = run
    }

    val output = StringBuilder()
    var cursor = 0
    var run = 0
    while (run < runs.size) {
        val closingRun = nextMatchingRun[run]
        if (runs[run].first < cursor || closingRun == null) {
            run++
            continue
        }

        val closing = runs[closingRun]
        output.append(source, cursor, runs[run].first).append(protect(source.substring(runs[run].last + 1, closing.first)))
        cursor = closing.last + 1
        run = closingRun + 1
    }
    return output.append(source, cursor, source.length).toString()
}

private fun stripEmphasis(text: String): String {
    var source = text
    repeat(3) {
        val previous = source
        NESTED_EMPHASIS.forEach { source = it.replace(source, "$1$2$3") }
        EMPHASIS.forEach { source = it.replace(source, "$1$2") }
        if (source == previous) return source
    }
    return source
}

// Like JavaScript's trim, rather than a regular expression, which takes quadratic time on a long run of spaces.
private fun String.jsTrim() = trim { ONE_SPACE.matches(it.toString()) }

fun notificationPreview(text: String?): String {
    val source = QUOTE.replace(LINE_BREAK.replace(text.orEmpty(), "\n"), "")
    val protectedSegments = mutableListOf<String>()
    // A character that the reply doesn't have marks the parts that cleanup must leave alone.
    val sourceCodePoints = source.codePoints().toArray().toSet()
    var markerCodePoint = 0xE000
    while (markerCodePoint <= 0x10FFFF && markerCodePoint in sourceCodePoints) markerCodePoint++
    var segmentMarker = if (markerCodePoint <= 0x10FFFF) String(Character.toChars(markerCodePoint)) else "\uE000\uE001"
    while (segmentMarker in source) segmentMarker += "\uE001"
    val protect = { value: String -> protectedSegments += value; "$segmentMarker${protectedSegments.lastIndex}$segmentMarker" }

    var preview = protectInlineCode(removeTables(removeFencedCode(source)), protect)
    preview = IMAGE.replace(preview, "$1")
    preview = LINK.replace(preview, "$1")
    preview = ANGLE_URL.replace(preview) { protect(it.groupValues[1]) }
    preview = URL.replace(preview) { protect(it.value) }
    preview = HEADING.replace(preview, "")
    preview = LIST_MARKER.replace(preview, "")
    preview = RULE.replace(preview, " ")
    preview = TAG.replace(preview, " ")
    preview = JAVASCRIPT.replace(preview, "")
    preview = stripEmphasis(preview)
    val placeholder = Regex("${Regex.escape(segmentMarker)}([0-9]+)${Regex.escape(segmentMarker)}")
    for (pass in 0..protectedSegments.size) {
        val restored = placeholder.replace(preview) { protectedSegments.getOrNull(it.groupValues[1].toIntOrNull() ?: -1) ?: it.value }
        if (restored == preview) break
        preview = restored
    }
    preview = SPACES.replace(preview, " ").jsTrim()
    if (preview.isEmpty()) return "New reply."

    val characters = preview.codePointCount(0, preview.length)
    return if (characters > 180) "${preview.substring(0, preview.offsetByCodePoints(0, 177))}…" else preview
}
