package com.pathors.parley.ui

import android.content.Context
import android.provider.Settings
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.filing.FilingPhase
import com.pathors.parley.filing.FilingUiState
import com.pathors.parley.kit.FilingFolderSuggestion
import com.pathors.parley.kit.FilingMotion
import com.pathors.parley.screenshot.DemoMode
import com.pathors.parley.ui.theme.ParleyTextStyles
import kotlin.math.max
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The result page's tabs. The row shows 總結 · 後續行動 · 評分 · 回放 in this
 * order, with 筆記 and 會議背景 behind 更多 ▾ (see [ResultTabBar]) — iOS
 * `ResultTab`, the desktop's `study.tab.*`.
 */
enum class ResultTab {
    SUMMARY, ACTIONS, DELIVERY, NOTES, CONTEXT, REPLAY;

    /** Behind 更多 ▾ rather than in the row: the two most meetings do not have. */
    val isSecondary: Boolean get() = this == NOTES || this == CONTEXT
}

/** The label for a tab, in the desktop's words. */
internal fun ResultTab.labelRes(): Int = when (this) {
    ResultTab.SUMMARY -> R.string.result_tab_summary
    ResultTab.ACTIONS -> R.string.result_tab_actions
    ResultTab.DELIVERY -> R.string.result_tab_delivery
    ResultTab.NOTES -> R.string.result_tab_notes
    ResultTab.CONTEXT -> R.string.result_tab_context
    ResultTab.REPLAY -> R.string.result_tab_replay
}

/**
 * The tab a recording opens on: 總結 when there is any analysis to show (or
 * one is on its way), 回放 otherwise — iOS `chooseTab`. [forced] is a
 * screenshot route's.
 */
internal fun initialTab(hasAnalysis: Boolean, forced: ResultTab? = null): ResultTab =
    forced ?: if (hasAnalysis) ResultTab.SUMMARY else ResultTab.REPLAY

// ── the name ─────────────────────────────────────────────────────────────────

/**
 * The recording's name, large, at the top of the page — the desktop's
 * `RecordingTitle`, iOS `RecordingTitleView`. Two ways in: the pencil beside
 * it on one tap, and the name itself on two — one tap on the name stays free
 * for reading and scrolling. Done on the keyboard or tapping away saves; an
 * emptied field cancels. A name the filing pass gives it while the page is
 * open types itself in. No tag says Parley named it: the pencil already says
 * the name is the user's to change.
 *
 * Read-only recordings (an organization's) show the name as plain text.
 *
 * @param rename saves a name the user typed; false puts a line under the
 *   title saying it did not land.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun RecordingTitle(
    title: String,
    editable: Boolean,
    autoNamed: Boolean,
    rename: suspend (String) -> Boolean,
    modifier: Modifier = Modifier,
) {
    var draft by rememberSaveable { mutableStateOf<String?>(null) }
    var saving by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val typed = rememberTypedTitle(title, autoNamed)
    val shown = title.ifEmpty { stringResource(R.string.recording_untitled) }
    val startEditing = {
        failed = false
        draft = title
    }
    fun commit() {
        val text = draft ?: return
        draft = null
        val clean = text.trim()
        if (clean.isEmpty() || clean == title) return
        saving = true
        scope.launch {
            failed = !rename(clean)
            saving = false
        }
    }

    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val editing = draft
        if (editing != null) {
            TitleField(value = editing, onValueChange = { draft = it.replace("\n", "") }, onDone = ::commit)
        } else if (editable) {
            val renameLabel = stringResource(R.string.result_rename)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = typed?.let { shown.take(it) } ?: shown,
                    style = MaterialTheme.typography.headlineSmall,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .semantics { heading() }
                        .combinedClickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            enabled = !saving,
                            onClick = {},
                            onDoubleClick = startEditing,
                        ),
                )
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .clickable(enabled = !saving, role = Role.Button, onClick = startEditing)
                        .semantics { contentDescription = renameLabel },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Default.Edit,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        } else {
            Text(
                text = shown,
                style = MaterialTheme.typography.headlineSmall,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.semantics { heading() },
            )
        }
        if (failed) {
            Text(
                text = stringResource(R.string.filing_write_failed),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        }
    }
}

/** The title as a field, underlined in the tint; Done saves, and so does tapping away. */
@Composable
private fun TitleField(value: String, onValueChange: (String) -> Unit, onDone: () -> Unit) {
    val focus = remember { FocusRequester() }
    var focused by remember { mutableStateOf(false) }
    val tint = MaterialTheme.colorScheme.primary
    val description = stringResource(R.string.result_title)
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        textStyle = MaterialTheme.typography.headlineSmall.copy(color = MaterialTheme.colorScheme.onSurface),
        cursorBrush = SolidColor(tint),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { onDone() }),
        modifier = Modifier
            .fillMaxWidth()
            .focusRequester(focus)
            .onFocusChanged { state ->
                if (focused && !state.isFocused) onDone()
                focused = state.isFocused
            }
            .semantics { contentDescription = description }
            .drawBehind {
                val stroke = 1.dp.toPx()
                drawLine(tint, Offset(0f, size.height + stroke), Offset(size.width, size.height + stroke), stroke)
            }
            .padding(vertical = 2.dp),
    )
    LaunchedEffect(Unit) { focus.requestFocus() }
}

