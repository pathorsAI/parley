package com.pathors.parley.dictionary

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.pathors.parley.R
import com.pathors.parley.kit.Lexicon
import com.pathors.parley.kit.LexiconPair
import com.pathors.parley.kit.LexiconStore
import com.pathors.parley.kit.LexiconTerm
import com.pathors.parley.screenshot.DemoMode
import com.pathors.parley.ui.CardSlice
import com.pathors.parley.ui.SettingsActionRow
import com.pathors.parley.ui.SettingsCardSlice
import com.pathors.parley.ui.SettingsGroupFooter
import com.pathors.parley.ui.SettingsGroupHeader
import com.pathors.parley.ui.SettingsMetrics
import com.pathors.parley.ui.SettingsRow
import com.pathors.parley.ui.SearchField
import com.pathors.parley.ui.rememberContainer
import kotlinx.coroutines.delay

/**
 * The personal dictionary, made visible — iOS `PersonalDictionaryView`.
 *
 * A feature that changes what Parley listens for has to be a list someone can
 * read and a row they can delete. This is where a person edits it: adding a
 * correction outright ("Add correction"), a term, editing or removing either,
 * or clearing the lot. Signed in, the dictionary also syncs with the account
 * and a line at the top says when it last did.
 *
 * Opened full screen over the account sheet rather than as a route: the sheet
 * is not on the nav graph either (see `AccountSheet`), and a pushed page over
 * it is what iOS does from Settings. It wears Settings' look (iOS #788): the
 * page background, a small title, and each section a card of rows (see
 * `SettingsComponents.kt`), drawn a slice per lazy item. Android adds a search,
 * which iOS does not have — the list syncs from the desktop and can run to
 * hundreds of rows. Rows are edited or removed from their ⋮ menu rather than
 * by swiping, which Android lists like this do not do.
 *
 * Not here (iOS has them, Android does not yet): "Fix this word" from a
 * transcript, and the keyboard learning corrections from edits. Rows still
 * marked "Learning" can only arrive from an older file today, but the state is
 * drawn so the screen stays honest when the keyboard learns.
 */
@Composable
fun PersonalDictionaryScreen(onDismiss: () -> Unit) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        val container = rememberContainer()
        val stored by container.lexicon.lexicon.collectAsState()
        // A screenshot run shows the fixture's words, never what this phone holds.
        val lexicon = if (DemoMode.isActive) DemoMode.lexicon() else stored
        val status by container.dictionarySync.status.collectAsState()
        val active by container.dictionarySync.active.collectAsState()
        DictionaryContent(
            lexicon = lexicon,
            syncStatus = status.takeIf { active && it != DictionarySyncModel.Status.Idle },
            store = container.lexicon,
            onClear = {
                // Before the clear is written, so the sync it schedules carries
                // it out rather than reading an emptied file as a lost one.
                container.dictionarySync.noteCleared()
                container.lexicon.removeAll()
            },
            onDismiss = onDismiss,
        )
    }
}

/** What is being edited in a dialog, if anything. */
private sealed interface DictionaryEdit {
    /** A new correction (no [old]) or a change to an existing one. */
    data class Correction(val old: LexiconPair?) : DictionaryEdit
    data class Term(val old: LexiconTerm) : DictionaryEdit
    data object Clear : DictionaryEdit
}

