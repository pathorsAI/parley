package com.pathors.parley.kit

/**
 * Filler words — the desktop's `src/lib/analysis/fillerWords.ts`.
 *
 * Two different things share the name:
 *
 * - the LEXICAL crutch words (那個, 就是, "you know") the delivery pass is
 *   asked to judge for over-use — [watchlist], from `shared/prompts/study.json`;
 * - the non-lexical hesitation SOUNDS (um, uh, 嗯, 呃) the scorecard counts
 *   straight out of the transcript — [countFillerSounds].
 */
object FillerWords {

    /**
     * The crutch words for a UI language, its own list first and the other one
     * after (speakers code-switch), duplicates removed — `fillerWatchlist`.
     */
    fun watchlist(language: FilingLanguage): List<String> {
        val own = if (language == FilingLanguage.ZH_TW) StudyPrompts.FILLER_WORDS_ZH_TW else StudyPrompts.FILLER_WORDS_EN
        val other = if (language == FilingLanguage.ZH_TW) StudyPrompts.FILLER_WORDS_EN else StudyPrompts.FILLER_WORDS_ZH_TW
        return LinkedHashSet(own + other).toList()
    }

    /** Unambiguous Mandarin hesitation characters — a run of these is always filler. */
    private const val CJK_FILLER_CHARS = "嗯唔呃痾疴欸誒呣"

    /** Particles that read as hesitation only when repeated (啊啊 / 喔喔). */
    private const val CJK_PARTICLE_CHARS = "啊喔哦呀"

    /**
     * The Latin hesitation shapes, one per pattern, each anchored to a whole
     * word. The anchors are spelled out rather than `\b` because JavaScript's
     * `\b` (which the desktop uses) knows only ASCII word characters, while
     * Java's counts every letter — so "um嗯" is a boundary on the desktop and
     * would not be here.
     */
    private val LATIN_FILLER_SHAPES = listOf("u+m+", "u+h+", "uh+m+", "e+r+m*", "h+m+", "m+m+", "a+h+", "e+h+")

    private const val ASCII_WORD = "[A-Za-z0-9_]"

    private val PATTERNS: List<Regex> =
        LATIN_FILLER_SHAPES.map { Regex("(?<!$ASCII_WORD)(?:$it)(?!$ASCII_WORD)", RegexOption.IGNORE_CASE) } +
            Regex("[$CJK_FILLER_CHARS]+") +
            Regex("([$CJK_PARTICLE_CHARS])\\1+")

    /**
     * Hesitation sounds in a piece of transcript, a repeated run counting once
     * ("ummm", "嗯嗯嗯"). Language-agnostic, because a recognizer writes a
     * Mandarin 嗯 as "um" as often as not.
     */
    fun countFillerSounds(text: String): Int {
        if (text.isEmpty()) return 0
        return PATTERNS.sumOf { it.findAll(text).count() }
    }

    // ── the per-word tally (評分's 語言習慣) ─────────────────────────────────

    /**
     * The lexical vocabulary by language, as `shared/prompts/study.json`
     * (`fillerWords`) has it — iOS `FillerWords.lexicon`.
     */
    val LEXICON: Map<String, List<String>> = mapOf(
        "zh-TW" to StudyPrompts.FILLER_WORDS_ZH_TW,
        "en" to StudyPrompts.FILLER_WORDS_EN,
    )

    /** JavaScript's `\b`: between an ASCII word character and anything else. */
    internal const val WORD_BOUNDARY =
        "(?:(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?=[A-Za-z0-9_]))"

    /** The label each Latin hesitation shape folds onto, index-aligned with [LATIN_FILLER_SHAPES]. */
    private val LATIN_LABELS = listOf("um", "uh", "uhm", "er", "hmm", "mm", "ah", "eh")

    private val SOUND_PATTERNS: List<Regex> =
        LATIN_FILLER_SHAPES.map { Regex("$WORD_BOUNDARY(?:$it)$WORD_BOUNDARY", RegexOption.IGNORE_CASE) } +
            Regex("[$CJK_FILLER_CHARS]+") +
            Regex("([$CJK_PARTICLE_CHARS])\\1+")

    /** Three or more 對 in a row; two reads as an ordinary confirmation. */
    private val AGREEMENT_RUN = Regex("對(?:[\\s,，、]*對){2,}")
    private const val AGREEMENT_LABEL = "對對對"

    /**
     * One alternation over every lexical filler, longest first (UTF-16 length,
     * as the desktop sorts), so the engine prefers 就是說 over 就是.
     */
    private val LEXICAL_PATTERN: Regex = run {
        val words = LinkedHashSet<String>()
        (StudyPrompts.FILLER_WORDS_ZH_TW + StudyPrompts.FILLER_WORDS_EN).forEach { words += it.lowercase() }
        val ordered = words.withIndex()
            .sortedWith(compareByDescending<IndexedValue<String>> { it.value.length }.thenBy { it.index })
            .joinToString("|") { Regex.escape(it.value) }
        Regex("(?:$ordered)", RegexOption.IGNORE_CASE)
    }

