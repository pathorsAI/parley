package com.pathors.parley.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.pathors.parley.R
import com.pathors.parley.kit.Announcement
import com.pathors.parley.kit.FeatureGuideEntry
import com.pathors.parley.kit.GettingStartedState
import com.pathors.parley.kit.GettingStartedStep
import com.pathors.parley.kit.ReleaseNotesBundle
import com.pathors.parley.onboarding.AnnouncementStore
import com.pathors.parley.ui.theme.ParleyTheme
import com.pathors.parley.ui.theme.ThemePreference

/**
 * Settings › What's New — iOS `ReleaseNotesView`: two tabs over the shared
 * `announcements/` folder.
 *
 * - **What's New** lists every note this build has shipped, newest first,
 *   each with the steps of the features it links to as "How to".
 * - **Feature guide** lists the features in their order, each with a check
 *   when its getting-started item is done on this phone.
 *
 * It opens on the guide for two weeks after a fresh install and on the list
 * after that ([ReleaseNotesBundle.defaultTab]). Rows, hairlines and
 * whitespace, no cards — it is reading, not settings. Screenshots and videos
 * the entries carry are not drawn: the app has no image loader, and the copy
 * is complete without them.
 */
@Composable
internal fun ReleaseNotesPage(onBack: () -> Unit) {
    val container = rememberContainer()
    val notes by produceState<AnnouncementStore.ReleaseNotes?>(initialValue = null, container) {
        value = container.announcements.releaseNotes()
    }
    val checklist by container.gettingStarted.state.collectAsState()
    val language = stringResource(R.string.whats_new_copy_language)

    Column(Modifier.fillMaxWidth()) {
        SettingsSubPageTopBar(title = stringResource(R.string.release_notes_title), onBack = onBack)
        notes?.let { ReleaseNotesContent(it.bundle, it.initialTab, checklist, language) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ReleaseNotesContent(
    bundle: ReleaseNotesBundle,
    initialTab: ReleaseNotesBundle.Tab,
    checklist: GettingStartedState?,
    language: String,
) {
    var tab by rememberSaveable { mutableStateOf(initialTab) }
    val tabs = ReleaseNotesBundle.Tab.entries

    PrimaryTabRow(selectedTabIndex = tabs.indexOf(tab), containerColor = MaterialTheme.colorScheme.background) {
        tabs.forEach { each ->
            Tab(
                selected = each == tab,
                onClick = { tab = each },
                text = { Text(stringResource(labelOf(each))) },
            )
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(bottom = 32.dp),
    ) {
        when (tab) {
            ReleaseNotesBundle.Tab.UPDATES -> UpdatesList(bundle.updates, language)
            ReleaseNotesBundle.Tab.GUIDE -> GuideList(bundle.guide, checklist, language)
        }
    }
}

private fun labelOf(tab: ReleaseNotesBundle.Tab): Int = when (tab) {
    ReleaseNotesBundle.Tab.UPDATES -> R.string.release_notes_tab_updates
    ReleaseNotesBundle.Tab.GUIDE -> R.string.release_notes_tab_guide
}

// ── What's New ───────────────────────────────────────────────────────────────

@Composable
private fun UpdatesList(updates: List<ReleaseNotesBundle.Update>, language: String) {
    val shown = updates.mapNotNull { update -> update.note.copyFor(language)?.let { update to it } }
    if (shown.isEmpty()) {
        EmptyLine(stringResource(R.string.release_notes_empty_updates))
        return
    }
    shown.forEachIndexed { index, (update, copy) ->
        if (index > 0) Hairline()
        UpdateEntry(copy, update.howTo, language)
    }
}

@Composable
private fun UpdateEntry(copy: Announcement.Copy, howTo: List<FeatureGuideEntry>, language: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = PageInset, vertical = 20.dp),
    ) {
        SmallLine(copy.badge)
        EntryTitle(copy.title, Modifier.padding(top = 4.dp))
        Body(copy.body, Modifier.padding(top = 6.dp))
        if (copy.also.isNotBlank()) {
            Text(
                text = copy.also,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 8.dp),
            )
        }
        val steps = howTo.mapNotNull { it.copyFor(language) }
        if (steps.isNotEmpty()) {
            Text(
                text = stringResource(R.string.release_notes_how_to),
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                modifier = Modifier
                    .padding(top = 16.dp)
                    .semantics { heading() },
            )
            steps.forEach { feature ->
                Text(
                    text = feature.title,
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                    modifier = Modifier.padding(top = 10.dp),
                )
                NumberedSteps(feature.steps, Modifier.padding(top = 4.dp))
            }
        }
    }
}

// ── Feature guide ────────────────────────────────────────────────────────────

@Composable
private fun GuideList(guide: List<FeatureGuideEntry>, checklist: GettingStartedState?, language: String) {
    val shown = guide.mapNotNull { feature -> feature.copyFor(language)?.let { feature to it } }
    if (shown.isEmpty()) {
        EmptyLine(stringResource(R.string.release_notes_empty_guide))
        return
    }
    shown.forEachIndexed { index, (feature, copy) ->
        if (index > 0) Hairline()
        val step = GettingStartedStep.entries.firstOrNull { it.featureId == feature.id }
        GuideEntry(copy, done = step != null && checklist?.get(step) == true)
    }
}

@Composable
private fun GuideEntry(copy: FeatureGuideEntry.Copy, done: Boolean) {
    val doneLabel = stringResource(R.string.getting_started_done)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = PageInset, vertical = 20.dp),
    ) {
        copy.area?.takeIf { it.isNotBlank() }?.let { SmallLine(it) }
        Row(
            modifier = Modifier
                .padding(top = 4.dp)
                .semantics(mergeDescendants = true) { if (done) stateDescription = doneLabel },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            EntryTitle(copy.title, Modifier.weight(1f, fill = false))
            if (done) {
                Icon(
                    imageVector = Icons.Filled.CheckCircle,
                    contentDescription = null,
                    tint = ParleyTheme.colors.success,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        Body(copy.body, Modifier.padding(top = 6.dp))
        NumberedSteps(copy.steps, Modifier.padding(top = 12.dp))
    }
}

// ── pieces ───────────────────────────────────────────────────────────────────

@Composable
private fun SmallLine(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun EntryTitle(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
        color = MaterialTheme.colorScheme.onSurface,
        modifier = modifier.semantics { heading() },
    )
}

@Composable
private fun Body(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = modifier,
    )
}

/** "1." "2." in a column of their own, so a wrapped step lines up under its text. */
@Composable
private fun NumberedSteps(steps: List<String>, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        steps.forEachIndexed { index, step ->
            Row {
                Text(
                    text = "${index + 1}.",
                    style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.width(24.dp),
                )
                Text(
                    text = step,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
        }
    }
}

@Composable
private fun Hairline() {
    HorizontalDivider(
        modifier = Modifier.padding(horizontal = PageInset),
        thickness = 0.5.dp,
        color = MaterialTheme.colorScheme.outlineVariant,
    )
}

@Composable
private fun EmptyLine(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = PageInset, vertical = 24.dp),
    )
}

