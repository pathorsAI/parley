package com.pathors.parley

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.pathors.parley.auth.AuthCallback
import com.pathors.parley.auth.AuthCallbackGate
import com.pathors.parley.auth.SignInError
import com.pathors.parley.feedback.Log
import com.pathors.parley.quickrecord.QuickRecord
import com.pathors.parley.quickrecord.QuickRecordInbox
import com.pathors.parley.screenshot.DemoMode
import com.pathors.parley.ui.ParleyRoot
import com.pathors.parley.ui.theme.ParleyTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * The app's only activity: one Compose surface, plus the sign-in hand-off.
 *
 * `launchMode="singleTask"` (see AndroidManifest.xml) means the hosted sign-in
 * page's `parley://auth-callback?token=…` redirect arrives here — as the launch
 * intent on a cold start, or through [onNewIntent] when the app is already up —
 * rather than starting a second copy of the app.
 *
 * The same door takes `parley://demo/…` in debug builds, which is how the store
 * screenshots are driven (see [DemoMode]), and `parley://record` from the
 * launcher shortcut and the Quick Settings tile (see [QuickRecord]).
 */
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        // Edge-to-edge on every version, not only on Android 15+, where
        // targetSdk 35 makes it compulsory: below 15 the window otherwise stops
        // under an opaque status bar, and the Library's light bars, which run
        // up behind it, end on a hard white edge. The root takes the
        // safe-drawing insets either way (`ParleyRoot`), so nothing else moves;
        // `ParleyTheme` still sets the bars' icon colours.
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // A recreated activity (rotation, say) is handed its original intent
        // again; that is not a new foreground arriving by a link.
        handleDeepLink(intent, arriving = savedInstanceState == null)
        setContent {
            ParleyTheme {
                ParleyRoot()
            }
        }
    }

    /**
     * "Report this screen?" after a screenshot — Android 14+, where the system
     * tells an app its own window was captured (`DETECT_SCREEN_CAPTURE`, a
     * normal permission granted at install). Older versions have no such
     * signal and get no prompt: there is no honest way to detect a screenshot
     * below 14 without reading the photo library, which this app will not do.
     *
     * Registered only while the activity is visible (the platform requires
     * it); see `FeedbackCenter.screenshotTaken` for what happens next.
     */
    private val screenCaptureCallback: Any? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            Activity.ScreenCaptureCallback { parleyContainer.feedback.screenshotTaken(this) }
        } else {
            null
        }

    override fun onStart() {
        super.onStart()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val callback = screenCaptureCallback as Activity.ScreenCaptureCallback
            runCatching { registerScreenCaptureCallback(mainExecutor, callback) }
        }
    }

    override fun onStop() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val callback = screenCaptureCallback as Activity.ScreenCaptureCallback
            runCatching { unregisterScreenCaptureCallback(callback) }
        }
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDeepLink(intent, arriving = true)
    }

    private fun handleDeepLink(intent: Intent?, arriving: Boolean) {
        val uri = intent?.data ?: return
        val container = parleyContainer
        // Whoever sent a link was in the middle of something; this foreground
        // is not the moment for the What's New sheet (see WhatsNewPresenter).
        if (arriving) container.whatsNew.noteOpenedByDeepLink()
        // Screenshot demo first: it claims only `parley://demo/…` in debug builds
        // and hands everything else straight on to the sign-in handler.
        if (DemoMode.handle(uri)) return
        if (QuickRecord.isRequest(uri)) {
            // Only a link that is arriving now. A recreated activity, or the same
            // intent replayed from Recents after the task was closed, is the tap
            // the user already made, not a new one — and one tap is one
            // recording. The navigation graph takes it; see [QuickRecordInbox].
            val replayed = (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
            if (arriving && !replayed) QuickRecordInbox.shared.post()
            return
        }
        if (!container.auth.isAuthCallback(uri)) {
            Log.i(TAG, "deep link ignored: ${uri.scheme}://${uri.host}")
            return
        }
        handleAuthCallback(intent, uri, arriving)
    }

    /**
     * The sign-in hand-off, at most once per link.
     *
     * The link is taken out of the activity's intent as soon as it is read:
     * the token in it is a live credential, and a copy left behind would be
     * handed back on every recreation — re-storing a token that may have been
     * signed out since, or repeating "Sign-in didn't finish" for an old error. [AuthCallbackGate] covers the copies the platform keeps
     * itself (Recents).
     *
     * The work runs on the application scope, not this activity's: the
     * activity can be recreated as the Custom Tab closes, and that must not
     * cancel storing the token, `GET /me`, or the sync after it.
     */
    private fun handleAuthCallback(intent: Intent, uri: Uri, arriving: Boolean) {
        val container = parleyContainer
        // In place, not a copy through setIntent: this is the object the
        // platform hands back to a recreated activity.
        intent.data = null
        val where = "${uri.scheme}://${uri.host}"
        if (!AuthCallbackGate.shouldHandle(arriving, intent.flags)) {
            Log.i(TAG, "auth callback skipped (replayed): $where")
            return
        }
        Log.i(TAG, "auth callback received: $where")
        val progress = container.signInProgress
        progress.callbackArrived()
        container.appScope.launch {
            try {
                when (val result = container.auth.handleAuthCallback(uri)) {
                    is AuthCallback.Success -> container.completeSignIn(result.token)
                    // A cancel maps to no message, and still ends the attempt.
                    is AuthCallback.Failure -> progress.finished(SignInError.fromCallback(result.reason))
                    AuthCallback.Ignored -> progress.finished(null)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "auth callback could not be completed", e)
                progress.finished(SignInError.DIDNT_FINISH)
            }
        }
    }

    private companion object {
        const val TAG = "MainActivity"
    }
}
