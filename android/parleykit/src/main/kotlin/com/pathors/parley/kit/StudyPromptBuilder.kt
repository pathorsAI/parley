package com.pathors.parley.kit

import java.util.Locale

/**
 * The study stages' user messages, assembled exactly as the desktop assembles
 * them (`src/lib/ai/meetingKind.ts`, `timeline.ts`, `actionItems.ts`,
 * `report.ts`, `delivery.ts`) out of the same text — `shared/prompts/study.json`,
 * through the generated [StudyPrompts]. Nothing prompt-shaped is written here:
 * this file only knows the ORDER the pieces go in, and that order is checked
 * against what the desktop really builds (`shared/prompts/study.golden.json`,
 * `StudyPromptsGoldenTest`).
 *
 * The system prompts are not here at all: Parley Cloud's task endpoint builds
 * them (and the output schema) itself from the stage's [AiTask] — the lens,
 * the mode, the UI language — so the phone sends only the user message.
 *
 * The phone has no "about me" profile, so the desktop's `profileContext` is
 * always empty here, and it only ever analyses a finished recording, so only
 * the replay / post-call variants exist.
 */
object StudyPromptBuilder {

    private val PLACEHOLDER = Regex("""\{\{(\w+)\}\}""")

    /** Fill every `{{name}}` in one pass; a placeholder with no value is a bug. */
    fun fill(template: String, vars: Map<String, String>): String =
        PLACEHOLDER.replace(template) { match ->
            val key = match.groupValues[1]
            requireNotNull(vars[key]) { "no value for {{$key}}" }
        }

    // ── shared inputs ────────────────────────────────────────────────────────

    /**
     * The desktop's `meetingBriefText`: the free-text context plus the
     * negotiation setup, each labelled. "" when nothing was entered.
     */
    fun meetingBrief(context: String, batna: String = "", target: String = "", floor: String = ""): String {
        val parts = mutableListOf<String>()
        if (context.isNotBlank()) parts += context.trim()
        val setup = buildList {
            if (batna.isNotBlank()) add("My BATNA (best alternative if no deal): ${batna.trim()}")
            if (target.isNotBlank()) add("My target (what I'm aiming for): ${target.trim()}")
            if (floor.isNotBlank()) add("My bottom line / walk-away point: ${floor.trim()}")
        }
        if (setup.isNotEmpty()) parts += "My negotiation setup —\n" + setup.joinToString("\n")
        return parts.joinToString("\n\n")
    }

    /** The `Meeting context: …` block every stage opens its user message with, or "". */
    fun contextBlock(meetingBrief: String): String {
        val trimmed = meetingBrief.trim()
        return if (trimmed.isEmpty()) "" else StudyPrompts.MEETING_CONTEXT_PREFIX + trimmed + "\n\n"
    }

    /** The desktop's `transcriptWithTimestamps`: `[m:ss] [Speaker] text`, final lines only, oldest first. */
    fun transcriptWithTimestamps(segments: List<TranscriptSegment>, label: (TranscriptSegment) -> String): String =
        FilingSuggester.transcript(segments, label)

    /** The desktop's `transcriptAsText`: `[Speaker] text`, final lines only, oldest first. */
    fun transcriptAsText(segments: List<TranscriptSegment>, label: (TranscriptSegment) -> String): String =
        segments
            .filter { it.isFinal && it.text.isNotBlank() }
            .sortedBy { it.startMs }
            .joinToString("\n") { "[${label(it)}] ${it.text.trim()}" }

    // ── meeting kind ─────────────────────────────────────────────────────────

    fun meetingKindPrompt(meetingBrief: String, transcript: String): String =
        contextBlock(meetingBrief) + StudyPrompts.MEETING_KIND_TRANSCRIPT_HEADER + "\n" + transcript

    // ── findings (the timeline) ──────────────────────────────────────────────

