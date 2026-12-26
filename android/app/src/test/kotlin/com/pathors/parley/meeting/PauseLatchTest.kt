package com.pathors.parley.meeting

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class PauseLatchTest {

    private val state = MutableStateFlow<MeetingState>(MeetingState.Recording)
    private val latch = PauseLatch(state)

    // ── single-threaded rules ────────────────────────────────────────────────

    @Test
    fun `every applied toggle bumps the epoch`() {
        assertEquals(1L, latch.toggle(PauseToggle.PAUSE))
        assertEquals(MeetingState.Paused, state.value)
        assertEquals(2L, latch.toggle(PauseToggle.RESUME))
        assertEquals(MeetingState.Recording, state.value)
        assertEquals(2L, latch.currentEpoch)
    }

    @Test
    fun `a toggle that does not apply leaves the epoch alone`() {
        assertNull(latch.toggle(PauseToggle.RESUME))
        assertEquals(0L, latch.currentEpoch)
        assertEquals(MeetingState.Recording, state.value)
    }

    @Test
    fun `pausing while connecting returns null and runs nothing`() {
        state.value = MeetingState.Connecting
        var applied = false
        assertNull(latch.toggle(PauseToggle.PAUSE) { applied = true })
        assertFalse(applied)
        assertEquals(MeetingState.Connecting, state.value)
        assertEquals(0L, latch.currentEpoch)
    }

    @Test
    fun `pausing once connected applies`() {
        state.value = MeetingState.Connecting
        assertNull(latch.toggle(PauseToggle.PAUSE))
        state.value = MeetingState.Recording
        assertEquals(1L, latch.toggle(PauseToggle.PAUSE))
        assertEquals(MeetingState.Paused, state.value)
    }

    @Test
    fun `a conditional resume applies only in the pause it names`() {
        val mine = latch.toggle(PauseToggle.PAUSE)!!
        assertEquals(mine + 1, latch.toggle(PauseToggle.RESUME, expectedEpoch = mine))
        assertEquals(MeetingState.Recording, state.value)
    }

    @Test
    fun `a resume-then-pause in between defeats the conditional resume`() {
        val mine = latch.toggle(PauseToggle.PAUSE)!!
        latch.toggle(PauseToggle.RESUME)
        latch.toggle(PauseToggle.PAUSE)
        // Paused again, exactly as before — but it is the user's pause now.
        assertEquals(MeetingState.Paused, state.value)
        var applied = false
        assertNull(latch.toggle(PauseToggle.RESUME, expectedEpoch = mine) { applied = true })
        assertFalse(applied)
        assertEquals(MeetingState.Paused, state.value)
    }

    @Test
    fun `nothing resumes once the meeting is winding down`() {
        val mine = latch.toggle(PauseToggle.PAUSE)!!
        state.value = MeetingState.Finishing
        assertNull(latch.toggle(PauseToggle.RESUME, expectedEpoch = mine))
        assertNull(latch.toggle(PauseToggle.RESUME))
        assertEquals(MeetingState.Finishing, state.value)
        assertEquals(mine, latch.currentEpoch)
    }

    @Test
    fun `onApplied sees the new state and the new epoch`() {
        var seen: Pair<MeetingState, Long>? = null
        val epoch = latch.toggle(PauseToggle.PAUSE) { seen = state.value to it }
        assertEquals(MeetingState.Paused to epoch, seen)
    }

    @Test
    fun `ifCurrent runs only while the epoch is unchanged`() {
        val mine = latch.toggle(PauseToggle.PAUSE)!!
        assertEquals("ran", latch.ifCurrent(mine) { "ran" })
        latch.toggle(PauseToggle.RESUME)
        assertNull(latch.ifCurrent(mine) { "ran" })
    }

    // ── onApplied is atomic with the toggle ──────────────────────────────────

    @Test(timeout = 10_000)
    fun `onApplied runs atomically with the toggle`() {
        val failures = Failures()
        val insidePause = CountDownLatch(1)
        val releasePause = CountDownLatch(1)
        val pauseDone = AtomicBoolean(false)
        val pauser = failures.thread(PAUSER) {
            latch.toggle(PauseToggle.PAUSE) {
                insidePause.countDown()
                check(releasePause.await(5, TimeUnit.SECONDS)) { PAUSE_NEVER_RELEASED }
                pauseDone.set(true)
            }
        }
        pauser.start()
        assertTrue(insidePause.await(5, TimeUnit.SECONDS))

        // The state already says Paused — the compare-and-set happens before
        // onApplied — but the pause's side effects are still running.
        assertEquals(MeetingState.Paused, state.value)

        val resumeSawPauseDone = AtomicReference<Boolean>()
        val resumer = failures.thread("resumer") {
            latch.toggle(PauseToggle.RESUME) { resumeSawPauseDone.set(pauseDone.get()) }
        }
        resumer.start()

        // Deterministic: the resumer is parked on the latch's monitor, not
        // merely slow. It cannot get past the lock while onApplied runs.
        awaitBlocked(resumer)
        assertNull("resume must not run its side effects yet", resumeSawPauseDone.get())
        assertEquals(MeetingState.Paused, state.value)

        releasePause.countDown()
        pauser.join(5_000)
        resumer.join(5_000)
        failures.rethrow()
        assertFalse(pauser.isAlive)
        assertFalse(resumer.isAlive)

        assertEquals(true, resumeSawPauseDone.get())
        assertEquals(MeetingState.Recording, state.value)
        assertEquals(2L, latch.currentEpoch)
    }

    @Test(timeout = 10_000)
    fun `readers of the epoch wait for onApplied too`() {
        val failures = Failures()
        val insidePause = CountDownLatch(1)
        val releasePause = CountDownLatch(1)
        val pauser = failures.thread(PAUSER) {
            latch.toggle(PauseToggle.PAUSE) {
                insidePause.countDown()
                check(releasePause.await(5, TimeUnit.SECONDS)) { PAUSE_NEVER_RELEASED }
            }
        }
        pauser.start()
        assertTrue(insidePause.await(5, TimeUnit.SECONDS))

        val seen = AtomicReference<Long>()
        val reader = failures.thread("reader") { seen.set(latch.currentEpoch) }
        reader.start()
        awaitBlocked(reader)
        assertNull(seen.get())

        releasePause.countDown()
        pauser.join(5_000)
        reader.join(5_000)
        failures.rethrow()
        assertEquals(1L, seen.get())
    }

    // ── the wind-down's bare compare-and-set ────────────────────────────────

    @Test(timeout = 10_000)
    fun `a wind-down landing while onApplied runs wins without waiting for the lock`() {
        val failures = Failures()
        val insidePause = CountDownLatch(1)
        val releasePause = CountDownLatch(1)
        val pauseResult = AtomicReference<Long?>()
        val pauser = failures.thread(PAUSER) {
            pauseResult.set(
                latch.toggle(PauseToggle.PAUSE) {
                    insidePause.countDown()
                    check(releasePause.await(5, TimeUnit.SECONDS)) { PAUSE_NEVER_RELEASED }
                },
            )
        }
        pauser.start()
        assertTrue(insidePause.await(5, TimeUnit.SECONDS))

        // What MeetingSession.beginFinishing does, on this thread, while the
        // pauser still holds the latch's lock: it must not block on it.
        assertTrue(beginFinishing())
        assertEquals(MeetingState.Finishing, state.value)

        releasePause.countDown()
        pauser.join(5_000)
        failures.rethrow()

        // The pause had applied (Recording → Paused) before the wind-down…
        assertEquals(1L, pauseResult.get())
        // …and the wind-down then took Paused → Finishing. Nothing can resume it.
        assertNull(latch.toggle(PauseToggle.RESUME, expectedEpoch = 1L))
        assertNull(latch.toggle(PauseToggle.RESUME))
        assertEquals(MeetingState.Finishing, state.value)
        assertEquals(1L, latch.currentEpoch)
    }

    @Test
    fun `a wind-down that lands first makes the pause report it did not apply`() {
        assertTrue(beginFinishing())
        var applied = false
        assertNull(latch.toggle(PauseToggle.PAUSE) { applied = true })
        assertFalse(applied)
        assertEquals(MeetingState.Finishing, state.value)
        assertEquals(0L, latch.currentEpoch)
    }

    @Test(timeout = 30_000)
    fun `a wind-down compare-and-set racing a pause leaves exactly one outcome`() {
        repeat(500) { round ->
            state.value = MeetingState.Recording
            val epochBefore = latch.currentEpoch
            val failures = Failures()
            val start = CountDownLatch(1)
            val paused = AtomicReference<Long?>()
            val finished = AtomicBoolean(false)
            val pauser = failures.thread("pauser-$round") {
                check(start.await(5, TimeUnit.SECONDS))
                paused.set(latch.toggle(PauseToggle.PAUSE))
            }
            val finisher = failures.thread("finisher-$round") {
                check(start.await(5, TimeUnit.SECONDS))
                finished.set(beginFinishing())
            }
            pauser.start()
            finisher.start()
            start.countDown()
            pauser.join(5_000)
            finisher.join(5_000)
            failures.rethrow()
            assertFalse("round $round: pauser hung", pauser.isAlive)
            assertFalse("round $round: finisher hung", finisher.isAlive)

            // From Recording or from Paused, the wind-down always lands.
            assertTrue("round $round", finished.get())
            assertEquals(MeetingState.Finishing, state.value)
            // A pause that applied can no longer be resumed, and the epoch
            // moved only if the pause applied.
            paused.get()?.let { assertNull(latch.toggle(PauseToggle.RESUME, expectedEpoch = it)) }
            val expectedEpoch = if (paused.get() != null) epochBefore + 1 else epochBefore
            assertEquals("round $round", expectedEpoch, latch.currentEpoch)
        }
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    /** What `MeetingSession.beginFinishing` does: a bare compare-and-set, outside the latch. */
    private fun beginFinishing(): Boolean {
        while (true) {
            val current = state.value
            if (!current.isInProgress) return false
            if (state.compareAndSet(current, MeetingState.Finishing)) return true
        }
    }

    /** Wait until [thread] is parked on a monitor — proof it is behind the latch's lock. */
    private fun awaitBlocked(thread: Thread) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (thread.state != Thread.State.BLOCKED) {
            if (!thread.isAlive) fail("${thread.name} finished instead of blocking on the latch")
            if (System.nanoTime() > deadline) fail("${thread.name} never blocked; state ${thread.state}")
            Thread.sleep(1)
        }
    }

    /** Collects failures from worker threads so the test thread can rethrow them. */
    private class Failures {
        private val first = AtomicReference<Throwable?>()

        fun thread(name: String, body: () -> Unit): Thread = Thread({
            try {
                body()
            } catch (t: Throwable) {
                first.compareAndSet(null, t)
            }
        }, name)

        fun rethrow() {
            first.get()?.let { throw AssertionError("worker thread failed", it) }
        }
    }

    private companion object {
        const val PAUSER = "pauser"
        const val PAUSE_NEVER_RELEASED = "pause never released"
    }
}