@Composable
private fun DictionaryContent(
    lexicon: Lexicon,
    syncStatus: DictionarySyncModel.Status?,
    store: LexiconStore,
    onClear: () -> Unit,
    onDismiss: () -> Unit,
) {
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var edit by remember { mutableStateOf<DictionaryEdit?>(null) }
    val listing = DictionaryRules.filter(lexicon, if (searching) query else "")

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            DictionaryTopBar(
                searching = searching,
                canSearch = !lexicon.isEmpty,
                query = query,
                onQueryChange = { query = it },
                onSearch = { on ->
                    searching = on
                    if (!on) query = ""
                },
                onBack = onDismiss,
            )
        },
    ) { padding ->
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(
                top = padding.calculateTopPadding() + 8.dp,
                bottom = padding.calculateBottomPadding() + 32.dp,
            ),
        ) {
            syncStatus?.let { status ->
                item(key = "sync-status") {
                    // A quiet line above the cards, lined up with their text.
                    Box(
                        Modifier.padding(
                            start = SettingsMetrics.CardInset + SettingsMetrics.RowPadding,
                            end = SettingsMetrics.CardInset + SettingsMetrics.RowPadding,
                            bottom = 8.dp,
                        ),
                    ) {
                        SyncStatusLine(status)
                    }
                }
            }
            if (searching && query.isNotBlank()) {
                searchResults(listing, onEdit = { edit = it }, store = store)
            } else {
                dictionaryLists(listing, showClear = !lexicon.isEmpty, onEdit = { edit = it }, store = store)
            }
        }
    }

    EditDialogs(edit, store, onClear, onDone = { edit = null })
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DictionaryTopBar(
    searching: Boolean,
    canSearch: Boolean,
    query: String,
    onQueryChange: (String) -> Unit,
    onSearch: (Boolean) -> Unit,
    onBack: () -> Unit,
) {
    Column {
        TopAppBar(
            title = { Text(stringResource(R.string.dictionary_title)) },
            // The page's colour, not a bar of its own: the title sits on the page.
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = MaterialTheme.colorScheme.background,
                scrolledContainerColor = MaterialTheme.colorScheme.background,
            ),
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.action_back))
                }
            },
            actions = {
                if (!searching && canSearch) {
                    IconButton(onClick = { onSearch(true) }) {
                        Icon(Icons.Default.Search, stringResource(R.string.dictionary_search))
                    }
                }
            },
        )
        if (searching) {
            SearchField(
                query = query,
                onQueryChange = onQueryChange,
                hint = stringResource(R.string.dictionary_search_hint),
                onClose = { onSearch(false) },
            )
        }
    }
}

@Composable
private fun EditDialogs(edit: DictionaryEdit?, store: LexiconStore, onClear: () -> Unit, onDone: () -> Unit) {
    when (edit) {
        null -> Unit
        is DictionaryEdit.Correction -> CorrectionDialog(
            old = edit.old,
            onSave = { original, replacement ->
                val old = edit.old
                if (old == null) {
                    store.recordConfirmed(original, replacement)
                } else {
                    store.replacePair(old.original, original, replacement)
                }
                onDone()
            },
            onDismiss = onDone,
        )
        is DictionaryEdit.Term -> TermDialog(
            old = edit.old,
            onSave = { text ->
                store.replaceTerm(edit.old.text, text)
                onDone()
            },
            onDismiss = onDone,
        )
        DictionaryEdit.Clear -> ClearDialog(
            onConfirm = {
                onClear()
                onDone()
            },
            onDismiss = onDone,
        )
    }
}

// ── sections ─────────────────────────────────────────────────────────────────

/** The unfiltered page: both groups with their add rows, then "Clear the dictionary" on its own. */
private fun LazyListScope.dictionaryLists(
    listing: DictionaryRules.Listing,
    showClear: Boolean,
    onEdit: (DictionaryEdit) -> Unit,
    store: LexiconStore,
) {
    correctionsSection(listing.pairs, onEdit, store)
    termsSection(listing.terms, onEdit, store)
    if (showClear) {
        item(key = "clear") {
            // Alone in its card, so its red never sits beside the blue add rows.
            SettingsCardSlice(CardSlice.ONLY, Modifier.padding(top = SettingsMetrics.GroupSpacing)) {
                SettingsActionRow(
                    label = stringResource(R.string.dictionary_clear),
                    destructive = true,
                    onClick = { onEdit(DictionaryEdit.Clear) },
                )
            }
        }
    }
}

/**
 * 自動修正: "Add correction" first, then the corrections newest first, so one
 * just added sits where its author looks — or "None yet".
 */
