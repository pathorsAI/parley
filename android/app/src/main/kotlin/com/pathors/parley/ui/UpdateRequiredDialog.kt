package com.pathors.parley.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.window.DialogProperties
import com.pathors.parley.BuildConfig
import com.pathors.parley.R
import com.pathors.parley.kit.AppSignature
import com.pathors.parley.kit.UpdateRequired
import com.pathors.parley.meeting.MeetingService

/**
 * The app-wide "update Parley" prompt, shown over whatever screen is up once
 * the cloud has refused this build ([UpdateRequired]).
 *
 * It only overlays the UI and waits for a meeting in progress to end, nobody
 * is signed out, and queued uploads stay queued. The copy deliberately says only that an
 * update is needed, never why.
 *
 * An official build (one with a signing key) cannot put it away — no
 * secondary button, Back and outside taps do nothing, and since the signal
 * holds for the process it is there again whenever the app comes back. A
 * self-built copy gets "Later", which hides it for this process: it can still
 * record locally.
 */
@Composable
fun UpdateRequiredHost() {
    val required by UpdateRequired.required.collectAsState()
    val dismissed by UpdateRequired.dismissed.collectAsState()
    val hasKey = AppSignature.hasKey
    if (!UpdateRequired.shouldShow(required, dismissed, hasKey)) return
    // Not over a meeting in progress: in an official build the prompt cannot
    // be put away, and it would sit on top of the Stop button. It appears as
    // soon as the meeting ends.
    val meeting by MeetingService.activeSession.collectAsState()
    if (meeting != null) return
    UpdateRequiredDialog(dismissible = UpdateRequired.isDismissible(hasKey))
}

@Composable
private fun UpdateRequiredDialog(dismissible: Boolean) {
    val context = LocalContext.current
    val later: () -> Unit = { UpdateRequired.dismiss(AppSignature.hasKey) }
    // Typed up front so the slot is a composable lambda in both branches.
    val laterButton: (@Composable () -> Unit)? = if (dismissible) {
        { TextButton(onClick = later) { Text(stringResource(R.string.update_required_later)) } }
    } else {
        null
    }
    AlertDialog(
        onDismissRequest = { if (dismissible) later() },
        title = { Text(stringResource(R.string.update_required_title)) },
        text = { Text(stringResource(R.string.update_required_body)) },
        confirmButton = {
            TextButton(onClick = { openStorePage(context) }) {
                Text(stringResource(R.string.update_required_action))
            }
        },
        dismissButton = laterButton,
        properties = DialogProperties(dismissOnBackPress = dismissible, dismissOnClickOutside = dismissible),
    )
}

/**
 * This app's Play Store page: the Play Store app when there is one, the web
 * page otherwise. No in-app-update library on purpose.
 */
private fun openStorePage(context: Context) {
    val id = BuildConfig.APPLICATION_ID
    val candidates = listOf(
        Uri.parse("market://details?id=$id"),
        Uri.parse("https://play.google.com/store/apps/details?id=$id"),
    )
    for (uri in candidates) {
        val intent = Intent(Intent.ACTION_VIEW, uri)
        // A non-Activity context cannot start an activity in the caller's task.
        if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
            return
        } catch (_: ActivityNotFoundException) {
            // Try the next one.
        }
    }
}
