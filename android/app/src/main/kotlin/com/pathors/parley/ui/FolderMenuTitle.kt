package com.pathors.parley.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.cloud.CloudFolder
import com.pathors.parley.library.FolderColor
import com.pathors.parley.library.FolderFilter

/**
 * The recordings list's title as its folder switch — iOS `FolderMenuTitle`:
 * the page's name and a chevron, and under it a short menu — 全部錄音 and
 * 未歸檔, then every folder in a list of its own height that scrolls, then
 * New folder. Every folder carries the same round mark, in its colour or in
 * the uncoloured grey, so the list reads as one kind of thing.
 *
 * It replaced the chip row (#808): with 20–40 folders a sideways row of chips
 * could not be read by sliding along it, and this stays one line however many
 * folders there are.
 */
@Composable
internal fun FolderMenuTitle(
    title: String,
    folders: List<CloudFolder>,
    /** The page showing now. */
    current: FolderFilter,
    /** Each folder's colour mark, by folder id. */
    colors: Map<String, FolderColor>,
    onSelect: (FolderFilter) -> Unit,
    onNewFolder: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var open by remember { mutableStateOf(false) }
    val chevronTurn by animateFloatAsState(
        targetValue = if (open) 180f else 0f,
        animationSpec = tween(durationMillis = 200),
        label = "folder-menu-chevron",
    )
    val hint = stringResource(R.string.library_folder_menu_hint)
    Box(modifier) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(onClickLabel = hint, role = Role.DropdownList) { open = true }
                .semantics { heading() }
                .padding(horizontal = 4.dp, vertical = 6.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Spacer(Modifier.width(4.dp))
            Icon(
                Icons.Default.KeyboardArrowDown,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .size(20.dp)
                    .graphicsLayer { rotationZ = chevronTurn },
            )
        }
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            modifier = Modifier.width(FolderMenuWidth),
        ) {
            FolderMenuContent(
                folders = folders,
                current = current,
                colors = colors,
                choose = { page ->
                    open = false
                    onSelect(page)
                },
                newFolder = {
                    open = false
                    onNewFolder()
                },
            )
        }
    }
}

/**
 * The menu itself. Composed only while it is open, so the folder list's
 * scroll position is worked out afresh on each opening: on the folder
 * showing, wherever it is in the list.
 *
 * 未歸檔 only once there is a folder: a library with none has only All
 * (`LibraryFolders.reconcile`), and "Unfiled" with nothing to be filed into
 * would read as the library having lost something.
 */
@Composable
private fun FolderMenuContent(
    folders: List<CloudFolder>,
    current: FolderFilter,
    colors: Map<String, FolderColor>,
    choose: (FolderFilter) -> Unit,
    newFolder: () -> Unit,
) {
    val secondary = MaterialTheme.colorScheme.onSurfaceVariant
    FolderMenuRow(
        label = stringResource(R.string.library_all_recordings),
        selected = current == FolderFilter.All,
        onClick = { choose(FolderFilter.All) },
    ) {
        Icon(LibraryIcons.AllRecordings, contentDescription = null, tint = secondary, modifier = Modifier.size(20.dp))
    }
    if (folders.isNotEmpty()) {
        FolderMenuRow(
            label = stringResource(R.string.library_folder_unfiled),
            selected = current == FolderFilter.Unfiled,
            onClick = { choose(FolderFilter.Unfiled) },
        ) {
            Icon(LibraryIcons.Unfiled, contentDescription = null, tint = secondary, modifier = Modifier.size(20.dp))
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        val currentIndex = folders.indexOfFirst { current == FolderFilter.Folder(it.id) }
        // Three rows above it, so the current folder opens near the middle of
        // the six and a half rows rather than at their top edge. (A plain
        // scrolling column, not a LazyColumn: the menu measures its content's
        // intrinsic width, which a lazy list cannot answer.)
        val rowPx = with(LocalDensity.current) { FolderMenuRowHeight.roundToPx() }
        val scroll = rememberScrollState(initial = (currentIndex - 3).coerceAtLeast(0) * rowPx)
        Column(
            Modifier
                .fillMaxWidth()
                // Six and a half rows at most: the half row says there is more below.
                .height(FolderMenuRowHeight * folders.size.toFloat().coerceAtMost(FolderMenuMaxRows))
                .verticalScroll(scroll),
        ) {
            folders.forEach { folder ->
                val dot = colors[folder.id]?.dot(folderColorsDark()) ?: MaterialTheme.colorScheme.outlineVariant
                FolderMenuRow(
                    label = folder.name,
                    selected = current == FolderFilter.Folder(folder.id),
                    onClick = { choose(FolderFilter.Folder(folder.id)) },
                ) {
                    Box(
                        Modifier
                            .size(12.dp)
                            .background(dot, CircleShape)
                            .clearAndSetSemantics {},
                    )
                }
            }
        }
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
    val primary = MaterialTheme.colorScheme.primary
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .height(FolderMenuRowHeight)
            .clickable(role = Role.Button, onClick = newFolder)
            .padding(horizontal = 14.dp),
    ) {
        Spacer(Modifier.width(CheckSlotWidth + 10.dp))
        Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
            Icon(LibraryIcons.NewFolder, contentDescription = null, tint = primary, modifier = Modifier.size(20.dp))
        }
        Spacer(Modifier.width(10.dp))
        Text(
            text = stringResource(R.string.library_folder_new),
            style = MaterialTheme.typography.bodyLarge,
            color = primary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** One page in the menu: a checkmark slot, its [icon], its name on one line. */
@Composable
private fun FolderMenuRow(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    icon: @Composable () -> Unit,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .height(FolderMenuRowHeight)
            .semantics { this.selected = selected }
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp),
    ) {
        Icon(
            Icons.Default.Check,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier
                .size(CheckSlotWidth)
                .alpha(if (selected) 1f else 0f),
        )
        Spacer(Modifier.width(10.dp))
        Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) { icon() }
        Spacer(Modifier.width(10.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private val FolderMenuWidth = 260.dp
private val FolderMenuRowHeight = 48.dp
private const val FolderMenuMaxRows = 6.5f
private val CheckSlotWidth = 16.dp