private fun LazyListScope.correctionsSection(
    pairs: List<LexiconPair>,
    onEdit: (DictionaryEdit) -> Unit,
    store: LexiconStore,
) {
    item(key = "corrections-header") {
        SettingsGroupHeader(stringResource(R.string.dictionary_corrections_header), Modifier.padding(top = 8.dp))
    }
    item(key = "corrections-add") {
        // Something always follows it: the empty line or the corrections.
        SettingsCardSlice(CardSlice.FIRST) {
            SettingsRow(onClick = { onEdit(DictionaryEdit.Correction(null)) }) {
                Icon(
                    Icons.Default.Add,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(20.dp),
                )
                Text(
                    text = stringResource(R.string.dictionary_add_correction),
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.primary,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
    if (pairs.isEmpty()) {
        item(key = "corrections-empty") {
            SettingsCardSlice(CardSlice.LAST) { Muted(stringResource(R.string.dictionary_corrections_empty)) }
        }
    }
    pairRows(pairs, onEdit, store, afterFirst = true)
    item(key = "corrections-footer") { SettingsGroupFooter(stringResource(R.string.dictionary_corrections_footer)) }
}

/** 常用詞: the add field, then the terms newest first. */
private fun LazyListScope.termsSection(
    terms: List<LexiconTerm>,
    onEdit: (DictionaryEdit) -> Unit,
    store: LexiconStore,
) {
    item(key = "terms-header") {
        SettingsGroupHeader(
            stringResource(R.string.dictionary_terms_header),
            Modifier.padding(top = SettingsMetrics.GroupSpacing),
        )
    }
    item(key = "terms-add") {
        SettingsCardSlice(if (terms.isEmpty()) CardSlice.ONLY else CardSlice.FIRST) {
            AddTermRow(onAdd = store::addTerm)
        }
    }
    termRows(terms, onEdit, store, afterFirst = true)
    item(key = "terms-footer") { SettingsGroupFooter(stringResource(R.string.dictionary_terms_footer)) }
}

/** A search shows only the rows that match, both kinds, without the add rows. */
private fun LazyListScope.searchResults(
    listing: DictionaryRules.Listing,
    onEdit: (DictionaryEdit) -> Unit,
    store: LexiconStore,
) {
    if (listing.isEmpty) {
        item(key = "no-matches") {
            Text(
                text = stringResource(R.string.dictionary_no_matches),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(
                    horizontal = SettingsMetrics.CardInset + SettingsMetrics.RowPadding,
                    vertical = 8.dp,
                ),
            )
        }
        return
    }
    if (listing.pairs.isNotEmpty()) {
        item(key = "corrections-header") {
            SettingsGroupHeader(stringResource(R.string.dictionary_corrections_header), Modifier.padding(top = 8.dp))
        }
        pairRows(listing.pairs, onEdit, store, afterFirst = false)
    }
    if (listing.terms.isNotEmpty()) {
        item(key = "terms-header") {
            SettingsGroupHeader(
                stringResource(R.string.dictionary_terms_header),
                Modifier.padding(top = SettingsMetrics.GroupSpacing),
            )
        }
        termRows(listing.terms, onEdit, store, afterFirst = false)
    }
}

/**
 * The corrections as slices of a card. [afterFirst]: a row (the add row)
 * already opens the card, so none of these is its first.
 */
private fun LazyListScope.pairRows(
    pairs: List<LexiconPair>,
    onEdit: (DictionaryEdit) -> Unit,
    store: LexiconStore,
    afterFirst: Boolean,
) {
    itemsIndexed(pairs, key = { _, pair -> "p:${pair.original}" }) { index, pair ->
        SettingsCardSlice(sliceAt(index, pairs.size, afterFirst)) {
            CorrectionRow(pair, onEdit = { onEdit(DictionaryEdit.Correction(pair)) }, onDelete = {
                store.removePair(pair.original)
            })
        }
    }
}

private fun LazyListScope.termRows(
    terms: List<LexiconTerm>,
    onEdit: (DictionaryEdit) -> Unit,
    store: LexiconStore,
    afterFirst: Boolean,
) {
    itemsIndexed(terms, key = { _, term -> "t:${term.text}" }) { index, term ->
        SettingsCardSlice(sliceAt(index, terms.size, afterFirst)) {
            TermRow(term, onEdit = { onEdit(DictionaryEdit.Term(term)) }, onDelete = { store.removeTerm(term.text) })
        }
    }
}

/** Where row [index] of [count] sits in its card, when [afterFirst] another row opens it. */
private fun sliceAt(index: Int, count: Int, afterFirst: Boolean): CardSlice =
    if (afterFirst) {
        if (index == count - 1) CardSlice.LAST else CardSlice.MIDDLE
    } else {
        CardSlice.of(index, count)
    }

// ── rows ─────────────────────────────────────────────────────────────────────

/**
 * What was heard, an arrow, what was meant — and how many times it has been
 * confirmed. The count is the honest thing to show: it decides whether the row
 * is doing anything yet.
 */
@Composable
private fun CorrectionRow(pair: LexiconPair, onEdit: () -> Unit, onDelete: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = SettingsMetrics.RowMinHeight)
            .padding(start = SettingsMetrics.RowPadding, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = pair.original,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            // Capped rather than weighted: a weight here splits the spare
            // width with the replacement, which pushed the count and ⋮ inward
            // by a different amount on every row.
            modifier = Modifier.widthIn(max = 120.dp),
        )
        Icon(
            Icons.AutoMirrored.Filled.ArrowForward,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(14.dp),
        )
        Text(
            text = pair.replacement,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (pair.isConfirmed) {
            // A digit and a multiplication sign read the same in both languages.
            Text(
                text = "${pair.count}×",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            Text(
                text = stringResource(R.string.dictionary_learning),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.tertiary,
            )
        }
        RowMenu(label = pair.replacement, onEdit = onEdit, onDelete = onDelete)
    }
}

@Composable
private fun TermRow(term: LexiconTerm, onEdit: () -> Unit, onDelete: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = SettingsMetrics.RowMinHeight)
            .padding(start = SettingsMetrics.RowPadding, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(term.text, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
        RowMenu(label = term.text, onEdit = onEdit, onDelete = onDelete)
    }
}

/** Edit / Delete behind an overflow button — Android has no swipe-to-delete convention for lists like this. */
@Composable
private fun RowMenu(label: String, onEdit: () -> Unit, onDelete: () -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }) {
            Icon(
                Icons.Default.MoreVert,
                stringResource(R.string.dictionary_row_actions, label),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.dictionary_edit)) },
                onClick = {
                    open = false
                    onEdit()
                },
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.dictionary_delete), color = MaterialTheme.colorScheme.error) },
                onClick = {
                    open = false
                    onDelete()
                },
            )
        }
    }
}

