package com.pathors.parley.playback

import android.text.format.Formatter
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import com.pathors.parley.R
import com.pathors.parley.parleyContainer
import com.pathors.parley.ui.SettingsDivider
import com.pathors.parley.ui.SettingsRow
import com.pathors.parley.ui.SettingsSwitchRow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The audio rows of Settings' 錄音 card: the switch that decides whether a
 * meeting recorded here keeps its audio after uploading (its caption under the
 * label), then — only while the phone holds any — what that costs in bytes and
 * a way to get those bytes back. iOS #788's `keepAudioRows`.
 *
 * Emits rows, not a group: the caller puts them in the card beside where a
 * recording is saved and whether it has synced, and draws the divider after.
 * The size row is left out at zero, so a phone that keeps nothing never shows
 * a "0 B" row with a Remove all that does nothing.
 *
 * Reads the container directly rather than going through `HomeViewModel`. The
 * state is three values that come off the disk, none of them shared with the
 * library screen, and routing them through a view model that has nothing else
 * to do with them would make both files longer.
 */
@Composable
fun AudioStorageRows() {
    val context = LocalContext.current
    val container = context.parleyContainer
    val scope = rememberCoroutineScope()

    val keepAudio by container.audioRetention.keepsAudioOnPhone
        .collectAsState(initial = AudioRetention.DEFAULT_KEEP_AUDIO)

    // Bumped after a removal so the usage line is re-read; the store is a
    // directory, not an observable, and a scan per sheet-opening is cheap.
    var revision by remember { mutableIntStateOf(0) }
    var removing by remember { mutableStateOf(false) }
    var confirming by remember { mutableStateOf(false) }

    val usage by produceState(initialValue = null as AudioUsage?, revision) {
        value = withContext(Dispatchers.IO) {
            AudioUsage(container.localAudio.count(), container.localAudio.totalBytes())
        }
    }

    SettingsSwitchRow(
        label = stringResource(R.string.account_keep_audio),
        caption = stringResource(R.string.account_keep_audio_detail),
        checked = keepAudio,
        onCheckedChange = { checked ->
            scope.launch { container.audioRetention.setKeepsAudioOnPhone(checked) }
        },
    )

    // Turning the switch off deliberately does NOT sweep what is already here:
    // the setting is about what happens next, and a switch that silently
    // deleted an hour of audio somebody had on a plane would be the wrong kind
    // of surprise.
    val current = usage
    if (current != null && current.count > 0) {
        SettingsDivider()
        SettingsRow {
            Text(
                text = stringResource(
                    R.string.account_audio_downloaded,
                    Formatter.formatShortFileSize(context, current.bytes),
                ),
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.weight(1f),
            )
            // The app's tint like every other action in Settings; the red is
            // saved for the confirmation's own button.
            TextButton(enabled = !removing, onClick = { confirming = true }) {
                Text(stringResource(R.string.account_audio_remove_all))
            }
        }
    }

    // Asked first, with iOS's words: one tap in a settings sheet should not be
    // able to empty the phone of every recording somebody meant to play on the
    // train. The removal goes through the shared downloader so the library's
    // on-phone glyphs go with the files.
    if (confirming) {
        RemoveAllAudioDialog(
            onConfirm = {
                confirming = false
                removing = true
                scope.launch {
                    container.audioDownloads.removeAll()
                    removing = false
                    revision++
                }
            },
            onDismiss = { confirming = false },
        )
    }
}

@Composable
private fun RemoveAllAudioDialog(onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.account_audio_remove_confirm_title)) },
        text = { Text(stringResource(R.string.account_audio_remove_confirm_body)) },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(
                    text = stringResource(R.string.account_audio_remove_confirm_action),
                    color = MaterialTheme.colorScheme.error,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}

/** What the local audio store currently holds. */
private data class AudioUsage(val count: Int, val bytes: Long)
