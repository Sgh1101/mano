package io.github.sgh1101.sonbal.policy

import java.text.Normalizer
import java.util.Locale

/** Text normalisation used by every rule, so "결제 하기", "결제하기" and "결제 하기" all look the same. */
object Text {
    private val SPACE = Regex("[\\s\\u00A0\\u200B-\\u200D\\u2060\\uFEFF]+")

    /** NFC, lower case, no whitespace at all. Used for Korean substring matching. */
    fun compact(s: String): String =
        Normalizer.normalize(s, Normalizer.Form.NFC).lowercase(Locale.ROOT).replace(SPACE, "")

    /** NFC, lower case, runs of whitespace collapsed to one space. Used for English word matching. */
    fun spaced(s: String): String =
        Normalizer.normalize(s, Normalizer.Form.NFC).lowercase(Locale.ROOT).replace(SPACE, " ").trim()

    /** Collapses whitespace and trims, keeping case. For labels shown to people. */
    fun tidy(s: String): String = s.replace(SPACE, " ").trim()

    fun clip(s: String, max: Int): String = if (s.length <= max) s else s.take(max - 1) + "…"
}

/**
 * A list of keywords. Entries containing any non-ASCII character (Korean) match as substrings with
 * whitespace ignored; pure ASCII entries (English) match as whole words, case-insensitively.
 */
class KeywordSet(entries: Collection<String>) {
    private val substrings: List<String>
    private val words: List<Pair<String, Regex>>

    init {
        val cleaned = entries.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val (ascii, other) = cleaned.partition { e -> e.all { it.code < 128 } }
        substrings = other.map(Text::compact).filter { it.isNotEmpty() }
        words = ascii.mapNotNull { e ->
            val parts = Text.spaced(e).split(' ').filter { it.isNotEmpty() }
            if (parts.isEmpty()) null
            else e to Regex("(?<![a-z0-9])" + parts.joinToString("\\s+") { Regex.escape(it) } + "(?![a-z0-9])")
        }
    }

    val isEmpty: Boolean get() = substrings.isEmpty() && words.isEmpty()

    /** The first keyword found in [text], or null. */
    fun find(text: String): String? {
        if (text.isEmpty()) return null
        val c = Text.compact(text)
        substrings.firstOrNull { c.contains(it) }?.let { return it }
        val s = Text.spaced(text)
        return words.firstOrNull { it.second.containsMatchIn(s) }?.first
    }

    fun matches(text: String): Boolean = find(text) != null

    /** Like [find] but over many texts; returns the first hit. */
    fun findIn(texts: Iterable<String>): String? {
        for (t in texts) find(t)?.let { return it }
        return null
    }

    companion object {
        fun of(vararg entries: String) = KeywordSet(entries.toList())
    }
}
