package com.pathors.parley.meeting

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** When the silence guard's question is in the notification shade, and when it must not be left there. */
class SilenceNoticesTest {

    @Test
    fun theQuestionIsUpOnlyWhileItIsAskedOfARecordingMeeting() {
        assertTrue(showsSilencePrompt(asking = true, state = MeetingState.Recording))
        assertFalse(showsSilencePrompt(asking = false, state = MeetingState.Recording))
    }

    @Test
    fun itComesDownWhenTheMeetingIsPausedEndingOrOver() {
        val notRecording = listOf(
            MeetingState.Idle,
            MeetingState.Connecting,
            MeetingState.Paused,
            MeetingState.Finishing,
            MeetingState.Uploading,
            MeetingState.Finished("id", pendingUpload = false, dropped = false),
            MeetingState.Finished("id", pendingUpload = false, dropped = false, interruptedBy = MeetingFailure.SILENCE),
            MeetingState.Failed(MeetingFailure.UNKNOWN),
        )
        // Even if the flag has not caught up yet: the two flows report separately.
        notRecording.forEach { assertFalse("$it", showsSilencePrompt(asking = true, state = it)) }
    }
}
