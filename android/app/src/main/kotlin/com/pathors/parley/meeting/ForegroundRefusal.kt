package com.pathors.parley.meeting

/**
 * What [MeetingService] does when the platform refuses to let it run in the
 * foreground — `ForegroundServiceStartNotAllowedException` (Android 12+, the
 * service was started from the background) or a `SecurityException` (Android
 * 14+, a `microphone`-typed service without RECORD_AUDIO, or with the app not
 * eligible to use the microphone right now).
 *
 * Either way the microphone is gone: a capture without its foreground service
 * hears silence. What matters is whether anything was already captured. A
 * recording in progress is wound down through the interrupted path, which
 * saves the audio it has, exactly as when the service is destroyed under it;
 * anything else has nothing to lose and simply stops.
 *
 * Pure so the decision is testable off-device; the service does the acting.
 */
internal object ForegroundRefusal {

    enum class Plan {
        /** A recording is under way: save what it has, then stop the service. */
        SAVE_INTERRUPTED,

        /** Nothing is recording: stop the service, there is nothing to keep. */
        STOP,
    }

    /** [state] is the active session's state, or null when there is no session. */
    fun plan(state: MeetingState?): Plan =
        if (state?.isInProgress == true) Plan.SAVE_INTERRUPTED else Plan.STOP
}
