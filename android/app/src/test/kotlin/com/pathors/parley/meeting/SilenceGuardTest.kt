package com.pathors.parley.meeting

import com.pathors.parley.cloud.TranscriptSegmentDto
import com.pathors.parley.meeting.SilenceGuard.Listening
import com.pathors.parley.meeting.SilenceGuard.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val MINUTE = 60_000L
private const val PROMPT = 15 * MINUTE
private const val GRACE = 2 * MINUTE
private const val TICK = SilenceGuard.TICK_MS

/** The silence guard: when it asks, when it stops asking, when it ends the meeting, and what it keeps. */
class SilenceGuardTest {

    private var clock = 0L
    private val guard = SilenceGuard(now = { clock })

    /** Tick every [TICK] for [ms], returning every step that was not NONE. */
    private fun run(ms: Long, listening: Listening = Listening.TRANSCRIPT): List<Step> {
        val steps = ArrayList<Step>()
        var left = ms
        while (left > 0) {
            val step = minOf(TICK, left)
            clock += step
            left -= step
            guard.tick(listening).takeIf { it != Step.NONE }?.let(steps::add)
        }
        return steps
    }

    @Test
    fun asksAfterAQuarterOfAnHourWithoutWordsAndNotBefore() {
        assertEquals(emptyList<Step>(), run(PROMPT - TICK))
        assertFalse(guard.asking)
        assertEquals(listOf(Step.PROMPT), run(TICK))
        assertTrue(guard.asking)
    }

    @Test
    fun endsTheMeetingWhenTheQuestionGoesUnansweredForTheGrace() {
        run(PROMPT)
        assertEquals(emptyList<Step>(), run(GRACE - TICK))
        assertEquals(listOf(Step.END), run(TICK))
        // Said once: the meeting is ending, and nothing un-ends it.
        guard.onSpeech()
        assertEquals(emptyList<Step>(), run(PROMPT + GRACE))
        assertFalse(guard.keepRecording())
    }

    @Test
    fun wordsBeforeTheQuestionStartTheClockOver() {
        run(PROMPT - MINUTE)
        guard.onSpeech()
        assertEquals(emptyList<Step>(), run(PROMPT - TICK))
        assertEquals(listOf(Step.PROMPT), run(2 * TICK))
    }

    @Test
    fun wordsAfterTheQuestionWithdrawItAndStartTheClockOver() {
        run(PROMPT + MINUTE)
        guard.onSpeech()
        assertEquals(listOf(Step.DISMISS), run(TICK))
        assertFalse(guard.asking)
        // A full window again, not the rest of the old grace.
        assertEquals(emptyList<Step>(), run(PROMPT - TICK))
        assertEquals(listOf(Step.PROMPT), run(TICK))
    }

    @Test
    fun wordsInTheLastMomentOfTheGraceWinOverTheEnd() {
        run(PROMPT + GRACE - TICK)
        guard.onSpeech()
        assertEquals(listOf(Step.DISMISS), run(TICK))
    }

    @Test
    fun keepRecordingAnswersTheQuestionAndStartsTheClockOver() {
        run(PROMPT + MINUTE)
        assertTrue(guard.keepRecording())
        assertFalse(guard.asking)
        assertEquals(emptyList<Step>(), run(PROMPT - TICK))
        assertEquals(listOf(Step.PROMPT), run(TICK))
        assertEquals(listOf(Step.END), run(GRACE))
    }

    @Test
    fun keepRecordingWithNoQuestionIsNothing() {
        run(5 * MINUTE)
        assertFalse(guard.keepRecording())
        // The five minutes still count.
        assertEquals(listOf(Step.PROMPT), run(10 * MINUTE))
    }

    @Test
    fun aPauseIsNotSilenceAndStartsTheClockOver() {
        run(14 * MINUTE)
        assertEquals(emptyList<Step>(), run(3 * 60 * MINUTE, Listening.PAUSED))
        assertEquals(emptyList<Step>(), run(PROMPT - TICK))
        assertEquals(listOf(Step.PROMPT), run(TICK))
    }

    @Test
    fun aPauseWithdrawsTheQuestion() {
        run(PROMPT)
        assertEquals(listOf(Step.DISMISS), run(TICK, Listening.PAUSED))
        assertEquals(emptyList<Step>(), run(60 * MINUTE, Listening.PAUSED))
    }

    @Test
    fun aReconnectingLinkHoldsTheClockStill() {
        run(10 * MINUTE)
        assertEquals(emptyList<Step>(), run(8 * 60 * MINUTE, Listening.LINK_DOWN))
        // The ten minutes before the outage still count; the outage does not.
        assertEquals(emptyList<Step>(), run(5 * MINUTE - TICK))
        assertEquals(listOf(Step.PROMPT), run(TICK))
    }

    @Test
    fun aReconnectingLinkHoldsTheGraceStillToo() {
        run(PROMPT + MINUTE)
        assertEquals(emptyList<Step>(), run(60 * MINUTE, Listening.LINK_DOWN))
        assertTrue(guard.asking)
        assertEquals(emptyList<Step>(), run(MINUTE - TICK))
        assertEquals(listOf(Step.END), run(TICK))
    }