    /**
     * Tally every filler in a transcript fragment by label, adding into
     * [counts] so a caller can fold a whole transcript into one map — the
     * desktop's `countFillersByWord`, iOS `countByWord(_:into:)`. Three
     * families: the hesitation sounds ("ummm" → um, 嗯嗯 → 嗯), agreement runs
     * (對對對), and the lexical crutch words.
     */
    fun countByWord(text: String, counts: MutableMap<String, Int>) {
        if (text.isEmpty()) return
        SOUND_PATTERNS.forEachIndexed { index, regex ->
            regex.findAll(text).forEach { counts.bump(soundLabel(index, it.value)) }
        }
        AGREEMENT_RUN.findAll(text).forEach { counts.bump(AGREEMENT_LABEL) }
        LEXICAL_PATTERN.findAll(text).forEach { match -> lexicalLabel(match, text)?.let { counts.bump(it) } }
    }

    /** [countByWord] into a fresh map. */
    fun countByWord(text: String): Map<String, Int> = HashMap<String, Int>().also { countByWord(text, it) }

    /**
     * The [limit] most frequent fillers, most frequent first; ties go to the
     * longer label, then alphabetical, so the order is stable.
     */
    fun top(counts: Map<String, Int>, limit: Int = 5): List<FillerCount> {
        val collator = java.text.Collator.getInstance(java.util.Locale.ENGLISH)
        return counts.filter { it.value > 0 }
            .map { FillerCount(it.key, it.value) }
            .sortedWith { a, b ->
                when {
                    a.count != b.count -> b.count.compareTo(a.count)
                    a.word.length != b.word.length -> b.word.length.compareTo(a.word.length)
                    else -> collator.compare(a.word, b.word)
                }
            }
            .take(limit.coerceAtLeast(0))
    }

    private fun MutableMap<String, Int>.bump(label: String) {
        this[label] = (this[label] ?: 0) + 1
    }

    /** A hesitation-sound match, folded to its label. */
    private fun soundLabel(patternIndex: Int, match: String): String {
        if (patternIndex < LATIN_LABELS.size) return LATIN_LABELS[patternIndex]
        // CJK runs: the first character names it (嗯嗯嗯 → 嗯); a repeated
        // particle keeps its doubled form (啊啊), since a single 啊 is not one.
        val first = if (match.isEmpty()) match else String(Character.toChars(match.codePointAt(0)))
        return if (patternIndex == LATIN_LABELS.size) first else first + first
    }

    /** The label for a lexical match, or null when a Latin entry sits inside a longer word ("like" in "likely"). */
    private fun lexicalLabel(match: MatchResult, text: String): String? {
        val word = match.value
        if (word.any { it.isAsciiLetter() }) {
            val start = match.range.first
            val end = match.range.last + 1
            if (start > 0 && text[start - 1].isWordChar()) return null
            if (end < text.length && text[end].isWordChar()) return null
        }
        return word.lowercase()
    }

    private fun Char.isAsciiLetter(): Boolean = this in 'A'..'Z' || this in 'a'..'z'

    /** `[a-z0-9']`, case-insensitively. */
    private fun Char.isWordChar(): Boolean = isAsciiLetter() || this in '0'..'9' || this == '\''
}

/** A filler label and how often it came up — iOS `FillerCount`. */
data class FillerCount(val word: String, val count: Int)

/** The scorecard's numbers that need no model — `src/lib/analysis/delivery.ts`. */
object DeliveryStats {

    /** Syllables per second as the friendlier per-minute figure. */
    fun syllablesPerMin(hz: Double): Long = Math.round(hz * SECONDS_PER_MINUTE)

    /**
     * The user's share of the talking against everyone else, by the voiced
     * duration of final segments — only for a recording split by capture
     * source (`me` / `them`, a desktop recording). Null without evidence of
     * BOTH sides: a phone's diarized `mix` has no per-source "me", and a
     * one-sided tally is the absence of the far side, not a split.
     */
    fun talkTimeRatio(segments: List<TranscriptSegment>): Double? {
        var me = 0L
        var them = 0L
        for (s in segments) {
            if (!s.isFinal) continue
            val duration = (s.endMs - s.startMs).coerceAtLeast(0L)
            if (duration <= 0L) continue
            when (s.source) {
                "me" -> me += duration
                "them" -> them += duration
            }
        }
        if (me == 0L || them == 0L) return null
        return me.toDouble() / (me + them)
    }

    /** Hesitation sounds in the user's own (`me`) final lines — zero on a phone's `mix`. */
    fun fillerSounds(segments: List<TranscriptSegment>): Int =
        segments.filter { it.isFinal && it.source == "me" }.sumOf { FillerWords.countFillerSounds(it.text) }

    private const val SECONDS_PER_MINUTE = 60
}
