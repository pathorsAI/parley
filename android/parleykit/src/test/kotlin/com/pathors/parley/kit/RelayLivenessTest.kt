package com.pathors.parley.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The liveness numbers, and the one piece of arithmetic between them and
 * OkHttp's single `pingInterval` knob.
 */
class RelayLivenessTest {

    @Test
    fun standardMatchesTheIosParameters() {
        val liveness = RelayLiveness.STANDARD
        assertEquals(5_000L, liveness.pingIntervalMs)
        assertEquals(15_000L, liveness.deadlineMs)
    }

    @Test
    fun pingsAreOnAtAllWhichIsTheWholePoint() {
        // Zero is what the client used to pass, and it is what let a half-open
        // socket stay "connected" until the process died.
        assertTrue(RelayLiveness.STANDARD.okHttpPingIntervalMs > 0)
    }

    @Test
    fun aPongIsAllowedTheWholeDeadline() {
        // OkHttp's interval is also its pong timeout. Handing it the 5 s
        // cadence cut any session whose pong was more than 5 s late — which is
        // every leg still draining the audio held during a reconnect (#838).
        val liveness = RelayLiveness.STANDARD
        assertEquals(liveness.deadlineMs, liveness.okHttpPingIntervalMs)
    }

    @Test
    fun theCadenceDoesNotShortenThePongTimeout() {
        val brisk = RelayLiveness(pingIntervalMs = 1_000, deadlineMs = 15_000)
        assertEquals(15_000L, brisk.okHttpPingIntervalMs)
    }

    @Test
    fun aDeadPeerIsNoticedWithinTwoDeadlines() {
        // One interval until the next ping, one more for its pong to be missed.
        val liveness = RelayLiveness.STANDARD
        assertEquals(liveness.deadlineMs * 2, liveness.worstCaseDetectionMs)
    }

    @Test
    fun theIntervalIsNeverZero() {
        // Zero turns OkHttp's pings off altogether.
        val absurd = RelayLiveness(pingIntervalMs = 1, deadlineMs = 1)
        assertTrue(absurd.okHttpPingIntervalMs > 0)
    }

    @Test(expected = IllegalArgumentException::class)
    fun aDeadlineShorterThanTheCadenceIsRejected() {
        RelayLiveness(pingIntervalMs = 10_000, deadlineMs = 5_000)
    }

    @Test(expected = IllegalArgumentException::class)
    fun aZeroCadenceIsRejected() {
        RelayLiveness(pingIntervalMs = 0, deadlineMs = 5_000)
    }
}