    fun timelinePrompt(meetingBrief: String, evals: List<EvalDef>, transcript: String): String {
        val list = if (evals.isEmpty()) {
            StudyPrompts.TIMELINE_NO_EVALS
        } else {
            evals.joinToString("\n\n") {
                fill(StudyPrompts.TIMELINE_EVAL_ENTRY, mapOf("id" to it.id, "name" to it.name, "prompt" to it.prompt))
            }
        }
        return contextBlock(meetingBrief) +
            StudyPrompts.TIMELINE_EVALS_HEADER + "\n" + list + "\n\n" +
            StudyPrompts.TIMELINE_TRANSCRIPT_LABEL_REPLAY + ":\n" + transcript.ifEmpty { StudyPrompts.NO_SPEECH }
    }

    // ── action items ─────────────────────────────────────────────────────────

    fun actionItemsPrompt(meetingBrief: String, findings: List<TimelineEvent>, transcript: String): String {
        val list = if (findings.isEmpty()) {
            StudyPrompts.ACTION_ITEMS_NO_FINDINGS
        } else {
            findings.joinToString("\n\n") {
                fill(
                    StudyPrompts.ACTION_ITEMS_FINDING_ENTRY,
                    mapOf(
                        "id" to it.id,
                        "tag" to (it.side ?: it.category ?: StudyPrompts.ACTION_ITEMS_FINDING_TAG_FALLBACK),
                        "title" to it.title,
                        "detail" to it.detail,
                    ),
                )
            }
        }
        return contextBlock(meetingBrief) +
            StudyPrompts.ACTION_ITEMS_FINDINGS_HEADER + "\n" + list + "\n\n" +
            StudyPrompts.ACTION_ITEMS_TRANSCRIPT_HEADER + "\n" + transcript
    }

    // ── brief ────────────────────────────────────────────────────────────────

    /**
     * The brief's user message: the context, the evaluation rubric, the action
     * items as the agenda checklist (the desktop folds them in this way), then
     * the transcript.
     */
    fun briefPrompt(
        meetingBrief: String,
        evals: List<EvalDef>,
        actionItems: List<ActionItem>,
        transcript: String,
    ): String {
        val rubric = evals.joinToString("\n") {
            fill(StudyPrompts.BRIEF_RUBRIC_ENTRY, mapOf("name" to it.name, "prompt" to it.prompt))
        }
        val checklist = actionItems.joinToString("\n") {
            fill(StudyPrompts.BRIEF_CHECKLIST_ENTRY, mapOf("mark" to if (it.done) "x" else " ", "text" to it.text))
        }
        return contextBlock(meetingBrief) +
            (if (rubric.isNotEmpty()) StudyPrompts.BRIEF_RUBRIC_HEADER + "\n" + rubric + "\n\n" else "") +
            (if (checklist.isNotEmpty()) StudyPrompts.BRIEF_CHECKLIST_HEADER + "\n" + checklist + "\n\n" else "") +
            StudyPrompts.BRIEF_TRANSCRIPT_HEADER + "\n" + transcript.ifEmpty { StudyPrompts.NO_SPEECH }
    }

    // ── delivery ─────────────────────────────────────────────────────────────

    /**
     * The delivery pass's user message. [measuredRateHz] is the desktop's
     * acoustically measured articulation rate (`speechRateHz`) when the
     * recording carries one — a phone recording does not.
     */
    fun deliveryPrompt(
        meetingBrief: String,
        measuredRateHz: Double?,
        language: FilingLanguage,
        transcript: String,
    ): String {
        val mc = meetingBrief.trim()
        val rate = if (measuredRateHz != null && measuredRateHz != 0.0) {
            fill(
                StudyPrompts.DELIVERY_MEASURED_RATE_TEMPLATE,
                mapOf(
                    "rate" to String.format(Locale.ROOT, "%.1f", measuredRateHz),
                    "perMinute" to Math.round(measuredRateHz * SECONDS_PER_MINUTE).toString(),
                ),
            )
        } else {
            ""
        }
        val watchlist = fill(
            StudyPrompts.DELIVERY_WATCHLIST_TEMPLATE,
            mapOf("words" to FillerWords.watchlist(language).joinToString(", ")),
        )
        val ctx = (if (mc.isNotEmpty()) StudyPrompts.MEETING_CONTEXT_PREFIX + mc + "\n\n" else "") + rate + watchlist
        return ctx + StudyPrompts.DELIVERY_TRANSCRIPT_LABEL_POST + ":\n" + transcript
    }

    private const val SECONDS_PER_MINUTE = 60
}
