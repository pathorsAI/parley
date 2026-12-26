package com.pathors.parley.auth

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Where the sign-in hand-off stands: whether one is out in the browser
 * ([signingIn]) and why the last one did not finish ([error]).
 *
 * Held by `AppContainer` rather than the sign-in screen because the sign-in
 * page's edge glow (`AuroraEdgeGlow`, hosted by `ParleyRoot` so it can outlast
 * the page) brightens and quickens on [signingIn] — iOS `AppState.signingIn`.
 *
 * The one rule that matters: **every way a sign-in can end clears
 * [signingIn]**, including the ways that have nothing to say:
 *
 * - Backing out of a provider's consent screen comes back as
 *   `?error=access_denied`, which [SignInError.fromCallback] maps to no
 *   message at all. That silence still ends the attempt ([finished] with null).
 * - Closing the Custom Tab (its X, or Back) sends nothing back at all — the
 *   app just comes to the front again. [returnedWithoutCallback] is how the
 *   screen notices; [callbackArrived] is what keeps it from mistaking the
 *   return that *carries* a callback for one that does not.
 *
 * Plain state with no Android in it, so the rules are tested off-device.
 */
class SignInProgress {
    private val _signingIn = MutableStateFlow(false)
    val signingIn: StateFlow<Boolean> = _signingIn.asStateFlow()

    private val _error = MutableStateFlow<SignInError?>(null)
    val error: StateFlow<SignInError?> = _error.asStateFlow()

    /**
     * A callback link was received and is being handled (stored, then checked
     * with `GET /me`). `@Volatile`: set on the main thread, cleared by
     * [finished] from the application scope.
     */
    @Volatile
    private var callbackInFlight = false

    /**
     * A sign-in was asked for: the Custom Tab went out ([launched]) or could
     * not ([launched] false — no browser). Either way the last attempt's error
     * no longer applies.
     */
    fun started(launched: Boolean) {
        callbackInFlight = false
        _error.value = null
        _signingIn.value = launched
    }

    /**
     * A `parley://auth-callback` arrived. Called synchronously where the link
     * is received, before the activity resumes, so the resume that follows
     * knows the attempt is being finished rather than abandoned.
     */
    fun callbackArrived() {
        callbackInFlight = true
    }

    /**
     * The attempt is over. [error] is what to tell the person; null for
     * nothing to say — success, or a cancel they already know about.
     */
    fun finished(error: SignInError?) {
        callbackInFlight = false
        _error.value = error
        _signingIn.value = false
    }

    /**
     * The app came back to the front. If a sign-in was out in the browser and
     * no callback came with the return, the Custom Tab was closed by hand: end
     * the attempt quietly — the person closed it, they know. True when that is
     * what happened.
     */
    fun returnedWithoutCallback(): Boolean {
        if (!_signingIn.value || callbackInFlight) return false
        finished(null)
        return true
    }
}
