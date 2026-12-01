package com.pathors.parley.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.cloud.CloudFolder
import com.pathors.parley.library.FolderColor

/**
 * The chip row's name dialog: a new folder, or a new name for one that exists
 * — iOS `LibraryView`'s `FolderNaming`.
 */
internal sealed interface FolderNaming {
    data object Create : FolderNaming

    data class Rename(val folder: CloudFolder) : FolderNaming
}

/**
 * What a folder's long-press menu (card, chip or row) and the "+" ask for, and
 * the colour marks they draw ([colors], by folder id; `FolderColorStore`).
 */
internal class FolderChipActions(
    val onCreate: () -> Unit = {},
    val onRename: (CloudFolder) -> Unit = {},
    val onDelete: (CloudFolder) -> Unit = {},
    val colors: Map<String, FolderColor> = emptyMap(),
    val onColor: (CloudFolder, FolderColor?) -> Unit = { _, _ -> },
) {
    /** [folder]'s colour mark, or null for none. */
    fun colorOf(folder: CloudFolder): FolderColor? = colors[folder.id]

    /** [folder]'s long-press menu: Rename, Color, Delete. */
    fun menuFor(folder: CloudFolder): FolderMenuActions = FolderMenuActions(
        color = colorOf(folder),
        onRename = { onRename(folder) },
        onColor = { onColor(folder, it) },
        onDelete = { onDelete(folder) },
    )
}

/** The folder-name field; Done confirms when it is the dialog's [lastField]. */
@Composable
private fun FolderNameField(
    value: TextFieldValue,
    onValueChange: (TextFieldValue) -> Unit,
    focus: FocusRequester,
    lastField: Boolean,
    onDone: () -> Unit,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        placeholder = { Text(stringResource(R.string.library_folder_name_hint)) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.Sentences,
            imeAction = if (lastField) ImeAction.Done else ImeAction.Next,
        ),
        keyboardActions = KeyboardActions(onDone = { onDone() }),
        modifier = Modifier.focusRequester(focus),
    )
}

/** The user's note about what goes in the folder (a personal folder's rename). */
@Composable
private fun FolderNoteField(value: String, onValueChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(stringResource(R.string.library_folder_note_label)) },
        placeholder = { Text(stringResource(R.string.library_folder_note_hint)) },
        minLines = 2,
        maxLines = 4,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
    )
}

/**
 * The name field for [naming], prefilled with the folder's name on a rename
 * (selected, so typing replaces it) and empty for a new folder. The confirm is
 * off while the trimmed name is blank, as on iOS; an unchanged rename is let
 * through and dropped by [LibraryRules.folderNameToCommit].
 *
 * With [editsNote] (a personal folder's rename), a second field holds the
 * user's note about what goes in the folder — what the filing pass shows the
 * model beside the name — prefilled with the current one and capped at the
 * server's length. [onConfirm] gets the name draft and the note draft ("" when
 * the field is not shown); [LibraryRules.folderNoteToCommit] decides whether
 * the note changed.
 */
@Composable
internal fun FolderNameDialog(
    naming: FolderNaming,
    onConfirm: (name: String, note: String) -> Unit,
    onDismiss: () -> Unit,
    editsNote: Boolean = false,
) {
    val initial = (naming as? FolderNaming.Rename)?.folder?.name.orEmpty()
    var draft by remember(naming) {
        mutableStateOf(TextFieldValue(initial, selection = TextRange(0, initial.length)))
    }
    val initialNote = (naming as? FolderNaming.Rename)?.folder?.note.orEmpty()
    var noteDraft by remember(naming) { mutableStateOf(initialNote) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(naming) { focus.requestFocus() }
    val canConfirm = draft.text.isNotBlank()
    val confirm = {
        if (canConfirm) onConfirm(draft.text, if (editsNote) noteDraft else "")
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                stringResource(
                    when (naming) {
                        FolderNaming.Create -> R.string.library_folder_new
                        is FolderNaming.Rename -> R.string.library_folder_rename_title
                    },
                ),
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                FolderNameField(draft, { draft = it }, focus, lastField = !editsNote, onDone = confirm)
                if (editsNote) FolderNoteField(noteDraft) { noteDraft = LibraryRules.clipFolderNoteDraft(it) }
            }
        },
        confirmButton = {
            TextButton(onClick = confirm, enabled = canConfirm) {
                Text(
                    stringResource(
                        when (naming) {
                            FolderNaming.Create -> R.string.library_folder_create
                            is FolderNaming.Rename -> R.string.library_folder_save
                        },
                    ),
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}

/**
 * The second press before a folder goes. The body says what happens to what is
 * in it, because "delete" next to a folder of recordings reads as deleting
 * them: [recordingCount] of them move to Unfiled and none is deleted.
 */
@Composable
internal fun DeleteFolderDialog(
    folder: CloudFolder,
    recordingCount: Int,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.library_folder_delete_title, folder.name)) },
        text = {
            Text(
                text = if (recordingCount == 0) {
                    stringResource(R.string.library_folder_delete_empty)
                } else {
                    pluralStringResource(R.plurals.library_folder_delete_body, recordingCount, recordingCount)
                },
                modifier = Modifier.verticalScroll(rememberScrollState()),
            )
        },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(
                    text = stringResource(R.string.library_folder_delete),
                    color = MaterialTheme.colorScheme.error,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}
