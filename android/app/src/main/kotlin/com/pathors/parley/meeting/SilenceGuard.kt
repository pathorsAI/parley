package com.pathors.parley.meeting

import com.pathors.parley.cloud.TranscriptSegmentDto

/**
 * How long the guard waits. The defaults are the desktop's
 * (`src/lib/meeting/silenceGuard.ts`); a debug build may shorten them to try
 * the flow in seconds instead of a quarter of an hour.
 */
data class SilenceTiming(
    /** Nothing heard for this long: ask whether the meeting is over. */
    val promptAfterMs: Long = 15 * 60_000L,
    /** Unanswered for this long after asking: end the meeting. */
    val graceMs: Long = 2 * 60_000L,
) {
    companion object {
        /**
         * "<prompt seconds> <grace seconds>", as a debug build reads it from a
         * file; null for anything else, which leaves the defaults in place.
         */
        fun parse(text: String): SilenceTiming? {
            val parts = text.trim().split(Regex("\\s+")).mapNotNull { it.toLongOrNull() }
            if (parts.size != 2 || parts.any { it <= 0 }) return null
            return SilenceTiming(promptAfterMs = parts[0] * 1_000L, graceMs = parts[1] * 1_000L)
        }
    }
}

/**
 * The silence guard: a meeting nobody is talking in any more is asked whether
 * it is over, and ends itself if nobody answers.
 *
 * A meeting only stops when someone presses End. Leave the room without
 * pressing it and the phone keeps recording: one account saved recordings of
 * 17.8, 14.2 and 7.3 hours that way, none of which can be transcribed again
 * (#887). The desktop has had this guard since #615; this is the same rule.
 *
 * It listens to the transcript, not the audio level (a quiet room is never
 * digitally silent), except when no transcript can arrive at all: out of
 * quota, or the live transcript stopped for good. Then the microphone's level
 * is all there is, and the bar for "someone is talking" is set low on purpose
 * — a meeting kept open by an air conditioner costs a long file; one ended
 * under a quiet speaker costs the meeting.
 *
 * Pure: no Android, no coroutines, and its only clock is [now], so every rule
 * here is a unit test. The session ticks it and acts on the [Step] it returns.
 * Every member is synchronized — words arrive on the relay's threads, levels on
 * the microphone's, answers on the main thread.
 */
