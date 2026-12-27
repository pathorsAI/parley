package com.pathors.parley.meeting

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import androidx.core.app.NotificationCompat
import com.pathors.parley.R

/**
 * Whether the silence guard's question belongs in the notification shade:
 * only while it is being asked of a meeting that is still recording. Answered,
 * withdrawn by someone speaking, paused, or the meeting over — it comes down.
 * Pure, so the rule is a unit test.
 */
internal fun showsSilencePrompt(asking: Boolean, state: MeetingState): Boolean =
    asking && state == MeetingState.Recording

/**
 * The two notifications the silence guard sends, on a channel that makes a
 * sound: "is the meeting over?", and "the meeting ended itself".
 *
 * They are not the recording's ongoing notification and do not share its
 * channel. That one is low-importance on purpose — it is there for as long as
 * the meeting is and must never ring. These are for someone who is not looking
 * at the phone: a question with two minutes to answer it is no use delivered
 * silently into the shade.
 *
 * Nothing here needs a permission the app does not already ask for. Without
 * the notification permission both calls post nothing, and the question on
 * the record screen works as it always did.
 */
internal class SilenceNotices(private val context: Context) {
    private val manager: NotificationManager? = context.getSystemService(NotificationManager::class.java)

    /** Idempotent; the platform keeps whatever the user has since changed. */
    fun ensureChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.notification_reminders_channel_name),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = context.getString(R.string.notification_reminders_channel_description)
        }
        manager?.createNotificationChannel(channel)
    }

    /**
     * Ask whether the meeting is over. Rings once, when it appears: a second
     * call while it is up changes nothing anyone hears.
     *
     * @param open back to the meeting, for a tap on the notification itself.
     */
    fun showPrompt(open: PendingIntent, keepRecording: PendingIntent, endMeeting: PendingIntent) {
        ensureChannel()
        val text = context.getString(R.string.notification_silence_prompt_text)
        val notification = alerting(open)
            .setContentTitle(context.getString(R.string.notification_silence_prompt_title))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .addAction(0, context.getString(R.string.action_keep_recording), keepRecording)
            .addAction(0, context.getString(R.string.action_end_meeting), endMeeting)
            .build()
        manager?.notify(PROMPT_ID, notification)
    }

    fun cancelPrompt() {
        manager?.cancel(PROMPT_ID)
    }

    /**
     * Say that the silence guard ended the meeting, and that it is saved. The
     * person it is for walked away from the phone, so the record screen's
     * line alone would wait until they happen to open Parley.
     */
    fun showEnded(open: PendingIntent) {
        ensureChannel()
        val notification = alerting(open)
            .setContentTitle(context.getString(R.string.notification_silence_ended_title))
            .setContentText(context.getString(R.string.notification_silence_ended_text))
            .setAutoCancel(true)
            .build()
        manager?.notify(ENDED_ID, notification)
    }

    fun cancelEnded() {
        manager?.cancel(ENDED_ID)
    }

    private fun alerting(open: PendingIntent): NotificationCompat.Builder =
        NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_recording)
            .setContentIntent(open)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)

    companion object {
        const val CHANNEL_ID = "meeting-reminders"
        const val PROMPT_ID = 1003

        /** Outlives the recording service, unlike the ongoing notification. */
        const val ENDED_ID = 1002
    }
}
