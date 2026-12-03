package com.pathors.parley.kit

/**
 * The tokens [GapBackfill.merge] compares a gap line's words with: every CJK
 * character (kana, Hangul and Han, the supplementary planes included) is one
 * token, every run of Latin letters and digits is one token, fullwidth forms
 * are folded to ASCII and A-Z / À-Þ to lower case, and everything else
 * separates. Identical to the desktop's `textTokens` and iOS's
 * `GapBackfill.textTokens` — explicit code point ranges rather than Unicode
 * properties, so the three cannot drift with their platforms' Unicode tables.
 */
object GapText {

    private val CJK_RANGES = listOf(
        0x3040..0x30FF, // Hiragana, Katakana
        0x3400..0x4DBF, // CJK Extension A
        0x4E00..0x9FFF, // CJK Unified Ideographs
        0xAC00..0xD7AF, // Hangul syllables
        0xF900..0xFAFF, // CJK Compatibility Ideographs
        0x20000..0x2FFFF, // CJK Extensions B…
    )

    private const val FULLWIDTH_OFFSET = 0xFEE0
    private const val LOWER_CASE_OFFSET = 0x20
    private const val MULTIPLICATION_SIGN = 0xD7
    private const val DIVISION_SIGN = 0xF7

    private fun isCjk(cp: Int): Boolean = CJK_RANGES.any { cp in it }

    /** Fullwidth ASCII to ASCII, then A-Z and À-Þ (not ×) to lower case. */
    private fun fold(cp: Int): Int {
        val ascii = if (cp in 0xFF01..0xFF5E) cp - FULLWIDTH_OFFSET else cp
        val upper = ascii in 0x41..0x5A || (ascii in 0xC0..0xDE && ascii != MULTIPLICATION_SIGN)
        return if (upper) ascii + LOWER_CASE_OFFSET else ascii
    }

    /** A folded code point that belongs to a Latin word: 0-9, a-z, Latin-1 and Extended-A/B letters. */
    private fun isWordCodePoint(cp: Int): Boolean =
        cp in 0x30..0x39 || cp in 0x61..0x7A || (cp in 0xDF..0x24F && cp != DIVISION_SIGN)

    /** [text] as dedupe tokens. */
    fun tokens(text: String): List<String> {
        val tokens = mutableListOf<String>()
        val word = StringBuilder()
        fun flush() {
            if (word.isNotEmpty()) {
                tokens += word.toString()
                word.setLength(0)
            }
        }
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            i += Character.charCount(cp)
            if (isCjk(cp)) {
                flush()
                tokens += String(Character.toChars(cp))
                continue
            }
            val folded = fold(cp)
            if (isWordCodePoint(folded)) word.appendCodePoint(folded) else flush()
        }
        flush()
        return tokens
    }

    /** How many of [tokens] are not in [pool], taking each pool token once. */
    fun novelCount(tokens: List<String>, pool: List<String>): Int {
        val left = pool.groupingBy { it }.eachCount().toMutableMap()
        var novel = 0
        for (token in tokens) {
            val n = left[token] ?: 0
            if (n > 0) left[token] = n - 1 else novel++
        }
        return novel
    }
}
