package com.pathors.parley.auth

import android.content.Intent

/**
 * Whether a sign-in callback the activity was handed should be acted on.
 *
 * Only a link that is arriving *now*. Android hands the same intent back in
 * situations that are not a new sign-in at all:
 *
 * - a recreated activity (rotation, a locale or font-size change) gets its
 *   original intent again — `savedInstanceState != null`, so not [arriving];
 * - a task reopened from Recents after the process died replays the intent it
 *   was launched with, marked `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`.
 *
 * Acting on either would store a token that may have been signed out or
 * revoked since, or say "Sign-in didn't finish" about an attempt that ended
 * long ago. The activity also clears the link from its intent once consumed;
 * this gate is the second line for the copies the platform keeps itself.
 *
 * Takes the raw flag bits rather than an `Intent` so it runs off-device (the
 * flag is a compile-time constant, inlined, so no Android class is loaded).
 */
object AuthCallbackGate {

    fun shouldHandle(arriving: Boolean, intentFlags: Int): Boolean =
        arriving && (intentFlags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0
}