    @Test
    fun outOfQuotaALoudRoomKeepsTheMeetingOpen() {
        repeat(40) {
            guard.onLevel(0.0005f)
            guard.onLevel(SilenceGuard.SPEECH_LEVEL)
            assertEquals(emptyList<Step>(), run(MINUTE, Listening.AUDIO))
        }
    }

    @Test
    fun outOfQuotaAQuietRoomIsAskedAndEnded() {
        var steps = emptyList<Step>()
        repeat(17) {
            guard.onLevel(SilenceGuard.SPEECH_LEVEL / 2)
            steps = steps + run(MINUTE, Listening.AUDIO)
        }
        assertEquals(listOf(Step.PROMPT, Step.END), steps)
    }

    @Test
    fun outOfQuotaSoundWithdrawsTheQuestion() {
        run(PROMPT, Listening.AUDIO)
        guard.onLevel(0.2f)
        assertEquals(listOf(Step.DISMISS), run(TICK, Listening.AUDIO))
    }

    @Test
    fun aLoudRoomDoesNotStandInForWordsWhileTheTranscriptIsLive() {
        var steps = emptyList<Step>()
        repeat(15) {
            guard.onLevel(0.5f)
            steps = steps + run(MINUTE)
        }
        assertEquals(listOf(Step.PROMPT), steps)
    }

    @Test
    fun soundHeardBeforeTheQuotaRanOutDoesNotCountAfterIt() {
        guard.onLevel(0.5f)
        run(TICK)
        // The reading above was spent by the tick that could not use it.
        assertEquals(listOf(Step.PROMPT), run(PROMPT + TICK, Listening.AUDIO))
    }

    @Test
    fun runningOutOfQuotaStartsTheClockOverAndWithdrawsTheQuestion() {
        run(PROMPT + MINUTE)
        assertEquals(listOf(Step.DISMISS), run(TICK, Listening.AUDIO))
        assertEquals(emptyList<Step>(), run(PROMPT - 2 * TICK, Listening.AUDIO))
        assertEquals(listOf(Step.PROMPT), run(2 * TICK, Listening.AUDIO))
    }

    @Test
    fun aProcessHeldUpForHoursAsksAtOnceButStillOffersTheWholeGrace() {
        clock += 8 * 60 * MINUTE
        assertEquals(Step.PROMPT, guard.tick(Listening.TRANSCRIPT))
        clock += 8 * 60 * MINUTE
        assertEquals(Step.NONE, guard.tick(Listening.TRANSCRIPT))
        assertEquals(listOf(Step.END), run(GRACE))
    }

    @Test
    fun trimsOnlyWhenTheTranscriptVouchesForEverythingSinceTheLastWords() {
        guard.onSpeech()
        run(PROMPT)
        assertTrue(guard.trimsAfterLastWords)

        // An outage since the last words: something may have been said in it.
        run(MINUTE, Listening.LINK_DOWN)
        run(MINUTE)
        assertFalse(guard.trimsAfterLastWords)

        // Words after it: the transcript has caught up.
        guard.onSpeech()
        run(MINUTE)
        assertTrue(guard.trimsAfterLastWords)

        // No transcript at all: never.
        run(MINUTE, Listening.AUDIO)
        assertFalse(guard.trimsAfterLastWords)
    }

    @Test
    fun debugTimingParsesTwoPositiveNumbersOfSeconds() {
        assertEquals(SilenceTiming(promptAfterMs = 30_000L, graceMs = 20_000L), SilenceTiming.parse(" 30 20\n"))
        assertNull(SilenceTiming.parse(""))
        assertNull(SilenceTiming.parse("30"))
        assertNull(SilenceTiming.parse("30 0"))
        assertNull(SilenceTiming.parse("soon later"))
    }

    // ---------------------------------------------------------------- the cut

    private fun final(text: String, endMs: Long) =
        TranscriptSegmentDto(id = "mix-$endMs", text = text, startMs = endMs - 1_000, endMs = endMs)

    @Test
    fun keepsUpToTheLastWordsPlusTheMargin() {
        val finals = listOf(final("hi", 10_000), final("bye", 3_600_000), final("   ", 3_700_000))
        assertEquals(3_600_000 + SilenceGuard.TRIM_MARGIN_MS, SilenceGuard.keepMs(finals, durationMs = 4_620_000))
    }

    @Test
    fun keepsEverythingWhenNothingWasTranscribed() {
        assertNull(SilenceGuard.keepMs(emptyList(), durationMs = 17 * MINUTE))
        assertNull(SilenceGuard.keepMs(listOf(final(" ", 5_000)), durationMs = 17 * MINUTE))
    }

    @Test
    fun keepsEverythingWhenTheCutWouldNotShortenIt() {
        val finals = listOf(final("bye", 60_000))
        assertNull(SilenceGuard.keepMs(finals, durationMs = 60_000 + SilenceGuard.TRIM_MARGIN_MS))
        assertNull(SilenceGuard.keepMs(finals, durationMs = 70_000))
    }
}