/** Same inset as the What's New sheet's text. */
private val PageInset = 24.dp

// ── previews ─────────────────────────────────────────────────────────────────

private val previewFeature = FeatureGuideEntry(
    id = "record-a-meeting",
    order = 10,
    copy = mapOf(
        Announcement.ENGLISH to FeatureGuideEntry.Copy(
            area = "Recording",
            title = "Record a meeting",
            body = "Tap record when the meeting starts and Parley transcribes as it listens.",
            steps = listOf("Open Parley and tap Record.", "Talk as usual.", "Tap Stop when you are done."),
        ),
    ),
)

private val previewBundle = ReleaseNotesBundle(
    updates = listOf(
        ReleaseNotesBundle.Update(
            note = Announcement(
                id = "2026-12-preview",
                ships = Announcement.Ships(android = "1.30"),
                copy = mapOf(
                    Announcement.ENGLISH to Announcement.Copy(
                        badge = "New",
                        title = "Every update, in Settings",
                        body = "Settings now has What's New, next to a Feature guide.",
                        also = "After an update only the newest note pops up, once.",
                        button = "Got it",
                    ),
                ),
            ),
            howTo = listOf(previewFeature),
        ),
    ),
    guide = listOf(previewFeature),
)

@Preview(name = "What's New", showBackground = true, widthDp = 360)
@Composable
private fun ReleaseNotesUpdatesPreview() {
    ParleyTheme(preference = ThemePreference.LIGHT) {
        Surface {
            Column {
                ReleaseNotesContent(previewBundle, ReleaseNotesBundle.Tab.UPDATES, null, Announcement.ENGLISH)
            }
        }
    }
}

@Preview(name = "Feature guide", showBackground = true, widthDp = 360)
@Composable
private fun ReleaseNotesGuidePreview() {
    ParleyTheme(preference = ThemePreference.LIGHT) {
        Surface {
            Column {
                ReleaseNotesContent(
                    previewBundle,
                    ReleaseNotesBundle.Tab.GUIDE,
                    GettingStartedState(recorded = true),
                    Announcement.ENGLISH,
                )
            }
        }
    }
}