class SilenceGuard(
    private val now: () -> Long,
    private val timing: SilenceTiming = SilenceTiming(),
) {
    /** What the guard can hear at the moment of a [tick]. */
    enum class Listening {
        /** Recording with a live transcript: words are the proof of speech. */
        TRANSCRIPT,

        /** Recording, but no transcript is coming: the audio level is the proof. */
        AUDIO,

        /**
         * The relay is reconnecting (or still connecting): nothing can be
         * transcribed however much is said, so the clock stands still.
         */
        LINK_DOWN,

        /** Paused. The user's own silence: the clock starts over on resume. */
        PAUSED,
    }

    /** What the session does after a [tick]. */
    enum class Step { NONE, PROMPT, DISMISS, END }

    private var lastTickAt = now()
    private var silentMs = 0L

    /** How long the question has gone unanswered; null when not asking. */
    private var askedForMs: Long? = null
    private var mode: Listening? = null
    private var spoke = false
    private var loud = false

    /** [Step.END] has been returned: the meeting is ending, and it is said once. */
    private var ended = false

    /** The link dropped since the last transcribed words. See [trimsAfterLastWords]. */
    private var outageSinceWords = false

    /** True between [Step.PROMPT] and its answer, withdrawal or [Step.END]. */
    val asking: Boolean @Synchronized get() = askedForMs != null && !ended

    /**
     * Whether a meeting this guard ends may be cut a little after its last
     * transcribed words. Only when the transcript vouches for everything since
     * them: it was live at the end and never dropped in between. Otherwise
     * words may have been spoken that no segment records, and the recording is
     * their only copy.
     */
    val trimsAfterLastWords: Boolean
        @Synchronized get() = mode == Listening.TRANSCRIPT && !outageSinceWords

    /** The relay delivered words (a final run, or the tail still being spoken). */
    @Synchronized
    fun onSpeech() {
        spoke = true
        outageSinceWords = false
    }

    /** One reading of the microphone's level, 0..1. */
    @Synchronized
    fun onLevel(level: Float) {
        if (level >= SPEECH_LEVEL) loud = true
    }

    /**
     * "Keep recording": the question is answered and the clock starts over.
     *
     * @return whether there was a question to answer.
     */
    @Synchronized
    fun keepRecording(): Boolean {
        if (askedForMs == null || ended) return false
        startOver()
        return true
    }

    /** Forget the silence so far and any question — a pause, or a new start. */
    @Synchronized
    fun reset() = startOver()

    /**
     * Look at the meeting now. Call it every [TICK_MS] or so while the meeting
     * is in progress; how often does not change the outcome, only how soon it
     * is noticed.
     */
    @Synchronized
    fun tick(listening: Listening): Step {
        val at = now()
        val elapsed = (at - lastTickAt).coerceAtLeast(0L)
        lastTickAt = at
        val heard = spoke || (listening == Listening.AUDIO && loud)
        spoke = false
        loud = false
        val changedEars = mode != null && mode != listening &&
            listening.counts && mode?.counts == true
        mode = listening
        if (ended) return Step.NONE

        return when {
            listening == Listening.PAUSED -> withdraw()
            // What counted as silence under the old ears proves nothing to
            // the new ones.
            heard || changedEars -> withdraw()
            listening == Listening.LINK_DOWN -> {
                outageSinceWords = true
                Step.NONE
            }
            else -> count(elapsed)
        }
    }

    private fun count(elapsed: Long): Step {
        val asked = askedForMs
        if (asked == null) {
            // Uncapped: a process that was held up for an hour has an hour of
            // silence behind it, and should ask straight away.
            silentMs += elapsed
            if (silentMs < timing.promptAfterMs) return Step.NONE
            askedForMs = 0L
            return Step.PROMPT
        }
        // Capped: the grace is time the question was actually on offer, and a
        // held-up process offered it to nobody.
        val waited = asked + elapsed.coerceAtMost(MAX_GRACE_STEP_MS)
        askedForMs = waited
        if (waited < timing.graceMs) return Step.NONE
        ended = true
        return Step.END
    }

    private fun withdraw(): Step {
        val wasAsking = askedForMs != null
        startOver()
        return if (wasAsking) Step.DISMISS else Step.NONE
    }

    private fun startOver() {
        silentMs = 0L
        askedForMs = null
    }

    private val Listening.counts: Boolean
        get() = this == Listening.TRANSCRIPT || this == Listening.AUDIO

    companion object {
        /** How often the session looks. Coarse on purpose: it measures minutes. */
        const val TICK_MS = 5_000L

        /** Recording kept past the last transcribed words when the guard ends it. */
        const val TRIM_MARGIN_MS = 30_000L

        /**
         * The level (RMS, 0..1) at or above which one microphone reading
         * counts as someone talking, when the level is all there is to go on.
         * About -46 dBFS: above a quiet room's noise floor on a phone
         * microphone, below speech from across a table. One such reading in a
         * quarter of an hour keeps the meeting open, so it errs towards not
         * ending.
         */
        const val SPEECH_LEVEL = 0.005f

        /** The most one tick may add to the unanswered time. */
        const val MAX_GRACE_STEP_MS = 4 * TICK_MS

        /**
         * How much of the recording to keep when the guard ends a meeting: up
         * to the end of the last transcribed words plus [TRIM_MARGIN_MS], on
         * the recording's own timeline. Null when nothing was transcribed —
         * there is nothing to anchor a cut to, so the whole recording is kept
         * — and when the cut would not shorten it.
         */
        fun keepMs(finals: List<TranscriptSegmentDto>, durationMs: Long): Long? {
            val lastWords = finals.filter { it.text.isNotBlank() }.maxOfOrNull { it.endMs } ?: return null
            val keep = lastWords + TRIM_MARGIN_MS
            return keep.takeIf { it < durationMs }
        }
    }
}
