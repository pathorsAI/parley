package com.pathors.parley.upload

import com.pathors.parley.cloud.CloudException
import com.pathors.parley.kit.BatchTranscriptionException
import java.io.IOException

/**
 * Whether a [BackfillJob] run should ask the system to run it again —
 * `JobService.jobFinished(params, wantsReschedule)`.
 *
 * Only for a failure that waiting alone can clear: no network, a 5xx, a 408 or
 * 429, a batch job still unsettled when its polls ran out. Rescheduling gets
 * the system's backoff for free, where before a run that hit a flat network
 * simply ended and the work waited for the next launch, foreground or network
 * change to schedule it again.
 *
 * Never for a failure a retry cannot fix — a 401 (signed out) or 402 (quota)
 * waits for the person, and a refusal is parked or retired by the drain
 * itself. Rescheduling those would only spend the device's job budget on
 * requests that are refused the same way.
 */
internal object BackfillJobRetry {

    /** [uploadFailure] from the upload drain, [backfillFailure] from the backfill drain (or what it threw). */
    fun wantsReschedule(uploadFailure: Throwable?, backfillFailure: Throwable?): Boolean {
        // A dead session or a spent quota fails everything after it the same
        // way, so it wins over a transient failure in the other half.
        if (waitsForPerson(uploadFailure) || waitsForPerson(backfillFailure)) return false
        return isTransient(uploadFailure) || isTransient(backfillFailure)
    }

    /** A failure the next attempt can succeed past with nothing changed but time. */
    fun isTransient(failure: Throwable?): Boolean = when (failure) {
        null -> false
        is CloudException -> failure.isRetryable
        is BatchTranscriptionException.TimedOut -> true
        is BatchTranscriptionException -> false
        // A socket or DNS failure that never reached the server.
        is IOException -> true
        else -> false
    }

    private fun waitsForPerson(failure: Throwable?): Boolean =
        (failure as? CloudException)?.let { it.isAuthExpired || it.isQuotaExhausted } == true
}