/**
 * How much of a name that just landed has typed itself in, or null for all
 * of it — only when the filing pass names the recording while the page is
 * open, and never with animations off.
 */
@Composable
private fun rememberTypedTitle(title: String, autoNamed: Boolean): Int? {
    var typed by remember { mutableStateOf<Int?>(null) }
    var wasNamed by remember { mutableStateOf(autoNamed) }
    val still = rememberAnimationsRemoved()
    LaunchedEffect(autoNamed, title) {
        if (!autoNamed || wasNamed || still || title.isEmpty()) {
            wasNamed = wasNamed || autoNamed
            return@LaunchedEffect
        }
        wasNamed = true
        for (count in 0..title.length) {
            typed = count
            delay(FilingMotion.PER_CHARACTER_MS)
        }
        typed = null
    }
    return typed
}

// ── the filing row ───────────────────────────────────────────────────────────

/** What the filing row can do. */
internal class FilingRowActions(
    /** The folder picker: 「變更」, 「放進資料夾」 and 「選其他資料夾…」. */
    val openPicker: () -> Unit,
    /** A suggested folder's chip: file there, now. */
    val file: (FilingFolderSuggestion) -> Unit,
    /** 「先不歸檔」. */
    val dismiss: () -> Unit,
)

/**
 * Where this recording lives, one line under its name — the desktop's
 * `FilingRow`, iOS `FilingRow`, in its three states:
 *
 * - **filed** → the folder's pill (its glyph inside) and 「變更」, which opens
 *   the folder picker;
 * - **unfiled with a suggestion** → 「建議放進」 and the model's best folder as
 *   one chip at the leading edge, 「選其他資料夾…」 and 「先不歸檔」 at the
 *   trailing one; where that does not fit, the two drop to their own line;
 * - **unfiled, nothing suggested** → 「還沒歸檔」 and 「放進資料夾」.
 *
 * Only the folder is suggested here: the title was applied by the filing
 * pass already. An organization's recording shows where it lives in the
 * organization, with 「變更」 only when there are folders to move it between.
 *
 * @param offer the filing suggestion, or null where none can be offered (an
 *   organization's recording).
 * @param highlighted the guide bar's "look here" wash.
 */
@Composable
internal fun FilingRow(
    folderName: String?,
    orgName: String?,
    movable: Boolean,
    offer: FilingUiState?,
    highlighted: Boolean,
    actions: FilingRowActions,
    modifier: Modifier = Modifier,
) {
    val suggestion = offer?.takeIf {
        orgName == null && folderName == null &&
            it.phase == FilingPhase.OFFERING && it.proposedFolders.isNotEmpty()
    }
    val wash by animateColorAsState(
        targetValue = if (highlighted) MaterialTheme.colorScheme.primary.copy(alpha = WASH_ALPHA) else Color.Transparent,
        animationSpec = tween(WASH_FADE_MS),
        label = "filing-row-wash",
    )
    Box(
        modifier
            .fillMaxWidth()
            .offset(x = (-6).dp)
            .clip(RoundedCornerShape(8.dp))
            .background(wash)
            .padding(horizontal = 6.dp, vertical = 4.dp),
    ) {
        if (suggestion != null) {
            FilingSuggestionLine(suggestion, actions)
        } else {
            FilingPlacementLine(folderName, orgName, movable, actions.openPicker)
        }
    }
}

