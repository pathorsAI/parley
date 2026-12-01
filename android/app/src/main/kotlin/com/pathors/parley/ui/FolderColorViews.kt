package com.pathors.parley.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.library.FolderColor
import com.pathors.parley.screenshot.DemoMode

// The Compose side of a folder's colour mark (`library/FolderColors.kt`) — iOS
// `FolderColors.swift`: the palette as theme-aware colours, the dot a coloured
// folder carries beside its name, and the folder's long-press menu with its
// Color choices.

/** Whether the folder colours take their dark-mode values: the page is dark. */
@Composable
internal fun folderColorsDark(): Boolean = MaterialTheme.colorScheme.background.luminance() < 0.5f

/** The top of the front's gradient, in this colour. */
internal fun FolderColor.frontTop(dark: Boolean): Color = Color(if (dark) frontTopDark else frontTopLight)

/** The bottom of the front's gradient, in this colour. */
internal fun FolderColor.frontBottom(dark: Boolean): Color = Color(if (dark) frontBottomDark else frontBottomLight)

/** The small mark beside the folder's name, wherever the folder is listed. */
internal fun FolderColor.dot(dark: Boolean): Color = Color(if (dark) dotDark else dotLight)

/** The menu's name for it. */
@get:StringRes
internal val FolderColor.title: Int
    get() = when (this) {
        FolderColor.BLUE -> R.string.library_folder_color_blue
        FolderColor.TEAL -> R.string.library_folder_color_teal
        FolderColor.GREEN -> R.string.library_folder_color_green
        FolderColor.YELLOW -> R.string.library_folder_color_yellow
        FolderColor.PURPLE -> R.string.library_folder_color_purple
        FolderColor.ROSE -> R.string.library_folder_color_rose
    }

/**
 * Every folder's colour mark, by folder id: the device's, or the demo's while
 * demo mode serves fixtures (`FolderColorStore`).
 */
@Composable
internal fun rememberFolderColors(): Map<String, FolderColor> {
    val store = rememberContainer().folderColors
    val demo by DemoMode.enabled.collectAsState()
    val device by store.colors.collectAsState()
    val demoColors by store.demoColors.collectAsState()
    return if (demo) demoColors else device
}

/** The small round mark a coloured folder carries beside its name. Decorative to TalkBack. */
@Composable
internal fun FolderColorDot(color: FolderColor, modifier: Modifier = Modifier, size: Dp = 8.dp) {
    val fill = color.dot(folderColorsDark())
    Box(
        modifier
            .size(size)
            .background(fill, CircleShape)
            .clearAndSetSemantics {},
    )
}

/** What a folder's long-press menu does, and the colour it has now. */
internal class FolderMenuActions(
    val color: FolderColor?,
    val onRename: () -> Unit,
    val onColor: (FolderColor?) -> Unit,
    val onDelete: () -> Unit,
)

/**
 * A folder's long-press menu — wherever a folder is (its card, its chip, its
 * row): Rename, Color, Delete. Color opens the palette in the same menu (a
 * dropdown has no submenus): None and the six colours, each with its swatch,
 * the current one ticked, and a way back. Delete is red, its glyph too.
 */
@Composable
internal fun FolderActionsMenu(expanded: Boolean, onDismiss: () -> Unit, actions: FolderMenuActions) {
    // Each opening starts on the actions, not where the last one was left.
    var choosingColor by remember(expanded) { mutableStateOf(false) }
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        if (!choosingColor) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.library_folder_rename)) },
                leadingIcon = { Icon(Icons.Default.Edit, contentDescription = null) },
                onClick = {
                    onDismiss()
                    actions.onRename()
                },
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.library_folder_color)) },
                leadingIcon = { Icon(LibraryIcons.Palette, contentDescription = null) },
                trailingIcon = {
                    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null)
                },
                onClick = { choosingColor = true },
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.library_folder_delete), color = MaterialTheme.colorScheme.error) },
                leadingIcon = {
                    Icon(Icons.Default.Delete, contentDescription = null, tint = MaterialTheme.colorScheme.error)
                },
                onClick = {
                    onDismiss()
                    actions.onDelete()
                },
            )
        } else {
            DropdownMenuItem(
                text = {
                    Text(stringResource(R.string.library_folder_color), fontWeight = FontWeight.SemiBold)
                },
                leadingIcon = {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.action_back))
                },
                onClick = { choosingColor = false },
            )
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            ColorChoice(
                label = stringResource(R.string.library_folder_color_none),
                swatch = {
                    Box(
                        Modifier
                            .size(14.dp)
                            .border(1.dp, MaterialTheme.colorScheme.outline, CircleShape),
                    )
                },
                selected = actions.color == null,
                onClick = {
                    onDismiss()
                    actions.onColor(null)
                },
            )
            FolderColor.entries.forEach { color ->
                ColorChoice(
                    label = stringResource(color.title),
                    swatch = { FolderColorDot(color, size = 14.dp) },
                    selected = actions.color == color,
                    onClick = {
                        onDismiss()
                        actions.onColor(color)
                    },
                )
            }
        }
    }
}

/** One of Color's choices: its swatch, its name, and a tick on the current one. */
@Composable
private fun ColorChoice(label: String, swatch: @Composable () -> Unit, selected: Boolean, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label) },
        leadingIcon = swatch,
        trailingIcon = if (selected) {
            { Icon(Icons.Default.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary) }
        } else {
            null
        },
        onClick = onClick,
    )
}
