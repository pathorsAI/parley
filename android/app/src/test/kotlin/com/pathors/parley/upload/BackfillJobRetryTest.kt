package com.pathors.parley.upload

import com.pathors.parley.cloud.CloudException
import com.pathors.parley.kit.BatchTranscriptionException
import java.io.IOException
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * When a backfill job asks the system to run it again. It used to never ask,
 * so a run that met a flat network ended and the work waited for the next
 * launch or foreground.
 */
class BackfillJobRetryTest {

    private fun http(status: Int) = CloudException(status, "HTTP $status")

    @Test
    fun `a clean run is not rescheduled`() {
        assertFalse(BackfillJobRetry.wantsReschedule(null, null))
    }

    @Test
    fun `no network or a server error in either drain reschedules`() {
        assertTrue(BackfillJobRetry.wantsReschedule(IOException("no route"), null))
        assertTrue(BackfillJobRetry.wantsReschedule(http(503), null))
        assertTrue(BackfillJobRetry.wantsReschedule(null, http(502)))
        assertTrue(BackfillJobRetry.wantsReschedule(null, http(429)))
        assertTrue(BackfillJobRetry.wantsReschedule(null, BatchTranscriptionException.TimedOut(polls = 90)))
    }

    /** Signed out or out of quota waits for the person, even beside a transient failure. */
    @Test
    fun `401 and 402 never reschedule`() {
        assertFalse(BackfillJobRetry.wantsReschedule(http(401), null))
        assertFalse(BackfillJobRetry.wantsReschedule(null, http(402)))
        assertFalse(BackfillJobRetry.wantsReschedule(http(401), IOException("offline")))
        assertFalse(BackfillJobRetry.wantsReschedule(http(503), http(402)))
    }

    @Test
    fun `refusals and failed jobs do not reschedule`() {
        assertFalse(BackfillJobRetry.wantsReschedule(http(400), null))
        assertFalse(BackfillJobRetry.wantsReschedule(null, http(413)))
        assertFalse(BackfillJobRetry.wantsReschedule(null, BatchTranscriptionException.JobFailed("bad audio")))
        assertFalse(BackfillJobRetry.wantsReschedule(null, BatchTranscriptionException.TooLong(10_000_000L)))
        assertFalse(BackfillJobRetry.wantsReschedule(null, IllegalStateException("bug")))
    }
}