/** Where the recording is filed, or that it is not, with the way to change it. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FilingPlacementLine(folderName: String?, orgName: String?, movable: Boolean, openPicker: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        // Filed: the glyph rides inside each pill. Unfiled: it leads the row.
        if (orgName == null && folderName == null) {
            Icon(ResultIcons.Folder, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp))
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FilingPlacementItems(folderName, orgName, movable, openPicker)
        }
    }
}

/** The pills and the button inside [FilingPlacementLine]'s flow row. */
@Composable
private fun FilingPlacementItems(folderName: String?, orgName: String?, movable: Boolean, openPicker: () -> Unit) {
    when {
        orgName != null -> {
            FolderPill(orgName, tinted = true, icon = LibraryIcons.Group)
            if (folderName != null) FolderPill(folderName, tinted = false, icon = ResultIcons.Folder)
            if (movable) RowTextButton(stringResource(R.string.result_filing_change), onClick = openPicker)
        }
        folderName != null -> {
            FolderPill(folderName, tinted = false, icon = ResultIcons.Folder)
            if (movable) RowTextButton(stringResource(R.string.result_filing_change), onClick = openPicker)
        }
        else -> {
            Text(
                text = stringResource(R.string.result_filing_not_filed),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .heightIn(min = 30.dp)
                    .padding(top = 5.dp),
            )
            if (movable) RowTextButton(stringResource(R.string.result_filing_move), onClick = openPicker)
        }
    }
}

/**
 * The suggestion: 建議放進 and the folder at the leading edge, the two ways
 * out at the trailing one — or, when that does not fit (a long folder name, a
 * small phone), the ways out on their own line, at the leading edge.
 */
@Composable
private fun FilingSuggestionLine(offer: FilingUiState, actions: FilingRowActions) {
    val enabled = !offer.isWriting
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Layout(
            content = {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(ResultIcons.Folder, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp))
                    Text(
                        text = stringResource(R.string.result_filing_file_under),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                    offer.proposedFolders.forEachIndexed { index, folder ->
                        SuggestedChip(folder, primary = index == 0, enabled = enabled) { actions.file(folder) }
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    RowTextButton(stringResource(R.string.result_filing_choose), enabled = enabled, onClick = actions.openPicker)
                    RowTextButton(
                        stringResource(R.string.result_filing_not_now),
                        muted = true,
                        enabled = enabled,
                        onClick = actions.dismiss,
                    )
                }
            },
        ) { measurables, constraints ->
            val loose = constraints.copy(minWidth = 0, minHeight = 0)
            val lead = measurables[0].measure(loose)
            val exits = measurables[1].measure(loose)
            val gap = SUGGESTION_GAP.roundToPx()
            val oneLine = lead.width + gap + exits.width
            val width = if (constraints.hasBoundedWidth) constraints.maxWidth else oneLine
            if (oneLine <= width) {
                val height = max(lead.height, exits.height)
                layout(width, height) {
                    lead.placeRelative(0, (height - lead.height) / 2)
                    exits.placeRelative(width - exits.width, (height - exits.height) / 2)
                }
            } else {
                val spacing = SUGGESTION_LINE_SPACING.roundToPx()
                layout(width, lead.height + spacing + exits.height) {
                    lead.placeRelative(0, 0)
                    exits.placeRelative(0, lead.height + spacing)
                }
            }
        }
        if (offer.writeFailed) {
            Text(
                text = stringResource(R.string.filing_write_failed),
                style = ParleyTextStyles.caption2,
                color = MaterialTheme.colorScheme.error,
            )
        }
    }
}

/**
 * One suggested folder. The best guess is filled with a light tint; a folder
 * that does not exist yet is dashed, with ＋, and says it will be created. One
 * tap files — the desktop's chip, not a choice to confirm.
 */
