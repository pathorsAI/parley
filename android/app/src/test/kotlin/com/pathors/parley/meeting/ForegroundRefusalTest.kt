package com.pathors.parley.meeting

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * A refused `startForeground` saves a recording under way and simply stops
 * otherwise — never a crash, never a recording left capturing silence.
 */
class ForegroundRefusalTest {

    @Test
    fun `a recording under way is saved`() {
        for (state in listOf(MeetingState.Connecting, MeetingState.Recording, MeetingState.Paused)) {
            assertEquals(state.toString(), ForegroundRefusal.Plan.SAVE_INTERRUPTED, ForegroundRefusal.plan(state))
        }
    }

    @Test
    fun `nothing recording just stops`() {
        assertEquals(ForegroundRefusal.Plan.STOP, ForegroundRefusal.plan(null))
        assertEquals(ForegroundRefusal.Plan.STOP, ForegroundRefusal.plan(MeetingState.Idle))
        assertEquals(ForegroundRefusal.Plan.STOP, ForegroundRefusal.plan(MeetingState.Finishing))
        assertEquals(
            ForegroundRefusal.Plan.STOP,
            ForegroundRefusal.plan(MeetingState.Failed(MeetingFailure.MIC_UNAVAILABLE)),
        )
    }
}
