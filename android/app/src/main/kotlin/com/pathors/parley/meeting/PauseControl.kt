package com.pathors.parley.meeting

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

enum class PauseToggle { PAUSE, RESUME }

/**
 * Something a meeting the user just resumed must wait for — outside every
 * lock — before it reopens its microphone: the voice keyboard releasing the
 * record of a dictation the resume stopped. Returns when it is safe to open
 * (or a bounded wait ran out). See `ime/MeetingDictationHandoff.onMeetingResumedByUser`.
 */
typealias MicReopenGate = suspend () -> Unit

/**
 * The state [toggle] moves [this] to, or null when it does not apply (pausing
 * while connecting, resuming a recording, anything after Stop).
 */
fun MeetingState.after(toggle: PauseToggle): MeetingState? = when {
    toggle == PauseToggle.PAUSE && this == MeetingState.Recording -> MeetingState.Paused
    toggle == PauseToggle.RESUME && this == MeetingState.Paused -> MeetingState.Recording
    else -> null
}

/**
 * Pause and resume on a meeting's state, numbered.
 *
 * Every successful toggle bumps an epoch, and the epoch and the state move
 * together under one lock. That is what lets somebody who paused a meeting on
 * the user's behalf — the voice keyboard, see `ime/MeetingDictationHandoff` —
 * resume it *only if nothing has happened since*: if the user resumed it, or
 * resumed and paused it again, the epoch has moved and the conditional resume
 * refuses. Looking at the state alone cannot tell "still my pause" from "the
 * user's pause that happens to look the same".
 *
 * The toggle's side effects — the clock, the microphone, the relay leg — run
 * in [toggle]'s `onApplied`, under the same lock, so a pause on one thread and
 * a resume on another cannot interleave their halves. The work a resume
 * launches (dialling the next leg) re-checks the epoch with [ifCurrent] before
 * it installs anything, so a pause that lands while it is suspended wins.
 *
 * The wind-down (`MeetingSession.beginFinishing`) compare-and-sets the same
 * flow without this lock; it does not need it, because a toggle's own
 * compare-and-set then fails and the toggle reports that it did not apply.
 *
 * `onApplied` and [ifCurrent]'s block run under the lock: they must not block
 * and must not call back into anything that toggles this latch from another
 * thread.
 */
class PauseLatch(private val state: MutableStateFlow<MeetingState>) {

    private val lock = Any()
    private var epoch = 0L

    /** The epoch now: how many toggles have applied. */
    val currentEpoch: Long get() = synchronized(lock) { epoch }

    /**
     * Apply [toggle]. With [expectedEpoch], only when no toggle has applied
     * since that epoch. [onApplied] runs under the lock right after the state
     * and the epoch moved, and receives the new epoch.
     *
     * @return the epoch after the toggle, or null when it did not apply.
     */
    fun toggle(
        toggle: PauseToggle,
        expectedEpoch: Long? = null,
        onApplied: (epoch: Long) -> Unit = {},
    ): Long? = synchronized(lock) {
        val applies = (expectedEpoch == null || expectedEpoch == epoch) && transition(toggle)
        if (applies) {
            epoch += 1
            onApplied(epoch)
            epoch
        } else {
            null
        }
    }

    /**
     * Run [block] under the lock, with the epoch it sees, so nothing toggles
     * while it runs.
     */
    fun <T> atomically(block: (epoch: Long) -> T): T = synchronized(lock) { block(epoch) }

    /** [block] under the lock, but only while the epoch is still [expected]; null otherwise. */
    fun <T : Any> ifCurrent(expected: Long, block: () -> T?): T? =
        synchronized(lock) { if (epoch == expected) block() else null }

    /** Under [lock]. Compare-and-set the state across [toggle]; false when it does not apply. */
    private fun transition(toggle: PauseToggle): Boolean {
        while (true) {
            val current = state.value
            val next = current.after(toggle) ?: return false
            if (state.compareAndSet(current, next)) return true
        }
    }
}

/**
 * What the voice keyboard needs from a live meeting to borrow its microphone.
 * [MeetingSession] is the implementation; tests supply a fake.
 *
 * The handoff calls these while it serializes its own decisions about the
 * meeting, so **implementations must not call back into
 * `ime/MeetingDictationHandoff`** from any of them — not directly, and not by
 * waiting on a thread that does. The one notification a meeting sends the
 * other way (the user resumed it) goes through its own path; see
 * `MeetingSession.onResumedByUser`.
 */
interface PausableMeeting {
    val state: StateFlow<MeetingState>

    /**
     * Pause, as the user's Pause button does. Returns the [PauseLatch] epoch
     * that identifies this pause, or null when it did not apply — the meeting
     * was not recording (already paused by the user, connecting, winding down).
     */
    fun pauseForHandoff(): Long?

    /**
     * Resume, but only if the meeting is still in the pause [epoch] names.
     * False when anything toggled it since, or it is no longer paused at all.
     */
    fun resumeIfStill(epoch: Long): Boolean

    /**
     * Wait — at most [timeoutMs] — until the meeting's `AudioRecord` has
     * actually been released. Pausing only asks the reader thread to let go.
     *
     * @return true once released, false on timeout.
     */
    suspend fun awaitMicReleased(timeoutMs: Long): Boolean
}
