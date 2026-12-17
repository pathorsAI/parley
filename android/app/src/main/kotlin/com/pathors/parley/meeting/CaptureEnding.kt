package com.pathors.parley.meeting

import com.pathors.parley.upload.DrainResult

/**
 * How a live capture came to an end — and from that, the one decision that
 * cannot be taken back: whether the Ogg file written so far is kept or deleted.
 *
 * The distinction this type exists to force is between *releasing the
 * microphone* and *throwing the recording away*. They arrive together often
 * enough (the capture threw, the service was destroyed, the process is going
 * down) that the code used to treat them as one thing, and every unexpected
 * failure therefore deleted the meeting it had just finished recording. They are
 * not one thing: the microphone can always be taken back, and forty minutes of
 * audio cannot.
 *
 * So the table is deliberately lopsided. Only a person saying "throw this away"
 * deletes anything; everything else keeps the bytes, even when keeping them
 * means saving a file whose container could not be closed cleanly. Mirrors iOS,
 * where `MeetingRecorder.discard()` is the sole `audio.discard()` call site and
 * a lost microphone merely sets a flag and takes the ordinary stop path.
 */
enum class CaptureEnding {
    /** The user asked to stop. Finish the file and upload it. */
    COMPLETED,

    /**
     * Something ended the capture that the user did not ask to end: the
     * microphone was taken, the encoder failed, the host process lost its right
     * to record, an unexpected exception reached the top of the capture loop.
     * Everything recorded up to that point is still worth exactly as much as it
     * was a second earlier, so it is saved and uploaded too — the difference is
     * that the UI is told the meeting was cut short.
     */
    INTERRUPTED,

    /** The user threw the recording away. The only ending that deletes. */
    DISCARDED,

    /**
     * The session is being let go after the UI has acknowledged a terminal
     * state. The audio has already been finished and handed to the upload queue
     * (or already deleted); there is nothing left to decide, so this must not
     * touch the file — a release that deletes is how a saved recording
     * disappears a second after it was saved.
     */
    RELEASED,
}

/** True when this ending must close the container and enqueue the upload. */
val CaptureEnding.savesAudio: Boolean
    get() = this == CaptureEnding.COMPLETED || this == CaptureEnding.INTERRUPTED

/** True when this ending deletes the partial file. Exactly one ending does. */
val CaptureEnding.deletesAudio: Boolean
    get() = this == CaptureEnding.DISCARDED

/**
 * How the microphone held up over a capture — carried into
 * [MeetingState.Finished] so the finished screen can offer to send diagnostics
 * when the recording limped along (`feedback/ProblemSignals`).
 *
 * Grouped rather than passed as two loose arguments because the two travel
 * together and mean one thing to [terminalStateFor]: they are copied onto a
 * saved recording and otherwise ignored. The pure terminal-state decision does
 * not branch on them.
 *
 * @param micRecoveries how many times the microphone had to be recovered.
 * @param audioRoute the input the capture was recording from at the end.
 */
data class CaptureHealth(
    val micRecoveries: Int = 0,
    val audioRoute: String? = null,
) {
    companion object {
        /** Nothing to report: no recoveries, route unknown. */
        val NONE = CaptureHealth()
    }
}

/**
 * The terminal [MeetingState] for a capture that has finished winding down.
 *
 * Pure on purpose: this is the branch that decides whether the user is shown an
 * error screen or a saved recording, and it is worth being able to test without
 * a microphone.
 *
 * @param recordingId the id the upload queue accepted, or null when it refused
 *   the capture as too short to be a meeting.
 * @param pendingUpload true when the recording is on the device but not yet in
 *   the cloud — a normal offline outcome, not a failure.
 * @param interruptedBy why the capture ended early, or null when the user ended
 *   it. A capture that was interrupted *and* had nothing worth saving is the one
 *   case that still reports a failure: there is no recording to point at, so the
 *   reason is all the user can be given.
 * @param waitingForQuota the upload stopped on a 402. Only meaningful while
 *   [pendingUpload]: a recording that reached the cloud is not waiting for
 *   anything.
 * @param sharedToOrgName the organization the recording was copied into, when
 *   it was. Only meaningful once it is in the cloud.
 * @param health how the microphone fared, copied onto a saved recording for the
 *   problem-report prompt. Has no say in which state is returned.
 */
fun terminalStateFor(
    recordingId: String?,
    pendingUpload: Boolean,
    interruptedBy: MeetingFailure?,
    detail: String? = null,
    waitingForQuota: Boolean = false,
    sharedToOrgName: String? = null,
    health: CaptureHealth = CaptureHealth.NONE,
): MeetingState = when {
    recordingId != null -> MeetingState.Finished(
        recordingId = recordingId,
        pendingUpload = pendingUpload,
        dropped = false,
        interruptedBy = interruptedBy,
        waitingForQuota = pendingUpload && waitingForQuota,
        sharedToOrgName = sharedToOrgName.takeIf { !pendingUpload },
        micRecoveries = health.micRecoveries,
        audioRoute = health.audioRoute,
    )

    interruptedBy != null -> MeetingState.Failed(interruptedBy, detail)

    // Under two seconds: a tap of the record button, not a meeting.
    else -> MeetingState.Finished(null, pendingUpload = false, dropped = true)
}

/**
 * [state], marked as refused by the cloud when [refused] — only a recording
 * still waiting on the phone can be (a synced one was not refused). Anything
 * other than [MeetingState.Finished] is returned as is.
 */
fun withUploadRefused(state: MeetingState, refused: Boolean): MeetingState =
    if (state is MeetingState.Finished && state.pendingUpload && refused) {
        state.copy(uploadRefused = true)
    } else {
        state
    }

/**
 * [state], marked as still uploading in the background when [uploading] — the
 * pass after the save did not land in the time the save waits for it. Only a
 * recording still waiting on the phone can be; a refused or quota-blocked one
 * has an outcome already (those come from a pass that finished), and anything
 * other than [MeetingState.Finished] is returned as is.
 */
fun withUploadingInBackground(state: MeetingState, uploading: Boolean): MeetingState =
    if (state is MeetingState.Finished && state.pendingUpload && uploading &&
        !state.uploadRefused && !state.waitingForQuota
    ) {
        state.copy(uploadingInBackground = true)
    } else {
        state
    }

/**
 * What one drain did for one just-queued recording, as the finished screen
 * needs it.
 *
 * Read off [DrainResult.uploadedIds] rather than [DrainResult.remaining]: an
 * empty queue does not mean this recording made it (it used to mean the
 * recording had been *deleted* after a refusal), and a non-empty one does not
 * mean it did not (an older recording may be parked).
 */
data class UploadOutcome(val pending: Boolean, val refused: Boolean) {
    companion object {
        /** [result] null = the drain itself failed; treat as still waiting. */
        fun of(id: String?, result: DrainResult?): UploadOutcome {
            if (id == null) return UploadOutcome(pending = false, refused = false)
            val uploaded = result != null && id in result.uploadedIds
            return UploadOutcome(
                pending = !uploaded,
                refused = !uploaded && result?.refused?.containsKey(id) == true,
            )
        }
    }
}

/**
 * [state], carrying what the user chose on the record screen ([choices]) when
 * it is a saved recording — the filing pass reads them so it does not ask
 * again what was already answered. Anything else is returned as is.
 */
fun withChoices(state: MeetingState, choices: MeetingChoices): MeetingState =
    if (state is MeetingState.Finished && state.recordingId != null) {
        state.copy(namedByUser = choices.named, chosenDestination = choices.folder?.destination)
    } else {
        state
    }