@Composable
private fun SuggestedChip(folder: FilingFolderSuggestion, primary: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val isNew = folder.folderId == null
    val tint = MaterialTheme.colorScheme.primary
    val content = if (primary) tint else MaterialTheme.colorScheme.onSurface
    val outline = when {
        primary && isNew -> tint.copy(alpha = 0.4f)
        primary -> Color.Transparent
        else -> MaterialTheme.colorScheme.outlineVariant
    }
    val name = if (isNew) stringResource(R.string.result_filing_new_folder, folder.name) else folder.name
    val description = listOf(name, folder.reason).filter { it.isNotBlank() }.joinToString(", ")
    Row(
        modifier = Modifier
            .heightIn(min = 30.dp)
            .clip(CircleShape)
            .background(if (primary) tint.copy(alpha = 0.1f) else Color.Transparent)
            .dashedCapsule(outline, dashed = isNew)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = description }
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (isNew) Icon(Icons.Default.Add, null, tint = content, modifier = Modifier.size(14.dp))
        Text(
            text = name,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = content,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Where it is filed: a quiet capsule with its glyph — the desktop's folder pill. */
@Composable
private fun FolderPill(name: String, tinted: Boolean, icon: androidx.compose.ui.graphics.vector.ImageVector) {
    val tint = MaterialTheme.colorScheme.primary
    Row(
        modifier = Modifier
            .heightIn(min = 26.dp)
            .clip(CircleShape)
            .background(if (tinted) tint.copy(alpha = 0.1f) else Color.Transparent)
            .then(
                if (tinted) Modifier else Modifier.border(1.dp, MaterialTheme.colorScheme.outlineVariant, CircleShape),
            )
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (tinted) tint else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(14.dp),
        )
        Text(
            text = name,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = if (tinted) tint else MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 240.dp),
        )
    }
}

/** A text button in the row: blue, or grey for the quiet way out. */
@Composable
private fun RowTextButton(text: String, muted: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = if (muted) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary,
        maxLines = 1,
        modifier = Modifier
            .heightIn(min = 30.dp)
            .clip(RoundedCornerShape(6.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(vertical = 5.dp),
    )
}

/** A 1 dp capsule outline, dashed for a folder that does not exist yet. */
private fun Modifier.dashedCapsule(color: Color, dashed: Boolean): Modifier = drawBehind {
    if (color.alpha == 0f) return@drawBehind
    val stroke = 1.dp.toPx()
    val dash = if (dashed) PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 2.dp.toPx())) else null
    drawRoundRect(
        color = color,
        topLeft = Offset(stroke / 2, stroke / 2),
        size = Size(size.width - stroke, size.height - stroke),
        cornerRadius = CornerRadius(size.height / 2),
        style = Stroke(width = stroke, pathEffect = dash),
    )
}

// ── the tabs ─────────────────────────────────────────────────────────────────

/**
 * The underline tablist, the desktop's `StudyTabs`: the active tab in ink
 * with a short blue rule under it, the rest secondary. A count rides next to
 * 後續行動 (and 筆記) when non-zero. 筆記 and 會議背景, when the meeting has
 * them, sit behind 更多 ▾ after the four. The full spacing when it fits, a
 * tighter one when that fits, and a sideways-scrolling strip only as the last
 * resort (the largest text sizes).
 *
 * @param playingElsewhere the audio is running while 回放 is out of sight: a
 *   small pause at the end of the row, so it is never running with no way to
 *   stop it.
 */
@Composable
internal fun ResultTabBar(
    tabs: List<ResultTab>,
    selection: ResultTab,
    onSelect: (ResultTab) -> Unit,
    counts: Map<ResultTab, Int>,
    playingElsewhere: Boolean,
    onPause: () -> Unit,
) {
    val primary = tabs.filterNot { it.isSecondary }
    val secondary = tabs.filter { it.isSecondary }
    Column {
        Row(verticalAlignment = Alignment.Bottom) {
            PrimaryTabRow(primary, secondary, selection, onSelect, counts, Modifier.weight(1f))
            if (playingElsewhere) PauseElsewhereButton(onPause)
        }
        HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
    }
}

/** The scrolling row of primary tabs, with 更多 at its end for the secondary ones. */
@Composable
private fun PrimaryTabRow(
    primary: List<ResultTab>,
    secondary: List<ResultTab>,
    selection: ResultTab,
    onSelect: (ResultTab) -> Unit,
    counts: Map<ResultTab, Int>,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier) {
        val available = maxWidth
        Row(
            modifier = Modifier
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = if (available < COMPACT_BELOW) 16.dp else 20.dp),
            horizontalArrangement = Arrangement.spacedBy(if (available < COMPACT_BELOW) 14.dp else 22.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            primary.forEach { tab ->
                TabButton(
                    label = stringResource(tab.labelRes()),
                    active = tab == selection,
                    count = counts[tab] ?: 0,
                    onClick = { onSelect(tab) },
                )
            }
            if (secondary.isNotEmpty()) MoreTab(secondary, selection, onSelect)
        }
    }
}