/**
 * The add field as the card's first row: a borderless field (the card is the
 * box) and Add at the trailing edge.
 */
@Composable
private fun AddTermRow(onAdd: (String) -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    val submit = {
        if (text.isNotBlank()) {
            onAdd(text)
            text = ""
        }
    }
    val clear = Color.Transparent
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = SettingsMetrics.RowMinHeight)
            .padding(end = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TextField(
            value = text,
            onValueChange = { text = it },
            placeholder = { Text(stringResource(R.string.dictionary_add_term_hint)) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { submit() }),
            colors = TextFieldDefaults.colors(
                focusedContainerColor = clear,
                unfocusedContainerColor = clear,
                disabledContainerColor = clear,
                focusedIndicatorColor = clear,
                unfocusedIndicatorColor = clear,
                disabledIndicatorColor = clear,
            ),
            modifier = Modifier.weight(1f),
        )
        TextButton(onClick = submit, enabled = text.isNotBlank()) {
            Text(stringResource(R.string.dictionary_add), fontWeight = FontWeight.SemiBold)
        }
    }
}

// ── dialogs ──────────────────────────────────────────────────────────────────

/**
 * "Add correction" / "Edit correction" — iOS `LexiconCorrectionSheet` as a
 * dialog. Save stays off for any pair the dictionary would refuse, and the
 * footer says why when the reason is not obvious from two empty boxes.
 */
