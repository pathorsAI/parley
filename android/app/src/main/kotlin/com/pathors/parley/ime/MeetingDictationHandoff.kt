package com.pathors.parley.ime

import com.pathors.parley.meeting.MeetingState
import com.pathors.parley.meeting.MicReopenGate
import com.pathors.parley.meeting.PausableMeeting
import com.pathors.parley.meeting.isInProgress
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * A dictation, as [MeetingDictationHandoff] sees it. [DictationSession] is the
 * implementation; tests supply a fake.
 */
interface MicBorrower {
    /** The dictation's life; terminal ends the borrow. */
    val state: StateFlow<DictationState>

    /**
     * True while the dictation holds no `AudioRecord` — before it opened one,
     * and again once the one it opened has been *released*, not merely asked
     * to stop. The meeting is given its microphone back only after this.
     */
    val micFree: StateFlow<Boolean>

    /** The watchdog gave up on the dictation: end it now and let go of everything. */
    fun expire()

    /**
     * The user resumed the meeting while this dictation still captures: stop
     * capturing (keeping the words already heard), so the two microphones do
     * not collide. Only called while [state] is Connecting or Listening.
     */
    fun yieldMic()
}

/**
 * Lends a live meeting's microphone to the voice keyboard, and gives it back.
 *
 * The keyboard and the meeting both run in the app's process, and both open an
 * `AudioRecord`. Two records at once is not something Android arbitrates
 * politely: depending on the device one of them is fed silence, or the second
 * open fails, and the meeting either records a gap of zeroes or goes into mic
 * recovery for the length of the dictation. So a dictation started while a
 * meeting is recording **pauses the meeting first** — the same pause the user's
 * button does: the file and the relay both skip it, the timer freezes, the
 * notification says paused — and resumes it once the dictation is completely
 * over.
 *
 * ## The rules
 *
 * - **Pause before the microphone.** [begin] pauses a recording meeting before
 *   the dictation's capture is launched, and [awaitMicFree] — called right
 *   before the dictation opens its `AudioRecord` — reconciles again (a meeting
 *   that was connecting, or started since, is paused now) and waits for the
 *   meeting's reader thread to have actually *released* its record. It says
 *   no when that does not happen in time; the dictation then fails instead of
 *   opening a second record on top of the meeting's.
 * - **Resume after the transcript and after the microphone.** The meeting
 *   stays paused through the dictation's Finishing phase (the relay's tail and
 *   the polish pass) and resumes only when the dictation's state is terminal —
 *   Done, Failed or Cancelled — or it asked to end ([requestEnd]), *and* its
 *   own record is released ([MicBorrower.micFree]).
 * - **Only resume our own pause.** A meeting the user had already paused is
 *   not ours, and stays paused. A meeting the user resumed, stopped or
 *   discarded mid-dictation is not ours any more either: the resume is
 *   conditional on the [com.pathors.parley.meeting.PauseLatch] epoch being the
 *   one our pause produced, so any toggle by the user in between — even a
 *   resume-then-pause that leaves the state looking identical — wins.
 * - **The user's resume wins outright.** [onMeetingResumedByUser] drops our
 *   pause, and stops any dictation that is still capturing — one already
 *   transcribing has let go of the microphone and is left to finish. When it
 *   stopped one, it hands the meeting a gate to wait on before reopening its
 *   record, so the meeting's mic never opens over a dictation's that is still
 *   being released.
 * - **Generations.** Every dictation gets its own generation. The pause is
 *   shared by every generation still running and resumed only when the last of
 *   them ends, so an earlier dictation's late cleanup can never resume a
 *   meeting a newer dictation is still recording over. [end] is idempotent per
 *   generation. A dictation also waits for every *other* running dictation's
 *   record before opening its own, and [awaitMicFree] hands out a single
 *   reservation — held until [releaseMicReservation] or [end] — so two
 *   dictations can never both be told yes before either opened its record.
 *   That is what makes replacing one session with another safe.
 * - **Nothing stays paused forever.** Every generation has a watchdog: if the
 *   dictation has not reached a terminal state within [watchdogMs] (the
 *   dictation cap plus generous room for the drain and the polish), the
 *   dictation is told to expire and the generation is ended regardless. The
 *   watcher runs on [scope] — the application scope — and ends the generation
 *   from its completion handler, so even the scope being cancelled before the
 *   watcher first ran lets go.
 *
 * ## Locking
 *
 * Two monitors. [lock] guards this object's fields and is **never held while
 * calling into a meeting**. [meetingOps] serializes this object's own calls
 * into the meeting — pausing, resuming — so a pause and a resume decided on
 * two threads are applied in the order they were decided. It is always taken
 * before [lock], never inside it. The user's resume reaches
 * [onMeetingResumedByUser] under the meeting's own latch and takes only
 * [lock], so no cycle exists.
 *
 * Holds no `Context`; the meeting is looked up through [meeting] each time and
 * held only while a pause of ours stands — dropped as soon as that meeting
 * winds down or is replaced — so nothing here outlives either service.
 */
