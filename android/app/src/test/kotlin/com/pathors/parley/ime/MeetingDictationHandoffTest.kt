package com.pathors.parley.ime

import com.pathors.parley.meeting.MeetingState
import com.pathors.parley.meeting.MicReopenGate
import com.pathors.parley.meeting.PausableMeeting
import com.pathors.parley.meeting.PauseLatch
import com.pathors.parley.meeting.PauseToggle
import java.util.Collections
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The meeting ↔ voice-keyboard handoff (B12): a recording meeting is paused
 * before a dictation opens the microphone, stays paused through the dictation's
 * transcription, and is resumed only when the dictation is terminal *and* its
 * own record is released — and only if the pause is still the one the
 * dictation made.
 *
 * The fake meeting runs on the real [PauseLatch], and reports the user's
 * resume to the handoff from inside the latch exactly as `MeetingSession`
 * does, so the epoch rules under test are the production ones.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class MeetingDictationHandoffTest {

    /** A meeting with the session's pause rules and an observable microphone. */
    private class FakeMeeting(
        initial: MeetingState,
        /** `MeetingSession.onResumedByUser`: called under the latch, with the resume. */
        private val onResumedByUser: (PausableMeeting) -> MicReopenGate?,
        /** Where a gated reopen waits — `MeetingSession`'s own scope. */
        private val reopenScope: () -> CoroutineScope,
    ) : PausableMeeting {
        private val _state = MutableStateFlow(initial)
        override val state: StateFlow<MeetingState> = _state.asStateFlow()
        private val latch = PauseLatch(_state)

        /** Whether the reader thread has let go of the AudioRecord. */
        val micReleased = MutableStateFlow(initial != MeetingState.Recording)

        /** Everything done to the meeting, in order. */
        val events: MutableList<String> = Collections.synchronizedList(mutableListOf())

        // The real pause only asks the reader thread; the record is let go of
        // later — tests release it explicitly.
        override fun pauseForHandoff(): Long? =
            latch.toggle(PauseToggle.PAUSE) { events += HANDOFF_PAUSE }

        override fun resumeIfStill(epoch: Long): Boolean =
            latch.toggle(PauseToggle.RESUME, expectedEpoch = epoch) {
                events += HANDOFF_RESUME
                micReleased.value = false
            } != null

        override suspend fun awaitMicReleased(timeoutMs: Long): Boolean =
            withTimeoutOrNull(timeoutMs) { micReleased.first { it } } != null

        // The user's buttons.
        fun userPause() {
            latch.toggle(PauseToggle.PAUSE) { events += USER_PAUSE }
        }

        /** How many times the user's resume actually reopened the record. */
        val micReopens = AtomicInteger()

        /**
         * `MeetingSession.resume` → `reopenMic`: reopen at once without a gate;
         * with one, wait for it off the latch and reopen only if the epoch is
         * still the resume's. (The session also cancels the wait on pause; the
         * fake leaves that out so the epoch re-check is what is exercised.)
         */
        fun userResume() {
            latch.toggle(PauseToggle.RESUME) { epoch ->
                events += USER_RESUME
                val gate = onResumedByUser(this)
                if (gate == null) {
                    reopenMic()
                } else {
                    reopenScope().launch {
                        gate()
                        latch.ifCurrent<Unit>(epoch) { reopenMic() }
                    }
                }
            }
        }

        private fun reopenMic() {
            micReopens.incrementAndGet()
            micReleased.value = false
        }

        fun startRecording() {
            _state.value = MeetingState.Recording
            micReleased.value = false
        }

        fun stop() {
            _state.value = MeetingState.Finishing
            micReleased.value = true
            _state.value = MeetingState.Finished(recordingId = "r1", pendingUpload = false, dropped = false)
            events += "stopped"
        }

        fun discard() {
            _state.value = MeetingState.Finished(recordingId = null, pendingUpload = false, dropped = true)
            micReleased.value = true
            events += "discarded"
        }

        val handoffResumes: Int get() = events.count { it == HANDOFF_RESUME }
        val handoffPauses: Int get() = events.count { it == HANDOFF_PAUSE }
    }

    /** A dictation as the handoff sees it — what [DictationSession] publishes. */
    private class FakeDictation(private val onExpire: () -> Unit = {}) : MicBorrower {
        private val _state = MutableStateFlow<DictationState>(DictationState.Idle)
        override val state: StateFlow<DictationState> = _state.asStateFlow()

        /** True until the dictation opens its record; tests open and release it. */
        override val micFree = MutableStateFlow(true)

        private val expireCalls = AtomicInteger()
        private val yieldCalls = AtomicInteger()
        val expires: Int get() = expireCalls.get()
        val yields: Int get() = yieldCalls.get()

        override fun expire() {
            expireCalls.incrementAndGet()
            onExpire()
        }

        override fun yieldMic() {
            yieldCalls.incrementAndGet()
        }

        fun openMic() { micFree.value = false }
        fun releaseMic() { micFree.value = true }

        fun connecting() { _state.value = DictationState.Connecting }
        fun listening() { _state.value = DictationState.Listening }
        fun finishing() { _state.value = DictationState.Finishing }
        fun done(text: String = "你好") { _state.value = DictationState.Done(text, polished = true) }
        fun failed(reason: DictationFailure) {
            _state.value = DictationState.Failed(reason, partialText = "")
        }
        fun cancelled() { _state.value = DictationState.Cancelled }
    }

    /** Where the meetings report the user's resume: the handoff under test, once built. */
    private var userResumeListener: (PausableMeeting) -> MicReopenGate? = { null }

    /** Where the meetings' gated reopens run: the test's background scope, once built. */
    private var gatedReopenScope: CoroutineScope? = null

    private fun newMeeting(initial: MeetingState = MeetingState.Recording) =
        FakeMeeting(
            initial,
            onResumedByUser = { userResumeListener(it) },
            reopenScope = { checkNotNull(gatedReopenScope) { "build the handoff first" } },
        )

    private var current: FakeMeeting? = newMeeting()
    private val meeting: FakeMeeting get() = current!!
    private val logs = Collections.synchronizedList(mutableListOf<String>())

    private fun TestScope.handoff(
        watchdogMs: Long = WATCHDOG_MS,
        scope: CoroutineScope = backgroundScope,
    ) = MeetingDictationHandoff(
        meeting = { current },
        scope = scope,
        watchdogMs = watchdogMs,
        micReleaseTimeoutMs = MIC_TIMEOUT_MS,
        connectingWaitMs = CONNECTING_MS,
        log = { logs += it },
    ).also {
        userResumeListener = it::onMeetingResumedByUser
        gatedReopenScope = backgroundScope
    }

    /** What DictationSession.start() does up to launching the capture. */
    private fun TestScope.startDictation(handoff: MeetingDictationHandoff, dictation: FakeDictation): Long {
        dictation.connecting()
        val generation = handoff.begin(dictation)
        runCurrent()
        return generation
    }

    /** What DictationSession.capture() does right before opening its record. */
    private fun TestScope.micFreeAsync(handoff: MeetingDictationHandoff, generation: Long): Deferred<Boolean> =
        backgroundScope.async { handoff.awaitMicFree(generation) }

    // ── the normal flow ──────────────────────────────────────────────────────

    @Test
    fun `pauses before the mic, holds through transcription, resumes when done`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()

        val generation = startDictation(handoff, dictation)
        // Paused synchronously, before the dictation's capture runs at all.
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertTrue(handoff.holdsMeeting)

        // The dictation may not open its microphone until the meeting's is released.
        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        assertFalse("dictation must wait for the meeting's AudioRecord", micFree.isCompleted)
        meeting.micReleased.value = true
        runCurrent()
        assertTrue(micFree.getCompleted())

        dictation.listening()
        dictation.openMic()
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)

        // Transcribing: the microphone is closed but the meeting must still wait.
        dictation.finishing()
        dictation.releaseMic()
        runCurrent()
        advanceTimeBy(30_000)
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(0, meeting.handoffResumes)

        dictation.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(listOf(HANDOFF_PAUSE, HANDOFF_RESUME), meeting.events)
        assertFalse(handoff.holdsMeeting)
        assertEquals(0, handoff.activeCount)
    }

    @Test
    fun `no meeting means no side effects and no waiting`() = runTest {
        current = null
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        assertFalse(handoff.holdsMeeting)

        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        assertTrue(micFree.getCompleted())

        dictation.done()
        runCurrent()
        assertEquals(0, handoff.activeCount)
        assertTrue(logs.isEmpty())
    }

    @Test
    fun `a meeting that has already ended is left alone`() = runTest {
        meeting.stop()
        meeting.events.clear()
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)

        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        assertTrue(micFree.getCompleted())

        dictation.done()
        runCurrent()
        assertTrue(meeting.events.isEmpty())
        assertTrue(meeting.state.value is MeetingState.Finished)
    }

    // ── the meeting ends under the dictation ─────────────────────────────────

    @Test
    fun `meeting stopped while dictation records is not resumed`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        meeting.stop()

        dictation.finishing()
        dictation.done()
        runCurrent()

        assertTrue(meeting.state.value is MeetingState.Finished)
        assertEquals(0, meeting.handoffResumes)
        assertFalse(handoff.holdsMeeting)
        assertEquals(0, handoff.activeCount)
    }

    @Test
    fun `meeting stopped while dictation transcribes is not resumed`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.finishing()
        runCurrent()
        meeting.stop()

        dictation.done()
        runCurrent()

        assertTrue(meeting.state.value is MeetingState.Finished)
        assertEquals(0, meeting.handoffResumes)
        assertFalse(handoff.holdsMeeting)
    }

    @Test
    fun `meeting discarded during dictation is not resumed`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        meeting.discard()

        dictation.cancelled()
        runCurrent()

        assertEquals(
            MeetingState.Finished(recordingId = null, pendingUpload = false, dropped = true),
            meeting.state.value,
        )
        assertEquals(0, meeting.handoffResumes)
        assertFalse(handoff.holdsMeeting)
    }

    @Test
    fun `a stopped meeting is dropped at once, not when the dictation ends`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        assertTrue(handoff.holdsMeeting)

        meeting.stop()
        runCurrent()

        // The dictation is still running, but the meeting is no longer referenced.
        assertFalse(handoff.holdsMeeting)
        assertEquals(1, handoff.activeCount)

        dictation.done()
        runCurrent()
        assertEquals(0, meeting.handoffResumes)
        assertEquals(0, handoff.activeCount)
    }

    @Test
    fun `a discarded meeting is dropped at once, not when the dictation ends`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.finishing()

        meeting.discard()
        runCurrent()

        assertFalse(handoff.holdsMeeting)
        assertEquals(1, handoff.activeCount)

        dictation.done()
        runCurrent()
        assertEquals(0, meeting.handoffResumes)
    }

    @Test
    fun `meeting replaced by a new one during dictation is not touched`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        val old = meeting
        old.stop()
        val next = newMeeting()
        current = next

        dictation.done()
        runCurrent()

        assertEquals(0, old.handoffResumes)
        assertTrue(next.events.isEmpty())
        assertEquals(MeetingState.Recording, next.state.value)
    }

    // ── the user's own pause and resume win ──────────────────────────────────

    @Test
    fun `a meeting the user paused first stays paused`() = runTest {
        meeting.userPause()
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        assertFalse(handoff.holdsMeeting)

        // Still waits for the user's pause to have released the record.
        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        assertFalse(micFree.isCompleted)
        meeting.micReleased.value = true
        runCurrent()
        assertTrue(micFree.getCompleted())

        dictation.listening()
        dictation.finishing()
        dictation.done()
        runCurrent()

        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(listOf(USER_PAUSE), meeting.events)
    }

    @Test
    fun `user resumes mid-recording - no second resume when dictation ends`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        meeting.userResume()

        dictation.done()
        runCurrent()

        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(listOf(HANDOFF_PAUSE, USER_RESUME), meeting.events)
        assertFalse(handoff.holdsMeeting)
    }

    @Test
    fun `user resumes mid-transcription - no second resume when dictation ends`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.finishing()
        runCurrent()
        meeting.userResume()

        dictation.done()
        runCurrent()

        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(0, meeting.handoffResumes)
    }

    @Test
    fun `user resumes then pauses again mid-dictation - their pause stands`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        meeting.userResume()
        meeting.userPause()

        dictation.finishing()
        dictation.done()
        runCurrent()

        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(0, meeting.handoffResumes)
    }

    @Test
    fun `user stops the meeting mid-dictation from paused`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        meeting.stop()
        dictation.failed(DictationFailure.RELAY_ERROR)
        runCurrent()
        assertEquals(0, meeting.handoffResumes)
        assertFalse(handoff.holdsMeeting)
    }

    @Test
    fun `the user's resume drops our pause and stops a dictation still capturing`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()

        meeting.userResume()

        // Cleared synchronously, in the same step as the resume.
        assertFalse(handoff.holdsMeeting)
        assertEquals(1, dictation.yields)
        assertEquals(1, handoff.activeCount)

        // The dictation stops as asked and finishes with its words.
        dictation.finishing()
        dictation.releaseMic()
        dictation.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(listOf(HANDOFF_PAUSE, USER_RESUME), meeting.events)
        assertEquals(0, handoff.activeCount)
    }

    @Test
    fun `the user's resume leaves a transcribing dictation alone`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.finishing()
        runCurrent()

        meeting.userResume()

        assertFalse(handoff.holdsMeeting)
        assertEquals("a dictation that already let go of the mic is not stopped", 0, dictation.yields)
        // Nothing to wait for: the record reopens in the same step as the resume.
        assertEquals(1, meeting.micReopens.get())

        dictation.done()
        runCurrent()
        assertEquals(0, meeting.handoffResumes)
    }

    @Test
    fun `the user's resume stops only the dictations still capturing`() = runTest {
        val handoff = handoff()
        val capturing = FakeDictation()
        val transcribing = FakeDictation()
        startDictation(handoff, transcribing)
        transcribing.listening()
        transcribing.finishing()
        startDictation(handoff, capturing)
        capturing.listening()
        runCurrent()

        meeting.userResume()

        assertEquals(1, capturing.yields)
        assertEquals(0, transcribing.yields)
        assertFalse(handoff.holdsMeeting)
    }

    @Test
    fun `a dictation the user resumed over never pauses the meeting again`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        meeting.userResume()
        assertEquals(1, dictation.yields)

        // The capture reaches the microphone after the user took the meeting
        // back: no second pause, and no mic for the dictation either.
        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        assertFalse(micFree.getCompleted())
        assertEquals(1, meeting.handoffPauses)
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertFalse(handoff.holdsMeeting)
    }

    // ── the user's resume waits for the stopped dictation's record ───────────

    @Test
    fun `the user's resume reopens the meeting mic only once the stopped dictation released its record`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()

        meeting.userResume()
        runCurrent()
        assertEquals(1, dictation.yields)
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals("must not open over the dictation's record", 0, meeting.micReopens.get())

        // Asked to stop, the dictation's reader thread takes its time letting go.
        advanceTimeBy(MIC_TIMEOUT_MS - 1)
        runCurrent()
        assertEquals(0, meeting.micReopens.get())

        dictation.finishing()
        dictation.releaseMic()
        runCurrent()
        assertEquals(1, meeting.micReopens.get())
    }

    @Test
    fun `a pause while the user's resume waits on the dictation mic skips the stale reopen`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()

        meeting.userResume()
        runCurrent()
        meeting.userPause()

        dictation.finishing()
        dictation.releaseMic()
        runCurrent()
        assertEquals("the epoch moved: the pause wins", 0, meeting.micReopens.get())
        assertEquals(MeetingState.Paused, meeting.state.value)
    }

    @Test
    fun `a stopped dictation mic that never lets go still lets the meeting reopen after the timeout`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()

        meeting.userResume()
        advanceTimeBy(MIC_TIMEOUT_MS + 1)
        runCurrent()
        assertEquals(1, meeting.micReopens.get())
        assertTrue(logs.any { "stopped dictation's microphone was not released" in it })
    }

    // ── one dictation at a time is told the mic is free ──────────────────────

    /**
     * A predecessor that [MeetingDictationHandoff.awaitMicFree] has said yes
     * to, but that has not opened its record yet — its `micFree` still reads
     * true — and a replacement asking for the microphone meanwhile.
     */
    private fun TestScope.predecessorHoldingTheReservation(
        handoff: MeetingDictationHandoff,
    ): Triple<FakeDictation, Long, Deferred<Boolean>> {
        val predecessor = FakeDictation()
        val g1 = startDictation(handoff, predecessor)
        meeting.micReleased.value = true
        val first = micFreeAsync(handoff, g1)
        runCurrent()
        assertTrue(first.getCompleted())
        assertTrue("the predecessor has not opened its record yet", predecessor.micFree.value)

        val g2 = startDictation(handoff, FakeDictation())
        val second = micFreeAsync(handoff, g2)
        runCurrent()
        assertFalse("must not be told yes while the predecessor holds the reservation", second.isCompleted)
        return Triple(predecessor, g1, second)
    }

    @Test
    fun `a replacement waits for the predecessor to give back its mic reservation`() = runTest {
        val handoff = handoff()
        val (predecessor, g1, second) = predecessorHoldingTheReservation(handoff)

        // Its capture runs and ends; until the reservation is handed back the
        // replacement still waits.
        predecessor.openMic()
        predecessor.releaseMic()
        runCurrent()
        assertFalse(second.isCompleted)

        handoff.releaseMicReservation(g1)
        runCurrent()
        assertTrue(second.getCompleted())
    }

    @Test
    fun `a predecessor that ends gives back its mic reservation`() = runTest {
        val handoff = handoff()
        val (_, g1, second) = predecessorHoldingTheReservation(handoff)

        // DictationSession.dispose → requestEnd → the watcher ends the generation.
        handoff.requestEnd(g1)
        runCurrent()
        assertTrue(second.getCompleted())
        assertEquals(1, handoff.activeCount)
        assertEquals("the replacement still runs", MeetingState.Paused, meeting.state.value)
    }

    @Test
    fun `a reservation that is never given back refuses the replacement`() = runTest {
        val handoff = handoff()
        val (_, _, second) = predecessorHoldingTheReservation(handoff)

        advanceTimeBy(MIC_TIMEOUT_MS + 1)
        runCurrent()
        assertFalse(second.getCompleted())
        assertTrue(logs.any { "still held the microphone" in it })
    }

    // ── every way a dictation ends gives the meeting back ────────────────────

    @Test
    fun `cancelled dictation resumes the meeting`() = runTest {
        assertResumesAfter { it.cancelled() }
    }

    @Test
    fun `mic failure resumes the meeting`() = runTest {
        assertResumesAfter { it.failed(DictationFailure.MIC_UNAVAILABLE) }
    }

    @Test
    fun `transcription error resumes the meeting`() = runTest {
        assertResumesAfter {
            it.listening()
            it.failed(DictationFailure.RELAY_ERROR)
        }
    }

    @Test
    fun `quota and sign-in failures resume the meeting`() = runTest {
        assertResumesAfter { it.failed(DictationFailure.QUOTA_EXCEEDED) }
        assertResumesAfter { it.failed(DictationFailure.NOT_SIGNED_IN) }
    }

    @Test
    fun `empty dictation resumes the meeting`() = runTest {
        assertResumesAfter {
            it.listening()
            it.finishing()
            it.done(text = "")
        }
    }

    /** A dictation that never opened its record: the meeting resumes with no wait. */
    private fun TestScope.assertResumesAfter(ending: (FakeDictation) -> Unit) {
        current = newMeeting()
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        assertEquals(MeetingState.Paused, meeting.state.value)
        ending(dictation)
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(1, meeting.handoffResumes)
        assertEquals(0, handoff.activeCount)
        assertFalse(handoff.holdsMeeting)
    }

    // ── the reverse handoff waits for the dictation's own record ─────────────

    @Test
    fun `cancelled dictation still holding its mic - meeting resumes only once it is released`() = runTest {
        assertResumesOnlyAfterRelease { dictation, _ -> dictation.cancelled() }
    }

    @Test
    fun `failed dictation still holding its mic - meeting resumes only once it is released`() = runTest {
        assertResumesOnlyAfterRelease { dictation, _ -> dictation.failed(DictationFailure.RELAY_ERROR) }
    }

    @Test
    fun `disposed dictation still holding its mic - meeting resumes only once it is released`() = runTest {
        // DictationService.clear → DictationSession.dispose: no terminal state, just requestEnd.
        assertResumesOnlyAfterRelease { _, end -> end() }
    }

    private fun TestScope.assertResumesOnlyAfterRelease(
        ending: (dictation: FakeDictation, requestEnd: () -> Unit) -> Unit,
    ) {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()

        ending(dictation) { handoff.requestEnd(generation) }
        runCurrent()
        advanceTimeBy(MIC_TIMEOUT_MS - 1)
        runCurrent()

        // Ended, but its reader thread still holds the record.
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(0, meeting.handoffResumes)
        assertEquals(1, handoff.activeCount)
        assertTrue(handoff.holdsMeeting)

        dictation.releaseMic()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(1, meeting.handoffResumes)
        assertEquals(0, handoff.activeCount)
        assertFalse(handoff.holdsMeeting)
    }

    @Test
    fun `disposed dictation that never opened its mic resumes the meeting at once`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)

        handoff.requestEnd(generation)
        runCurrent()

        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(0, handoff.activeCount)
    }

    @Test
    fun `a dictation mic that never lets go still gives the meeting back after the timeout`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()
        dictation.cancelled()
        runCurrent()

        advanceTimeBy(MIC_TIMEOUT_MS - 1)
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)

        advanceTimeBy(2)
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertTrue(logs.any { "microphone not released" in it })
    }

    @Test
    fun `requestEnd for an unknown generation is a no-op`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        handoff.requestEnd(generation + 100)
        handoff.requestEnd(MeetingDictationHandoff.NO_GENERATION)
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(1, handoff.activeCount)
    }

    // ── end() ────────────────────────────────────────────────────────────────

    @Test
    fun `end mid-dictation ends the generation and resumes`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        dictation.listening()

        handoff.end(generation)
        runCurrent()

        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(0, handoff.activeCount)

        // The ended session publishing a late state changes nothing.
        dictation.done()
        runCurrent()
        assertEquals(1, meeting.handoffResumes)
    }

    @Test
    fun `terminal then end resumes exactly once`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        dictation.done()
        runCurrent()
        handoff.end(generation)
        handoff.end(generation)
        handoff.requestEnd(generation)
        runCurrent()
        assertEquals(1, meeting.handoffResumes)
    }

    @Test
    fun `awaitMicFree for an ended generation never re-pauses and refuses a recording meeting`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        dictation.cancelled()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)

        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        assertFalse(micFree.getCompleted())
        assertEquals(1, meeting.handoffPauses)
        assertEquals(MeetingState.Recording, meeting.state.value)
    }

    // ── generations ──────────────────────────────────────────────────────────

    @Test
    fun `overlapping dictations share one pause and the last one out resumes`() = runTest {
        val handoff = handoff()
        val first = FakeDictation()
        val second = FakeDictation()
        val g1 = startDictation(handoff, first)
        val g2 = startDictation(handoff, second)
        assertNotEquals(g1, g2)
        assertEquals(1, meeting.handoffPauses)

        // The earlier dictation's cleanup must not resume under the newer one.
        first.done()
        runCurrent()
        handoff.end(g1)
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertTrue(handoff.holdsMeeting)

        second.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(1, meeting.handoffResumes)
    }

    @Test
    fun `newer dictation ending first still waits for the older one`() = runTest {
        val handoff = handoff()
        val first = FakeDictation()
        val second = FakeDictation()
        startDictation(handoff, first)
        startDictation(handoff, second)

        second.cancelled()
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)

        first.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
    }

    @Test
    fun `back-to-back dictations - a stale end cannot resume the next pause`() = runTest {
        val handoff = handoff()
        val first = FakeDictation()
        val g1 = startDictation(handoff, first)
        first.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)

        val second = FakeDictation()
        startDictation(handoff, second)
        assertEquals(MeetingState.Paused, meeting.state.value)

        // The first session's dispose arriving late (the keyboard commits, then clears).
        handoff.end(g1)
        handoff.requestEnd(g1)
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)

        second.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(2, meeting.handoffPauses)
        assertEquals(2, meeting.handoffResumes)
    }

    @Test
    fun `a dictation started after the user resumed re-pauses the meeting`() = runTest {
        val handoff = handoff()
        val first = FakeDictation()
        startDictation(handoff, first)
        meeting.userResume()

        // While the first is still finishing, a second one starts: the stale
        // pause is dropped and a fresh one taken for the microphone.
        val second = FakeDictation()
        startDictation(handoff, second)
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(2, meeting.handoffPauses)

        first.done()
        second.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(1, meeting.handoffResumes)
    }

    @Test
    fun `a replacing dictation waits for the one it replaces to release its record`() = runTest {
        val handoff = handoff()
        val old = FakeDictation()
        val g1 = startDictation(handoff, old)
        meeting.micReleased.value = true
        old.listening()
        old.openMic()

        val replacement = FakeDictation()
        val g2 = startDictation(handoff, replacement)
        // DictationService disposes the old session after the new one has begun.
        handoff.requestEnd(g1)

        val micFree = micFreeAsync(handoff, g2)
        runCurrent()
        assertFalse("must not open on top of the old session's record", micFree.isCompleted)

        old.releaseMic()
        runCurrent()
        assertTrue(micFree.getCompleted())
        // The replacement is still running, so the meeting stays paused.
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(1, handoff.activeCount)
    }

    @Test
    fun `a replaced dictation whose record never lets go refuses the mic`() = runTest {
        val handoff = handoff()
        val old = FakeDictation()
        startDictation(handoff, old)
        meeting.micReleased.value = true
        old.listening()
        old.openMic()

        val replacement = FakeDictation()
        val g2 = startDictation(handoff, replacement)
        val micFree = micFreeAsync(handoff, g2)
        advanceTimeBy(MIC_TIMEOUT_MS + 1)
        runCurrent()
        assertFalse(micFree.getCompleted())
        assertTrue(logs.any { "earlier dictation" in it })
    }

    @Test(timeout = 30_000)
    fun `concurrent dictations from many threads leave the meeting recording`() {
        val meeting = newMeeting()
        current = meeting
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val handoff = MeetingDictationHandoff(meeting = { current }, scope = scope)
        val dictations = List(DICTATIONS) { FakeDictation() }
        val workers = Executors.newFixedThreadPool(WORKERS)
        try {
            val ready = CountDownLatch(1)
            val tasks: List<Future<Unit>> = dictations.map { dictation ->
                workers.submit(Callable {
                    check(ready.await(5, TimeUnit.SECONDS)) { "start gate never opened" }
                    dictation.connecting()
                    val generation = handoff.begin(dictation)
                    check(generation != MeetingDictationHandoff.NO_GENERATION) { "scope is live" }
                    Thread.yield()
                    when (generation % 3) {
                        0L -> dictation.done()
                        1L -> handoff.requestEnd(generation)
                        else -> handoff.end(generation)
                    }
                })
            }
            ready.countDown()
            // get() rethrows anything a worker threw.
            tasks.forEach { it.get(10, TimeUnit.SECONDS) }

            // Assert before cancelling the scope: cancelling it ends every
            // generation, which would hide a leak.
            val deadline = System.currentTimeMillis() + 10_000
            while (System.currentTimeMillis() < deadline &&
                (handoff.activeCount > 0 || handoff.holdsMeeting)
            ) {
                Thread.sleep(10)
            }
            assertEquals(0, handoff.activeCount)
            assertFalse(handoff.holdsMeeting)
            assertEquals(MeetingState.Recording, meeting.state.value)
            assertEquals(meeting.handoffPauses, meeting.handoffResumes)
        } finally {
            workers.shutdownNow()
            assertTrue(workers.awaitTermination(5, TimeUnit.SECONDS))
            runBlocking { scope.coroutineContext.job.cancelAndJoin() }
        }
    }

    // ── nothing stays paused forever ─────────────────────────────────────────

    @Test
    fun `watchdog expires a hung transcription and resumes the meeting`() = runTest {
        val handoff = handoff(watchdogMs = 60_000)
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.finishing()

        advanceTimeBy(59_999)
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(0, dictation.expires)

        advanceTimeBy(2)
        runCurrent()
        assertEquals(1, dictation.expires)
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(0, handoff.activeCount)
    }

    @Test
    fun `watchdog does not fire for a dictation that ended in time`() = runTest {
        val handoff = handoff(watchdogMs = 60_000)
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        dictation.done()
        runCurrent()
        advanceTimeBy(120_000)
        runCurrent()
        assertEquals(0, dictation.expires)
        assertEquals(1, meeting.handoffResumes)
    }

    @Test
    fun `an expiry that throws still waits for the dictation mic, then releases the meeting`() = runTest {
        val handoff = handoff(watchdogMs = 1_000)
        val dictation = FakeDictation(onExpire = { error("boom") })
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()

        advanceTimeBy(1_001)
        runCurrent()
        assertEquals(1, dictation.expires)
        assertTrue(logs.any { it == "dictation expiry threw: boom" })
        // An ordinary failure is swallowed and the watcher carries on to the mic wait.
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(1, handoff.activeCount)

        dictation.releaseMic()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(0, handoff.activeCount)
    }

    @Test
    fun `an expiry that throws CancellationException is rethrown, not swallowed`() = runTest {
        val handoff = handoff(watchdogMs = 1_000)
        val dictation = FakeDictation(onExpire = { throw CancellationException("torn down") })
        startDictation(handoff, dictation)
        dictation.listening()
        dictation.openMic()

        advanceTimeBy(1_001)
        runCurrent()
        assertEquals(1, dictation.expires)
        // Not logged as an ordinary failure…
        assertFalse(logs.any { "expiry threw" in it })
        // …but propagated: it cancels the watcher, skipping the mic wait, and
        // the watcher's completion handler still ends the generation.
        assertEquals(0, handoff.activeCount)
        assertFalse(handoff.holdsMeeting)
        assertEquals(MeetingState.Recording, meeting.state.value)
    }

    @Test
    fun `the watcher's scope being cancelled still releases the meeting`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val handoff = handoff(scope = scope)
        val dictation = FakeDictation()
        startDictation(handoff, dictation)
        assertEquals(MeetingState.Paused, meeting.state.value)

        scope.cancel()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(0, handoff.activeCount)
        assertFalse(handoff.holdsMeeting)
    }

    @Test
    fun `scope cancelled before the watcher ever ran - generation and pause are cleaned up`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val handoff = handoff(scope = scope)
        val dictation = FakeDictation()
        dictation.connecting()
        handoff.begin(dictation)
        // No runCurrent(): the watcher and the meeting's end-watcher were
        // launched but never dispatched.
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertTrue(handoff.holdsMeeting)
        assertEquals(1, handoff.activeCount)

        scope.cancel()
        runCurrent()

        assertEquals(0, handoff.activeCount)
        assertFalse(handoff.holdsMeeting)
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(1, meeting.handoffResumes)
    }

    @Test
    fun `scope already cancelled before begin - nothing is paused and nothing leaks`() = runTest {
        val scope = CoroutineScope(Job() + StandardTestDispatcher(testScheduler))
        scope.cancel()
        val handoff = handoff(scope = scope)
        val dictation = FakeDictation()
        dictation.connecting()

        val generation = handoff.begin(dictation)
        runCurrent()

        assertEquals(MeetingDictationHandoff.NO_GENERATION, generation)
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertTrue(meeting.events.isEmpty())
        assertEquals(0, handoff.activeCount)
        assertFalse(handoff.holdsMeeting)

        // And the dictation is not given the mic over a recording meeting.
        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        assertFalse(micFree.getCompleted())
    }

    @Test
    fun `a meeting microphone that never lets go refuses the dictation`() = runTest {
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        val micFree = micFreeAsync(handoff, generation)
        advanceTimeBy(MIC_TIMEOUT_MS - 1)
        runCurrent()
        assertFalse(micFree.isCompleted)

        advanceTimeBy(2)
        runCurrent()
        assertFalse("mic ownership is never granted on timeout", micFree.getCompleted())
        assertTrue(logs.any { "meeting microphone not released" in it })

        // The dictation then fails, and the meeting gets its pause undone.
        dictation.failed(DictationFailure.MIC_UNAVAILABLE)
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
    }

    // ── a meeting still connecting ───────────────────────────────────────────

    @Test
    fun `a meeting that starts recording during the wait is paused before the mic`() = runTest {
        current = newMeeting(MeetingState.Connecting)
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        assertFalse(handoff.holdsMeeting)

        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        meeting.startRecording()
        runCurrent()
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertFalse(micFree.isCompleted)
        meeting.micReleased.value = true
        runCurrent()
        assertTrue(micFree.getCompleted())

        dictation.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
    }

    @Test
    fun `a meeting that started recording between begin and awaitMicFree is paused and its mic awaited`() = runTest {
        current = newMeeting(MeetingState.Connecting)
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        assertFalse(handoff.holdsMeeting)
        assertTrue(meeting.events.isEmpty())

        // Connecting → Recording before the capture reaches the microphone.
        meeting.startRecording()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)

        val micFree = micFreeAsync(handoff, generation)
        runCurrent()
        // Paused by awaitMicFree itself, and not yet answered: the meeting's
        // reader still holds its record.
        assertEquals(MeetingState.Paused, meeting.state.value)
        assertEquals(listOf(HANDOFF_PAUSE), meeting.events)
        assertTrue(handoff.holdsMeeting)
        assertFalse(micFree.isCompleted)

        meeting.micReleased.value = true
        runCurrent()
        assertTrue(micFree.getCompleted())

        dictation.done()
        runCurrent()
        assertEquals(MeetingState.Recording, meeting.state.value)
        assertEquals(1, meeting.handoffResumes)
    }

    @Test
    fun `a meeting stuck connecting is not waited on for long and refuses the mic`() = runTest {
        current = newMeeting(MeetingState.Connecting)
        val handoff = handoff()
        val dictation = FakeDictation()
        val generation = startDictation(handoff, dictation)
        val micFree = micFreeAsync(handoff, generation)
        advanceTimeBy(CONNECTING_MS - 1)
        runCurrent()
        assertFalse(micFree.isCompleted)

        advanceTimeBy(2)
        runCurrent()
        // A connecting meeting is about to open its record: not free.
        assertFalse(micFree.getCompleted())
        assertTrue(meeting.events.isEmpty())
    }

    private companion object {
        const val WATCHDOG_MS = 720_000L
        const val MIC_TIMEOUT_MS = 2_000L
        const val CONNECTING_MS = 3_000L
        const val DICTATIONS = 64
        const val WORKERS = 8

        // Entries in FakeMeeting.events.
        const val HANDOFF_PAUSE = "handoff-pause"
        const val HANDOFF_RESUME = "handoff-resume"
        const val USER_PAUSE = "user-pause"
        const val USER_RESUME = "user-resume"
    }
}