@Composable
private fun CorrectionDialog(old: LexiconPair?, onSave: (String, String) -> Unit, onDismiss: () -> Unit) {
    var original by rememberSaveable { mutableStateOf(old?.original.orEmpty()) }
    var replacement by rememberSaveable { mutableStateOf(old?.replacement.orEmpty()) }
    val problem = Lexicon.problem(original.trim(), replacement.trim())
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(stringResource(if (old == null) R.string.dictionary_add_correction else R.string.dictionary_edit_correction))
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                DialogField(original, { original = it }, R.string.dictionary_heard_as)
                DialogField(replacement, { replacement = it }, R.string.dictionary_should_be)
                Text(
                    text = stringResource(correctionFooter(problem)),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            TextButton(onClick = { onSave(original, replacement) }, enabled = problem == null) {
                Text(stringResource(R.string.dictionary_save))
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

@StringRes
private fun correctionFooter(problem: Lexicon.PairProblem?): Int = when (problem) {
    Lexicon.PairProblem.SINGLE_CHARACTER -> R.string.dictionary_problem_single
    Lexicon.PairProblem.GROWS -> R.string.dictionary_problem_grows
    else -> R.string.dictionary_correction_footer
}

@Composable
private fun TermDialog(old: LexiconTerm, onSave: (String) -> Unit, onDismiss: () -> Unit) {
    var text by rememberSaveable { mutableStateOf(old.text) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.dictionary_edit_term)) },
        text = { DialogField(text, { text = it }, R.string.dictionary_term) },
        confirmButton = {
            TextButton(onClick = { onSave(text) }, enabled = text.isNotBlank()) {
                Text(stringResource(R.string.dictionary_save))
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

@Composable
private fun ClearDialog(onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.dictionary_clear_title)) },
        text = { Text(stringResource(R.string.dictionary_clear_message)) },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(stringResource(R.string.dictionary_clear_confirm), color = MaterialTheme.colorScheme.error)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

@Composable
private fun DialogField(value: String, onChange: (String) -> Unit, @StringRes label: Int) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(stringResource(label)) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
        modifier = Modifier.fillMaxWidth(),
    )
}

// ── bits ─────────────────────────────────────────────────────────────────────

/**
 * 「已同步 · 剛剛」 — when the dictionary last synced, or that it could not.
 * Re-read every half minute so "just now" ages honestly.
 */
@Composable
private fun SyncStatusLine(status: DictionarySyncModel.Status) {
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(30_000)
            nowMs = System.currentTimeMillis()
        }
    }
    val text = when (status) {
        is DictionarySyncModel.Status.Synced ->
            stringResource(R.string.dictionary_sync_synced, agoText(status.atMs, nowMs))
        is DictionarySyncModel.Status.Failed -> status.lastSyncedMs?.let {
            stringResource(R.string.dictionary_sync_failed_last, agoText(it, nowMs))
        } ?: stringResource(R.string.dictionary_sync_failed)
        else -> stringResource(R.string.dictionary_sync_syncing)
    }
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = if (status is DictionarySyncModel.Status.Failed) {
            MaterialTheme.colorScheme.error
        } else {
            MaterialTheme.colorScheme.onSurfaceVariant
        },
    )
}

@Composable
private fun agoText(atMs: Long, nowMs: Long): String = when (val ago = DictionaryRules.ago(atMs, nowMs)) {
    DictionaryRules.Ago.JustNow -> stringResource(R.string.dictionary_ago_now)
    is DictionaryRules.Ago.Minutes -> stringResource(R.string.dictionary_ago_minutes, ago.n)
    is DictionaryRules.Ago.Hours -> stringResource(R.string.dictionary_ago_hours, ago.n)
    is DictionaryRules.Ago.Days -> stringResource(R.string.dictionary_ago_days, ago.n)
}

/** A quiet line as a card row — 「目前沒有」. */
@Composable
private fun Muted(text: String) {
    SettingsRow {
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
