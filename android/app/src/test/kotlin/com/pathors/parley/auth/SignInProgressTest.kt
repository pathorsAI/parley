package com.pathors.parley.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Every way a sign-in ends clears the spinner — including the two that have
 * nothing to say: backing out of the provider (`access_denied`) and closing
 * the Custom Tab by hand.
 */
class SignInProgressTest {

    private fun launched(): SignInProgress = SignInProgress().apply { started(launched = true) }

    @Test
    fun `starting clears the last error and waits only when a browser took it`() {
        val progress = SignInProgress()
        progress.finished(SignInError.DIDNT_FINISH)

        progress.started(launched = true)
        assertTrue(progress.signingIn.value)
        assertNull(progress.error.value)

        progress.started(launched = false)
        assertFalse(progress.signingIn.value)
    }

    @Test
    fun `backing out of the provider ends the attempt without a message`() {
        val progress = launched()
        progress.callbackArrived()

        progress.finished(SignInError.fromCallback("access_denied"))

        assertFalse(progress.signingIn.value)
        assertNull(progress.error.value)
    }

    @Test
    fun `a failed callback ends the attempt with a message`() {
        val progress = launched()
        progress.callbackArrived()

        progress.finished(SignInError.fromCallback(AuthManager.NO_TOKEN))

        assertFalse(progress.signingIn.value)
        assertEquals(SignInError.DIDNT_FINISH, progress.error.value)
    }

    @Test
    fun `a token that could not be stored did not finish`() {
        assertEquals(SignInError.DIDNT_FINISH, SignInError.fromCallback(AuthManager.STORAGE_FAILED))
    }

    @Test
    fun `closing the Custom Tab ends the wait quietly`() {
        val progress = launched()

        assertTrue(progress.returnedWithoutCallback())

        assertFalse(progress.signingIn.value)
        assertNull(progress.error.value)
    }

    @Test
    fun `a return carrying the callback keeps waiting until it is handled`() {
        val progress = launched()
        // onNewIntent runs before onResume.
        progress.callbackArrived()

        assertFalse(progress.returnedWithoutCallback())
        assertTrue(progress.signingIn.value)

        progress.finished(null)
        assertFalse(progress.signingIn.value)
    }

    @Test
    fun `a resume with nothing out in the browser is not a return`() {
        val progress = SignInProgress()

        assertFalse(progress.returnedWithoutCallback())
        assertFalse(progress.signingIn.value)
    }

    @Test
    fun `a new attempt after a handled callback can be abandoned again`() {
        val progress = launched()
        progress.callbackArrived()
        progress.finished(SignInError.DIDNT_FINISH)

        progress.started(launched = true)

        assertTrue(progress.returnedWithoutCallback())
        assertFalse(progress.signingIn.value)
    }
}