/** The small pause at the end of the tab row while 回放 is out of sight. */
@Composable
private fun PauseElsewhereButton(onPause: () -> Unit) {
    val pause = stringResource(R.string.result_pause)
    Box(
        modifier = Modifier
            .padding(end = 8.dp)
            .size(width = 44.dp, height = 40.dp)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onPause)
            .semantics { contentDescription = pause },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .size(24.dp)
                .clip(CircleShape)
                .background(MaterialTheme.colorScheme.primary),
            contentAlignment = Alignment.Center,
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                repeat(2) {
                    Box(
                        Modifier
                            .size(width = 3.dp, height = 10.dp)
                            .background(MaterialTheme.colorScheme.onPrimary),
                    )
                }
            }
        }
    }
}

@Composable
private fun TabButton(label: String, active: Boolean, count: Int, onClick: () -> Unit) {
    // Intrinsic width, so the underline under it spans the label (the strip scrolls: no bounded width).
    Column(
        modifier = Modifier
            .width(IntrinsicSize.Max)
            .clickable(role = Role.Tab, onClick = onClick)
            .semantics { selected = active },
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(
            modifier = Modifier.padding(top = 6.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                ),
                color = if (active) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
            )
            if (count > 0) TabCount(count, active)
        }
        TabUnderline(active)
    }
}

/** The count next to a tab's label, tinted on the active tab. */
@Composable
private fun TabCount(count: Int, active: Boolean) {
    val tint = MaterialTheme.colorScheme.primary
    Box(
        modifier = Modifier
            .heightIn(min = 16.dp)
            .widthIn(min = 16.dp)
            .clip(CircleShape)
            .background(if (active) tint.copy(alpha = 0.1f) else MaterialTheme.colorScheme.surfaceVariant)
            .padding(horizontal = 5.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = count.toString(),
            style = ParleyTextStyles.caption2.copy(fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum"),
            color = if (active) tint else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun TabUnderline(active: Boolean) {
    Box(
        Modifier
            .fillMaxWidth()
            .height(2.dp)
            .clip(CircleShape)
            .background(if (active) MaterialTheme.colorScheme.primary else Color.Transparent),
    )
}

/**
 * 更多 ▾: the notes and the background. Once one of them is open the menu
 * wears its name (筆記 ▾) and the tab's underline, so the row still says
 * where the reader is.
 */
@Composable
private fun MoreTab(secondary: List<ResultTab>, selection: ResultTab, onSelect: (ResultTab) -> Unit) {
    // `parley://demo/result-more` opens it, since nothing can tap in a screenshot run.
    var open by remember { mutableStateOf(DemoMode.navigation.value?.result?.moreOpen == true) }
    val chosen = selection.takeIf { it in secondary }
    Box {
        Column(
            modifier = Modifier
                .width(IntrinsicSize.Max)
                .clickable(role = Role.DropdownList) { open = true }
                .semantics { selected = chosen != null },
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Row(
                modifier = Modifier.padding(top = 6.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = stringResource(chosen?.labelRes() ?: R.string.result_tab_more),
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontWeight = if (chosen != null) FontWeight.SemiBold else FontWeight.Normal,
                    ),
                    color = if (chosen != null) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                )
                Icon(
                    Icons.Default.KeyboardArrowDown,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(16.dp),
                )
            }
            TabUnderline(chosen != null)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            secondary.forEach { tab ->
                DropdownMenuItem(
                    text = { Text(stringResource(tab.labelRes())) },
                    leadingIcon = if (tab == selection) {
                        { Icon(Icons.Default.Check, contentDescription = null) }
                    } else {
                        null
                    },
                    onClick = {
                        open = false
                        onSelect(tab)
                    },
                )
            }
        }
    }
}

/**
 * Whether the system's animations are off — Settings › Accessibility ›
 * "Remove animations", which zeroes the animator duration scale. Android's
 * Reduce Motion.
 */
@Composable
internal fun rememberAnimationsRemoved(): Boolean {
    val context = LocalContext.current
    return remember(context) { animationsRemoved(context) }
}

private fun animationsRemoved(context: Context): Boolean =
    Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f

/** The row's wash, iOS `Theme.primary.opacity(0.12)` over `.easeOut(duration: 0.6)`. */
private const val WASH_ALPHA = 0.12f
private const val WASH_FADE_MS = 600

private val SUGGESTION_GAP = 12.dp
private val SUGGESTION_LINE_SPACING = 4.dp

/** Below this the tab strip takes the tighter spacing. */
private val COMPACT_BELOW = 360.dp
