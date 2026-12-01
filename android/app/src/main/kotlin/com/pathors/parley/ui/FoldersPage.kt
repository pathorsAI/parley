package com.pathors.parley.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.cloud.CloudFolder

// 資料夾's 查看全部 — iOS `LibraryView.allFolders`: every folder in the scope on
// a page of its own, as the overview's cards in a grid or as hairline-split
// rows (the top bar switches, remembered on the phone), with the same
// long-press either way, and a "+" for a new one.

/**
 * The every-folder page's top-bar actions: the layout switch, drawn as the
 * layout a tap switches to, and "+" for a new folder.
 */
@Composable
internal fun RowScope.FoldersPageActions(asList: Boolean, onToggleLayout: () -> Unit, onAdd: () -> Unit) {
    IconButton(onClick = onToggleLayout) {
        Icon(
            imageVector = if (asList) LibraryIcons.GridView else LibraryIcons.ListView,
            contentDescription = stringResource(
                if (asList) R.string.library_folders_show_icons else R.string.library_folders_show_list,
            ),
        )
    }
    IconButton(onClick = onAdd) {
        Icon(Icons.Default.Add, contentDescription = stringResource(R.string.library_folder_add))
    }
}

/**
 * Every folder in the scope, as cards or rows ([asList]). A tap opens the
 * folder; a long press is Rename, Color and Delete. A failed create or rename
 * is the library's own error dialog, which is up over this page as over any.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun FoldersPageBody(
    folders: List<CloudFolder>,
    countOf: (CloudFolder) -> Int,
    asList: Boolean,
    actions: FolderChipActions,
    loading: Boolean,
    onRefresh: () -> Unit,
    onOpen: (CloudFolder) -> Unit,
    modifier: Modifier = Modifier,
) {
    PullToRefreshBox(
        isRefreshing = loading,
        onRefresh = onRefresh,
        state = rememberPullToRefreshState(),
        modifier = modifier,
    ) {
        if (asList) {
            FolderRows(folders, countOf, actions, onOpen)
        } else {
            FolderGrid(folders, countOf, actions, onOpen)
        }
    }
}

/** The overview's cards, two to a row. */
@Composable
private fun FolderGrid(
    folders: List<CloudFolder>,
    countOf: (CloudFolder) -> Int,
    actions: FolderChipActions,
    onOpen: (CloudFolder) -> Unit,
) {
    LazyVerticalGrid(
        columns = GridCells.Fixed(2),
        contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 8.dp, bottom = 32.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier.fillMaxSize(),
    ) {
        items(folders, key = { "folder-grid-" + it.id }) { folder ->
            Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxWidth()) {
                FolderCard(
                    name = folder.name,
                    count = countOf(folder),
                    onOpen = { onOpen(folder) },
                    menu = actions.menuFor(folder),
                )
            }
        }
    }
}

/** The list layout: one hairline-split row per folder. */
@Composable
private fun FolderRows(
    folders: List<CloudFolder>,
    countOf: (CloudFolder) -> Int,
    actions: FolderChipActions,
    onOpen: (CloudFolder) -> Unit,
) {
    LazyColumn(
        contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 4.dp, bottom = 32.dp),
        modifier = Modifier.fillMaxSize(),
    ) {
        itemsIndexed(folders, key = { _, folder -> "folder-row-" + folder.id }) { index, folder ->
            Column {
                if (index > 0) {
                    HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
                }
                FolderListRow(
                    folder = folder,
                    count = countOf(folder),
                    menu = actions.menuFor(folder),
                    onOpen = { onOpen(folder) },
                )
            }
        }
    }
}

/**
 * One folder as a row: a folder glyph in the folder's colour (a neutral grey
 * when it has none), the name, how many recordings, and a chevron.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun FolderListRow(folder: CloudFolder, count: Int, menu: FolderMenuActions, onOpen: () -> Unit) {
    var menuOpen by remember { mutableStateOf(false) }
    val actionsLabel = stringResource(R.string.library_folder_actions)
    val dark = folderColorsDark()
    Box {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .combinedClickable(
                    role = Role.Button,
                    onLongClickLabel = actionsLabel,
                    onLongClick = { menuOpen = true },
                    onClick = onOpen,
                )
                .padding(vertical = 14.dp),
        ) {
            Icon(
                imageVector = LibraryIcons.Folder,
                contentDescription = null,
                tint = menu.color?.dot(dark) ?: MaterialTheme.colorScheme.outline,
                modifier = Modifier.size(22.dp),
            )
            Spacer(Modifier.width(12.dp))
            Text(
                text = folder.name,
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = pluralStringResource(R.plurals.library_folder_card_count, count, count),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
            )
            Spacer(Modifier.width(4.dp))
            Icon(
                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.outline,
                modifier = Modifier.size(20.dp),
            )
        }
        FolderActionsMenu(expanded = menuOpen, onDismiss = { menuOpen = false }, actions = menu)
    }
}