class MeetingDictationHandoff(
    /** The meeting in progress, if any — `MeetingService.activeSession`. */
    private val meeting: () -> PausableMeeting?,
    /** Where the per-dictation watchers run. Must outlive the keyboard. */
    private val scope: CoroutineScope,
    private val watchdogMs: Long = DEFAULT_WATCHDOG_MS,
    private val micReleaseTimeoutMs: Long = MIC_RELEASE_TIMEOUT_MS,
    private val connectingWaitMs: Long = CONNECTING_WAIT_MS,
    private val log: (String) -> Unit = {},
) {

    /** The pause we made: which meeting, the epoch that names it, and who watches it end. */
    private class Held(val meeting: PausableMeeting, val epoch: Long) {
        var endWatcher: Job? = null
    }

    /** One running dictation. Mutable fields under [lock]. */
    private class Generation(val borrower: MicBorrower) {
        val endRequested = MutableStateFlow(false)
        var watcher: Job? = null

        /** The user resumed the meeting during this dictation: never pause it again for us. */
        var yielded = false
    }

    private val lock = Any()
    private val meetingOps = Any()
    private var lastGeneration = NO_GENERATION

    /** Running generations, in start order. */
    private val active = LinkedHashMap<Long, Generation>()

    private var held: Held? = null

    /**
     * The generation [awaitMicFree] last said yes to, until it gives the
     * microphone back ([releaseMicReservation], or [end]); [NO_GENERATION]
     * when nobody holds it. Written only under [lock]; a flow so a waiting
     * [reserveMic] can suspend on it.
     */
    private val micOwner = MutableStateFlow(NO_GENERATION)

    /** True while a pause made on a dictation's behalf is outstanding. */
    val holdsMeeting: Boolean get() = synchronized(lock) { held != null }

    /** How many dictations are running as far as the handoff knows. */
    val activeCount: Int get() = synchronized(lock) { active.size }

    /**
     * A dictation is starting. Pauses the meeting when one is recording, and
     * watches [dictation] until it is terminal (or [requestEnd]) and its
     * microphone is released — then, when it was the last dictation running,
     * resumes the meeting if the pause is still ours.
     *
     * @return the generation, for [awaitMicFree], [requestEnd] and [end]; or
     *   [NO_GENERATION] when [scope] is already over (the process is going
     *   away), in which case nothing is paused.
     */
    fun begin(dictation: MicBorrower): Long {
        if (!scope.isActive) return NO_GENERATION
        val entry = Generation(dictation)
        val generation = register(entry)
        reconcile(generation)
        val watcher = scope.launch { watch(generation, entry) }
        // Runs however the watcher ends — finished, cancelled, or cancelled
        // with its scope before it was ever dispatched — and end() is
        // idempotent, so the generation can never leak.
        watcher.invokeOnCompletion { endFromCompletion(generation) }
        synchronized(lock) { entry.watcher = watcher }
        return generation
    }

    /**
     * Suspend until the meeting's `AudioRecord` is released, so the dictation
     * can open its own.
     *
     * Reconciles with whatever meeting is current *now*: one still connecting
     * is waited out (bounded by [connectingWaitMs]); one recording — because it
     * finished connecting, or started since [begin] — is paused here; one
     * paused or winding down is waited on until its reader has let go (bounded
     * by [micReleaseTimeoutMs]). Then every other running dictation's record
     * is waited on the same way, and finally the microphone reservation is
     * taken for [generation] — after whichever dictation holds it gives it
     * back — so no other dictation is told yes until [releaseMicReservation].
     *
     * @return true only when the microphone is confirmed free and reserved;
     *   false when a wait ran out with something still holding it, or the
     *   user took the meeting back. The dictation must not open its record on
     *   false.
     */
    suspend fun awaitMicFree(generation: Long): Boolean {
        if (!isGenerationActive(generation)) return meetingMicFree(meeting())
        awaitConnectingMeeting()
        val live = reconcile(generation)
        return meetingMicFree(live) && otherDictationsReleased(generation) && reserveMic(generation)
    }

    /**
     * The dictation that [awaitMicFree] said yes to is done with the
     * microphone — its record is released, or it never opened one. Lets the
     * next dictation's [awaitMicFree] through. Idempotent, and a no-op for a
     * generation that does not hold the reservation; [end] releases it too.
     */
    fun releaseMicReservation(generation: Long) {
        synchronized(lock) { if (micOwner.value == generation) micOwner.value = NO_GENERATION }
    }

    /**
     * The dictation is going away without a terminal state (disposed). Its
     * watcher wakes, waits for its microphone to be released, and only then
     * ends the generation — so the meeting never resumes on top of a record
     * the dictation's reader thread still holds.
     */
    fun requestEnd(generation: Long) {
        synchronized(lock) { active[generation] }?.endRequested?.value = true
    }

    /**
     * The generation is over, now. Idempotent: only the first call for a
     * generation counts. Prefer [requestEnd] from a dictation that may still
     * hold its microphone.
     */
    fun end(generation: Long) {
        val entry = synchronized(meetingOps) {
            val (entry, pause) = synchronized(lock) { retire(generation) }
            pause?.let(::resumeIfOurs)
            entry
        }
        // The watcher's own completion lands here too; cancelling a finished
        // job is a no-op.
        entry?.watcher?.cancel()
    }

    /**
     * The user resumed [resumed] with its own button. Their intent wins: a
     * pause of ours on it is dropped (so it is never resumed twice), no running
     * dictation pauses it again, and any dictation still capturing is told to
     * stop so the two microphones do not collide. One already transcribing has
     * released its record and keeps its transcription.
     *
     * Called under the meeting's pause latch — atomically with the resume —
     * so it must not call into the meeting, and must not block. It takes only
     * [lock].
     *
     * @return null when no dictation was told to stop — the meeting reopens
     *   its microphone at once; otherwise a gate the meeting suspends on,
     *   outside every lock, before reopening it: it returns once every stopped
     *   dictation has released its record (bounded by [micReleaseTimeoutMs]).
     */
    fun onMeetingResumedByUser(resumed: PausableMeeting): MicReopenGate? {
        val capturing = synchronized(lock) {
            if (held?.meeting === resumed) clearHeld()
            for (entry in active.values) entry.yielded = true
            active.values.map { it.borrower }.filter { it.state.value.isCapturing() }
        }
        if (capturing.isEmpty()) return null
        log("meeting resumed by the user; stopping ${capturing.size} dictation(s)")
        capturing.forEach { it.yieldMic() }
        return { awaitBorrowersReleased(capturing) }
    }

    /** Every one of [borrowers]' records, released — bounded; logged, not failed, on timeout. */
    private suspend fun awaitBorrowersReleased(borrowers: List<MicBorrower>) {
        val released = withTimeoutOrNull(micReleaseTimeoutMs) {
            borrowers.forEach { borrower -> borrower.micFree.first { it } }
        } != null
        if (!released) log("a stopped dictation's microphone was not released within ${micReleaseTimeoutMs}ms")
    }

    // ── generations ──────────────────────────────────────────────────────────

    private fun register(entry: Generation): Long = synchronized(lock) {
        lastGeneration += 1
        active[lastGeneration] = entry
        lastGeneration
    }

    private fun isGenerationActive(generation: Long): Boolean =
        synchronized(lock) { active.containsKey(generation) }

    /**
     * [end] from a job's completion handler, which must not throw: a failure
     * here is logged, not delivered to whichever thread cancelled the job.
     */
    private fun endFromCompletion(generation: Long) {
        try {
            end(generation)
        } catch (e: Exception) {
            log("ending dictation $generation threw: ${e.message}")
        }
    }

    /**
     * Under [lock]. Removes [generation]; when it was the last one, hands back
     * the pause to resume.
     */
    private fun retire(generation: Long): Pair<Generation?, Held?> {
        val entry = active.remove(generation) ?: return null to null
        if (micOwner.value == generation) micOwner.value = NO_GENERATION
        if (active.isNotEmpty()) return entry to null
        val pause = held
        held = null
        pause?.endWatcher?.cancel()
        return entry to pause
    }

    /**
     * The watcher: wait for the dictation to end (or expire it), then for its
     * record to be released. [end] follows from the job's completion.
     */
    private suspend fun watch(generation: Long, entry: Generation) {
        val settled = withTimeoutOrNull(watchdogMs) {
            combine(entry.borrower.state, entry.endRequested) { state, ending -> ending || state.isTerminal() }
                .first { it }
        }
        if (settled == null && isGenerationActive(generation)) expire(generation, entry.borrower)
        val released = withTimeoutOrNull(micReleaseTimeoutMs) { entry.borrower.micFree.first { it } }
        if (released == null) log("dictation $generation microphone not released within ${micReleaseTimeoutMs}ms")
    }

    private fun expire(generation: Long, dictation: MicBorrower) {
        log("dictation $generation never ended; releasing the meeting")
        try {
            dictation.expire()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            log("dictation expiry threw: ${e.message}")
        }
    }

    // ── the meeting ──────────────────────────────────────────────────────────

    /**
     * Bring the current meeting in line with [generation]: drop a pause that
     * is no longer ours, and pause the meeting if it is recording.
     *
     * @return the meeting looked at, or null when there is none.
     */
    private fun reconcile(generation: Long): PausableMeeting? =
        synchronized(meetingOps) { reconcileSerialized(generation) }

    /** Under [meetingOps], outside [lock]. See [reconcile]. */
    private fun reconcileSerialized(generation: Long): PausableMeeting? {
        val live = meeting()
        synchronized(lock) { dropStaleHold(live) }
        if (live == null || live.state.value != MeetingState.Recording) return live
        if (!mayPauseFor(generation)) return live
        val epoch = live.pauseForHandoff() ?: return live
        recordPause(generation, live, epoch)
        return live
    }

    private fun mayPauseFor(generation: Long): Boolean =
        synchronized(lock) { active[generation]?.yielded == false }

    /**
     * Under [meetingOps]. Keep the pause we just made — unless the generation
     * ended or the user took the meeting back while we were pausing, in which
     * case it is undone at once.
     */
    private fun recordPause(generation: Long, live: PausableMeeting, epoch: Long) {
        val pause = Held(live, epoch)
        val kept = synchronized(lock) {
            val keep = active[generation]?.yielded == false
            if (keep) {
                clearHeld()
                held = pause
            }
            keep
        }
        if (!kept) {
            live.resumeIfStill(epoch)
            return
        }
        log("meeting paused for dictation")
        watchForEnd(pause)
    }

    /**
     * Drop [pause] the moment its meeting winds down, so a stopped or
     * discarded meeting is not kept alive by a dictation that outlasts it.
     */
    private fun watchForEnd(pause: Held) {
        val watcher = scope.launch {
            pause.meeting.state.first { !it.isInProgress }
            synchronized(lock) { if (held === pause) held = null }
        }
        synchronized(lock) { if (held === pause) pause.endWatcher = watcher else watcher.cancel() }
    }

    /** Under [lock]. A pause on a meeting that is gone, replaced or winding down is not ours to keep. */
    private fun dropStaleHold(live: PausableMeeting?) {
        val current = held ?: return
        if (current.meeting !== live || !current.meeting.state.value.isInProgress) clearHeld()
    }

    /** Under [lock]. */
    private fun clearHeld() {
        held?.endWatcher?.cancel()
        held = null
    }

    /** Under [meetingOps], outside [lock]. */
    private fun resumeIfOurs(pause: Held) {
        if (pause.meeting !== meeting()) {
            log("meeting was replaced during dictation; not resuming")
            return
        }
        if (pause.meeting.resumeIfStill(pause.epoch)) {
            log("meeting resumed after dictation")
        } else {
            log("meeting changed during dictation (resumed, stopped or discarded); not resuming")
        }
    }

    /** A meeting still connecting when the dictation began is waited out, briefly. */
    private suspend fun awaitConnectingMeeting() {
        val connecting = meeting()?.takeIf { it.state.value == MeetingState.Connecting } ?: return
        withTimeoutOrNull(connectingWaitMs) {
            connecting.state.first { it != MeetingState.Connecting }
        }
    }

    /** Whether [live]'s microphone is free — waiting, bounded, for one that is letting go. */
    private suspend fun meetingMicFree(live: PausableMeeting?): Boolean {
        val state = live?.state?.value ?: return true
        return when {
            state == MeetingState.Connecting || state == MeetingState.Recording -> {
                log("meeting is $state; its microphone is not free")
                false
            }

            state.holdsNoMicrophone() -> true
            // Ours or the user's, a paused or winding-down meeting may still be
            // letting go of its record.
            else -> live.awaitMicReleased(micReleaseTimeoutMs).also { released ->
                if (!released) log("meeting microphone not released within ${micReleaseTimeoutMs}ms")
            }
        }
    }

    /** Every other running dictation's record, released — bounded. */
    private suspend fun otherDictationsReleased(generation: Long): Boolean {
        val others = synchronized(lock) {
            active.filterKeys { it != generation }.values.map { it.borrower.micFree }
        }
        val released = withTimeoutOrNull(micReleaseTimeoutMs) {
            others.forEach { free -> free.first { it } }
        } != null
        if (!released) log("an earlier dictation's microphone was not released within ${micReleaseTimeoutMs}ms")
        return released
    }

    /**
     * Take the microphone reservation for [generation] — waiting, bounded,
     * for whichever dictation holds it to give it back ([releaseMicReservation]
     * or [end]). Without it, two dictations could both pass the checks above
     * before either flipped its [MicBorrower.micFree] to false, and open two
     * records at once. A generation that has ended never takes it.
     */
    private suspend fun reserveMic(generation: Long): Boolean {
        val reserved = withTimeoutOrNull(micReleaseTimeoutMs) {
            var holder = synchronized(lock) { tryReserveLocked(generation) }
            while (holder != generation && holder != NO_GENERATION) {
                val waitingOn = holder
                micOwner.first { it != waitingOn }
                holder = synchronized(lock) { tryReserveLocked(generation) }
            }
            holder == generation
        }
        if (reserved == null) log("an earlier dictation still held the microphone after ${micReleaseTimeoutMs}ms")
        return reserved == true
    }

    /**
     * Under [lock]. One attempt at [reserveMic].
     *
     * @return [generation] once it holds the reservation; [NO_GENERATION] when
     *   it has ended (and so must not take it); otherwise the running
     *   generation that holds it now.
     */
    private fun tryReserveLocked(generation: Long): Long {
        if (!active.containsKey(generation)) return NO_GENERATION
        val owner = micOwner.value
        // An owner that is no longer running cannot give it back: take over.
        if (owner != NO_GENERATION && owner != generation && active.containsKey(owner)) return owner
        micOwner.value = generation
        return generation
    }

    companion object {
        const val NO_GENERATION = 0L

        /**
         * The dictation cap, plus two minutes for the drain (3 s), the polish
         * (6 s) and anything that hangs without a timeout of its own — a token
         * refresh, a `finish()` on a half-dead socket. Generous on purpose: it
         * is a backstop, not a schedule.
         */
        const val DEFAULT_WATCHDOG_MS = DictationSession.MAX_DURATION_MS + 120_000L

        /** How long either side waits for the other's reader to let go. */
        const val MIC_RELEASE_TIMEOUT_MS = 2_000L

        /** How long to wait for a connecting meeting to start recording. */
        const val CONNECTING_WAIT_MS = 3_000L
    }
}

/** Still able to open, or holding, the microphone. */
private fun DictationState.isCapturing(): Boolean =
    this == DictationState.Idle || this == DictationState.Connecting || this == DictationState.Listening

/** States in which a meeting neither holds a record nor is about to open one. */
private fun MeetingState.holdsNoMicrophone(): Boolean =
    this == MeetingState.Idle || this is MeetingState.Finished || this is MeetingState.Failed
