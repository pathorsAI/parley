package com.pathors.parley.kit

/**
 * One call on Parley Cloud's task API (`POST v1/ai/<id>/chat/completions`):
 * which feature this is, the version of it the phone speaks, and the bounded
 * [params] and user [slots] that pick and fill its prompt. The server — not the
 * phone — owns the system prompt, the output format, the model lane and the
 * limits; the phone sends only the feature's input (one user message) plus
 * this descriptor as the body's `parley_task`. The desktop's `AiTaskRequest`
 * (`src/lib/ai/tasks/catalog.ts`).
 *
 * Built only through the factories below, so a call site cannot hand-write an
 * id, a param or a lane. Every combination they can produce is checked against
 * the registry the cloud serves (`shared/ai-tasks/tasks.generated.json`,
 * `AiTaskContractTest`).
 */
data class AiTask(
    val id: String,
    /** Bumped only for a breaking change to the input or the output schema. */
    val version: Int,
    /** What the call bills to — the task's registry `feature`, sent as `X-Parley-Feature`. */
    val feature: CloudChat.Feature,
    /** The upstream lane this variant runs on (the registry's variant lane, else the task's). */
    val lane: String,
    val params: Map<String, String> = emptyMap(),
    val slots: Map<String, Slot> = emptyMap(),
) {
    /** User content a prompt carries: text, or a list of terms. */
    sealed interface Slot {
        data class Text(val value: String) : Slot

        data class Terms(val values: List<String>) : Slot
    }

    /** The endpoint, relative to the API base. */
    val path: String get() = "v1/ai/$id/chat/completions"

    /** The OpenAI `model` field. The server ignores it; it names the lane for logs. */
    val model: String get() = "parley-$lane"

    companion object {
        private const val VERSION = 1
        private const val SMART = "smart"
        private const val FAST = "fast"

        private fun language(language: FilingLanguage): String =
            if (language == FilingLanguage.ZH_TW) "zh-TW" else "en"

        /** The cheap classification the findings pass is shaped by. */
        fun meetingKind(): AiTask =
            AiTask("meeting_kind", VERSION, CloudChat.Feature.MEETING, FAST)

        /** The findings (the timeline), over a finished recording. */
        fun timeline(lens: AnalysisLens, language: FilingLanguage): AiTask = AiTask(
            "timeline",
            VERSION,
            CloudChat.Feature.MEETING,
            SMART,
            params = mapOf("lens" to lens.wire, "mode" to "replay", "language" to language(language)),
        )

        fun actionItems(lens: AnalysisLens, language: FilingLanguage): AiTask = AiTask(
            "action_items",
            VERSION,
            CloudChat.Feature.MEETING,
            SMART,
            params = mapOf("lens" to lens.wire, "language" to language(language)),
        )

        /** The brief: markdown, not JSON. */
        fun report(lens: AnalysisLens, language: FilingLanguage): AiTask = AiTask(
            "report",
            VERSION,
            CloudChat.Feature.REPORT,
            SMART,
            params = mapOf("lens" to lens.wire, "language" to language(language)),
        )

        /** The delivery read, after the call. */
        fun delivery(language: FilingLanguage): AiTask = AiTask(
            "delivery",
            VERSION,
            CloudChat.Feature.MEETING,
            FAST,
            params = mapOf("mode" to "post", "language" to language(language)),
        )

        /** The filing pass: a title and 2-3 folders. */
        fun filing(language: FilingLanguage): AiTask = AiTask(
            "filing",
            VERSION,
            CloudChat.Feature.MEETING,
            FAST,
            params = mapOf("language" to language(language)),
        )

        /**
         * Voice typing's rewrite. [terms] are the user's dictionary words the
         * model must not "fix"; the server caps and renders them into its prompt.
         * No slot at all when there are none.
         */
        fun polish(terms: List<String> = emptyList()): AiTask = AiTask(
            "polish",
            VERSION,
            CloudChat.Feature.VOICE_TYPING,
            FAST,
            params = mapOf("style" to "tidy"),
            slots = if (terms.isEmpty()) emptyMap() else mapOf("terms" to Slot.Terms(terms)),
        )

        /** Onboarding's microphone check: the self-introduction as background lines and terms. */
        fun summarizeIntro(language: FilingLanguage): AiTask = AiTask(
            "summarize_intro",
            VERSION,
            CloudChat.Feature.MEETING,
            FAST,
            params = mapOf("language" to language(language)),
        )
    }
}
