package com.pathors.parley.meeting

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The silence guard's notifications against a real `NotificationManager`: the
 * channel really is the alerting one, the question carries its two answers,
 * and cancelling leaves nothing behind.
 *
 * Needs the notification permission (`adb shell pm grant com.pathors.parley
 * android.permission.POST_NOTIFICATIONS`); without it the test is skipped,
 * which is also what the app does — it posts nothing.
 */
@RunWith(AndroidJUnit4::class)
class SilenceNoticesDeviceTest {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val notices = SilenceNotices(context)

    private fun intent(code: Int): PendingIntent =
        PendingIntent.getBroadcast(context, code, Intent("com.pathors.parley.test.NOOP"), PendingIntent.FLAG_IMMUTABLE)

    private fun active(id: Int) = manager.activeNotifications.firstOrNull { it.id == id }

    /** `notify` and `cancel` are handed to the system and land a moment later. */
    private fun awaitActive(id: Int, present: Boolean): android.service.notification.StatusBarNotification? {
        repeat(40) {
            val found = active(id)
            if ((found != null) == present) return found
            Thread.sleep(50)
        }
        return active(id)
    }

    @After
    fun tearDown() {
        notices.cancelPrompt()
        notices.cancelEnded()
    }

    @Test
    fun theChannelAlerts() {
        notices.ensureChannel()
        val channel = manager.getNotificationChannel(SilenceNotices.CHANNEL_ID)
        assertNotNull(channel)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
        assertNotNull("the channel has a sound", channel.sound)
    }

    @Test
    fun theQuestionIsPostedWithItsTwoAnswersAndCancelledWithoutATrace() {
        assumeTrue(manager.areNotificationsEnabled())
        notices.showPrompt(open = intent(1), keepRecording = intent(2), endMeeting = intent(3))

        val posted = awaitActive(SilenceNotices.PROMPT_ID, present = true)
        assertNotNull(posted)
        assertEquals(SilenceNotices.CHANNEL_ID, posted!!.notification.channelId)
        assertEquals(2, posted.notification.actions.size)
        assertFalse("not ongoing: it can be swiped away", posted.isOngoing)

        notices.cancelPrompt()
        assertTrue(awaitActive(SilenceNotices.PROMPT_ID, present = false) == null)
    }

    @Test
    fun theEndedNoticeUsesTheSameChannel() {
        assumeTrue(manager.areNotificationsEnabled())
        notices.showEnded(open = intent(1))
        val posted = awaitActive(SilenceNotices.ENDED_ID, present = true)
        assertEquals(SilenceNotices.CHANNEL_ID, posted?.notification?.channelId)
    }
}
