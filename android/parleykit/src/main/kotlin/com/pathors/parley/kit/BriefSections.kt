package com.pathors.parley.kit

/**
 * The saved brief, cut at its `## ` headings — the port of the desktop's
 * `splitBrief` (`src/lib/analysis/briefSections.ts`) and iOS `BriefSections`,
 * so the result page lays the brief out the way the desktop's report does:
 * the 總結 tab gets the sections, and the forward-looking one (what to open
 * with next time, how to move the deal on) moves to 後續行動, beside the
 * action items it belongs with.
 *
 * The model keeps the prompt's English headings even when it writes the body
 * in Chinese, so the known headings are matched by name and carry a [Key] the
 * app translates; an unknown heading keeps its own text.
 */
object BriefSections {

    /** Every heading the brief prompt asks for, across the lenses. */
    enum class Key {
        HIGHLIGHTS, DECISIONS, OPEN_QUESTIONS, NEXT_AGENDA, WHERE_LANDED, PAIN_OBJECTIONS,
        UNKNOWNS, NEXT_STEPS, OUTCOME, FELL_SHORT, IMPROVE, KEY_MOMENTS;

        /** The sections that say what happens next — shown under 後續行動. */
        val isNext: Boolean get() = this == NEXT_AGENDA || this == NEXT_STEPS
    }

    data class Section(
        /** Null for a heading the prompt does not name. */
        val key: Key?,
        /** The heading as written. */
        val title: String,
        val body: String,
    )

    data class Split(
        /** Text before the first heading (usually none). */
        val lead: String,
        /** The sections 總結 shows, in order. */
        val sections: List<Section>,
        /** The forward-looking sections, for 後續行動. */
        val next: List<Section>,
    )

    private val KEY_BY_HEADING = mapOf(
        "highlights" to Key.HIGHLIGHTS,
        "decisions" to Key.DECISIONS,
        "open questions" to Key.OPEN_QUESTIONS,
        "suggested next agenda" to Key.NEXT_AGENDA,
        "where this landed" to Key.WHERE_LANDED,
        "their pain and objections" to Key.PAIN_OBJECTIONS,
        "what we still don't know" to Key.UNKNOWNS,
        "next steps" to Key.NEXT_STEPS,
        "outcome" to Key.OUTCOME,
        "what fell short" to Key.FELL_SHORT,
        "how to improve" to Key.IMPROVE,
        "key moments" to Key.KEY_MOMENTS,
    )

    /** The known heading [title] is, or null. A trailing colon and a curly apostrophe are forgiven. */
    fun key(title: String): Key? {
        var normalized = title.trim(' ', '\t')
        if (normalized.endsWith(":") || normalized.endsWith("：")) normalized = normalized.dropLast(1)
        normalized = normalized.lowercase().replace("’", "'")
        return KEY_BY_HEADING[normalized]
    }

    /**
     * Undo a model's habit of bolding its headings: `**## Highlights**` is no
     * heading to the cutter, so it would come out uncut.
     */
    internal fun normalizeHeadings(markdown: String): String =
        markdown.split("\n").joinToString("\n") { line ->
            val trimmed = line.trim(' ', '\t')
            for (marker in listOf("**", "__")) {
                if (trimmed.length >= 2 * marker.length && trimmed.startsWith(marker) && trimmed.endsWith(marker)) {
                    val inner = trimmed.substring(marker.length, trimmed.length - marker.length)
                    if (inner.length >= 2 && inner.startsWith("#")) return@joinToString inner
                }
            }
            line
        }

    /** Cut a brief at its level-two headings. A brief without any comes back as one lead, to be shown whole. */
    fun split(markdown: String): Split {
        val sections = mutableListOf<Section>()
        val lead = mutableListOf<String>()
        var currentTitle: String? = null
        val currentLines = mutableListOf<String>()

        fun close() {
            val open = currentTitle ?: return
            val title = open.trim(' ', '\t')
            sections += Section(key(title), title, currentLines.joinToString("\n").trim())
        }

        val normalized = normalizeHeadings(markdown.replace("\r\n", "\n"))
        for (line in normalized.split("\n")) {
            if (line.startsWith("##") && !line.startsWith("###")) {
                val title = line.substring(2)
                if (title.firstOrNull()?.isWhitespace() == true && title.isNotBlank()) {
                    close()
                    currentTitle = title
                    currentLines.clear()
                    continue
                }
            }
            if (currentTitle != null) currentLines += line else lead += line
        }
        close()
        val kept = sections.filter { it.body.isNotEmpty() }
        return Split(
            lead = lead.joinToString("\n").trim(),
            sections = kept.filter { it.key?.isNext != true },
            next = kept.filter { it.key?.isNext == true },
        )
    }
}

/**
 * The meeting context as the desktop saves it: the background prepared
 * before the meeting, then the notes typed during it under a heading — the
 * port of `src/lib/history/meetingNotes.ts` (iOS `MeetingContextParts`), so
 * the 筆記 and 會議背景 tabs show the same two halves the desktop's do.
 */
object MeetingContextParts {
    /** The notes heading in every app language (`floating.notesHeading`), whichever language wrote the entry. */
    val NOTES_HEADINGS = listOf("會議中的筆記：", "Notes taken during the meeting:")

    /** Where the notes begin: the heading's start and the body's start. The LAST heading of any language wins. */
    private fun notesAt(context: String): Pair<Int, Int>? {
        var found: Pair<Int, Int>? = null
        for (heading in NOTES_HEADINGS) {
            val marker = "\n\n$heading\n"
            val mid = context.lastIndexOf(marker)
            val at = when {
                mid >= 0 -> mid to mid + marker.length
                context.startsWith("$heading\n") -> 0 to heading.length + 1
                else -> null
            }
            if (at != null && (found == null || at.second > found.second)) found = at
        }
        return found
    }

    /** The in-meeting notes ("" when none were taken). */
    fun notes(context: String): String {
        val at = notesAt(context) ?: return ""
        return context.substring(at.second).trim()
    }

    /** The prepared background, the notes left out ("" when there was none). */
    fun background(context: String): String {
        val cut = notesAt(context)?.let { context.substring(0, it.first) } ?: context
        return cut.trim()
    }
}
