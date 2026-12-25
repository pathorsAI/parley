package com.pathors.parley.auth

import android.content.Intent
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A sign-in callback is acted on once: when it arrives. The copies Android
 * hands back later — a recreated activity, a task reopened from Recents — would
 * otherwise re-store a token that may have been signed out since.
 */
class AuthCallbackGateTest {

    @Test
    fun `a fresh arrival is handled`() {
        assertTrue(AuthCallbackGate.shouldHandle(arriving = true, intentFlags = 0))
        // Unrelated flags on the launch intent change nothing.
        assertTrue(
            AuthCallbackGate.shouldHandle(
                arriving = true,
                intentFlags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP,
            ),
        )
    }

    @Test
    fun `a recreated activity is not an arrival`() {
        // onCreate with savedInstanceState != null: rotation, locale, font size.
        assertFalse(AuthCallbackGate.shouldHandle(arriving = false, intentFlags = 0))
    }

    @Test
    fun `a launch replayed from Recents is skipped`() {
        assertFalse(
            AuthCallbackGate.shouldHandle(
                arriving = true,
                intentFlags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(
            AuthCallbackGate.shouldHandle(
                arriving = true,
                intentFlags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY or Intent.FLAG_ACTIVITY_NEW_TASK,
            ),
        )
    }
}
