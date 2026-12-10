package com.pathors.parley.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pathors.parley.BuildConfig
import com.pathors.parley.R
import com.pathors.parley.auth.CustomTabsLauncher
import com.pathors.parley.cloud.CloudOrg
import com.pathors.parley.cloud.CloudUser
import com.pathors.parley.cloud.HostedQuota
import com.pathors.parley.dictionary.PersonalDictionaryScreen
import com.pathors.parley.feedback.FeedbackSettings
import com.pathors.parley.library.FolderDirectory
import com.pathors.parley.library.SaveDestination
import com.pathors.parley.playback.AudioStorageRows
import com.pathors.parley.study.StudySettings
import com.pathors.parley.ui.theme.ParleyTextStyles
import com.pathors.parley.ui.theme.ParleyTheme
import com.pathors.parley.ui.theme.ThemePreference
import com.pathors.parley.ui.theme.rememberThemePreference
import com.pathors.parley.ui.theme.rememberThemePreferenceStore
import java.util.Locale
import kotlinx.coroutines.launch

/**
 * Where [AccountSheet] opens: its main page, the Account page, Connect AI, or
 * the personal dictionary over it.
 */
enum class SettingsStartPage { MAIN, ACCOUNT, CONNECT_AI, DICTIONARY }

/** The sheet's second pages; null is its main page. */
private enum class SheetPage { ACCOUNT, CONNECT_AI, WHATS_NEW }

private val SettingsStartPage.sheetPage: SheetPage?
    get() = when (this) {
        SettingsStartPage.ACCOUNT -> SheetPage.ACCOUNT
        SettingsStartPage.CONNECT_AI -> SheetPage.CONNECT_AI
        SettingsStartPage.MAIN, SettingsStartPage.DICTIONARY -> null
    }

/**
 * Settings — the Android half of iOS #788's grouped Settings, as a sheet.
 *
 * ## Layout
 *
 * Cards of rows on the page background (see `SettingsComponents.kt`), in the
 * order people come looking:
 *
 * 1. **The account row** — avatar, name, the email and the organization (or
 *    how many). It opens the **Account page** inside this sheet: who this is,
 *    the organizations with each role, this period's usage, and Sign out / Delete account.
 *    None of that is adjusted, only looked at now and then, so it no longer
 *    takes the top of the sheet.
 * 2. **錄音** — where a recording is saved, whether it is analysed on its
 *    own, whether its audio stays on the phone (and Remove all), and whether
 *    everything has synced, with Retry while something waits.
 * 3. **一般** — the personal dictionary, Connect AI (signed in), appearance,
 *    language.
 * 4. **支援** — What's New (release notes and the feature guide, see
 *    `ReleaseNotesPage`), Report a problem, the crash-report switch, Re-run onboarding,
 *    the desktop app, the privacy policy, the version.
 *
 * Colour follows the designer's rule: actions are `primary`; red is only
 * Sign out / Delete account on the Account page and inside confirmations;
 * the one orange is the sync row's icon while something waits.
 *
 * ## Why this is still a bottom sheet
 *
 * iOS pushes a page; this stays the summoned-and-dismissed surface that *is*
 * the Android grammar for a settings pane reached from an avatar button, and it
 * is opened from `HomeScreen`'s top bar and from the `parley://demo/settings…`
 * cues `HomeScreen` watches. The Account page is a second page of the same
 * sheet (a back arrow, and system back returns to the main page) rather than a
 * route, and so is Connect AI. It opens fully expanded and scrolls its own
 * content — at the largest font scales a half-height sheet would show the email
 * address and nothing else.
 *
 * Usage comes from `GET /me/usage`, the same numbers the relay enforces. Sync
 * reads only on-device state, so it stays readable while offline; that is exactly
 * when someone needs to see that a finished recording is queued rather than lost.
 *
 * Account deletion lives on the Account page because Google Play requires an
 * in-app deletion route for any app that offers account creation. It mirrors
 * iOS: a destructive row that only arms a confirmation dialog, and a second,
 * separately-labelled destructive tap inside that dialog to go through with it.
 * One stray tap can never delete an account.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AccountSheet(
    viewModel: HomeViewModel,
    onDismiss: () -> Unit,
    /** "Re-run onboarding". The library closes this and the wizard covers it. */
    onRerunOnboarding: () -> Unit,
    /** Where it opens — [SettingsStartPage.MAIN] except for the demo's screenshot routes. */
    startPage: SettingsStartPage = SettingsStartPage.MAIN,
) {
    val account by viewModel.account.collectAsState()
    val library by viewModel.state.collectAsState()
    val destination by viewModel.saveDestination.collectAsState()
    // Fully expanded, never half: there is more here than a half-height sheet can
    // show, and a settings pane that opens mid-scroll reads as broken.
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var confirmingDelete by remember { mutableStateOf(false) }
    var showingDictionary by remember(startPage) { mutableStateOf(startPage == SettingsStartPage.DICTIONARY) }
    var page by remember(startPage) { mutableStateOf(startPage.sheetPage) }
    // Signing out or deleting leaves nothing for the Account page — or for
    // Connect AI, which is the account's library — to show. What's New is
    // about the app, not the account, and stays.
    val shownPage = page.takeIf { it == SheetPage.WHATS_NEW || account.user != null }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        // The page's own colour, so the sheet reads as the page the cards sit
        // on rather than as a surface of a different grey.
        containerColor = MaterialTheme.colorScheme.background,
        // Expanded, this sheet is as tall as the screen, so it is the first one
        // in the app that can reach the status bar — without this the drag handle
        // is drawn behind the clock.
        contentWindowInsets = { WindowInsets.systemBars.only(WindowInsetsSides.Vertical) },
    ) {
        // The Account page and Connect AI are this sheet's second pages: back
        // returns to the first instead of closing the sheet.
        BackHandler(enabled = shownPage != null) { page = null }

        val user = account.user
        if (shownPage == SheetPage.ACCOUNT && user != null) {
            AccountPage(
                user = user,
                account = account,
                orgs = library.orgs,
                onBack = { page = null },
                onSignOut = {
                    viewModel.signOut()
                    onDismiss()
                },
                onArmDelete = {
                    viewModel.clearDeleteAccountError()
                    confirmingDelete = true
                },
            )
        } else if (shownPage == SheetPage.CONNECT_AI) {
            ConnectAiPage(onBack = { page = null })
        } else if (shownPage == SheetPage.WHATS_NEW) {
            ReleaseNotesPage(onBack = { page = null })
        } else {
            MainPage(
                model = MainPageModel(account, library.orgs, destination, library.pending.size, library.uploading),
                actions = MainPageActions(
                    onOpenAccount = { page = SheetPage.ACCOUNT },
                    onRefreshAccount = viewModel::loadAccount,
                    onSelectDestination = viewModel::setSaveDestination,
                    onRetrySync = viewModel::uploadNow,
                    onOpenDictionary = { showingDictionary = true },
                // The account's whole library over the cloud MCP, so only
                // with an account (#810).
                    onOpenConnectAi = if (user != null) { { page = SheetPage.CONNECT_AI } } else { null },
                    onReport = onDismiss,
                    onRerunOnboarding = onRerunOnboarding,
                    onOpenWhatsNew = { page = SheetPage.WHATS_NEW },
                ),
            )
        }
    }

    if (showingDictionary) {
        PersonalDictionaryScreen(onDismiss = { showingDictionary = false })
    }

    if (confirmingDelete) {
        DeleteAccountDialog(
            onConfirm = {
                confirmingDelete = false
                viewModel.deleteAccount()
            },
            onDismiss = { confirmingDelete = false },
        )
    }
}

// ── the main page ────────────────────────────────────────────────────────────

@Composable
private fun MainPage(
    model: MainPageModel,
    actions: MainPageActions,
) {
    val (account, orgs, destination, pending, uploading) = model
    val (onOpenAccount, onRefreshAccount, onSelectDestination, onRetrySync, onOpenDictionary, onOpenConnectAi, onReport, onRerunOnboarding, onOpenWhatsNew) = actions
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(bottom = 32.dp),
        verticalArrangement = Arrangement.spacedBy(SettingsMetrics.GroupSpacing),
    ) {
        Text(
            text = stringResource(R.string.settings_title),
            style = MaterialTheme.typography.titleLarge,
            modifier = Modifier.padding(horizontal = SettingsMetrics.CardInset),
        )

        AccountGroup(account, orgs, onOpen = onOpenAccount, onRefresh = onRefreshAccount)

        RecordingsGroup(
            destination = destination,
            orgs = orgs,
            targets = account.directory,
            onSelectDestination = onSelectDestination,
            pending = pending,
            uploading = uploading,
            onRetrySync = onRetrySync,
        )

        GeneralGroup(onOpenDictionary, onOpenConnectAi)

        SupportGroup(onReport = onReport, onRerunOnboarding = onRerunOnboarding, onOpenWhatsNew = onOpenWhatsNew)
    }
}

private data class MainPageModel(
    val account: HomeViewModel.AccountState,
    val orgs: List<CloudOrg>,
    val destination: SaveDestination,
    val pending: Int,
    val uploading: Boolean,
)

private data class MainPageActions(
    val onOpenAccount: () -> Unit,
    val onRefreshAccount: () -> Unit,
    val onSelectDestination: (SaveDestination) -> Unit,
    val onRetrySync: () -> Unit,
    val onOpenDictionary: () -> Unit,
    val onOpenConnectAi: (() -> Unit)?,
    val onReport: () -> Unit,
    val onRerunOnboarding: () -> Unit,
    val onOpenWhatsNew: () -> Unit,
)

/**
 * Who is signed in, as one row that opens the Account page — or, while that
 * is not known, why not.
 *
 * When `GET /me` did not come back — offline, or the server is not answering —
 * the session is kept (see `AuthManager.isSignedIn`), so this says so and offers
 * Refresh rather than anything that implies the account is gone.
 */
@Composable
private fun AccountGroup(
    account: HomeViewModel.AccountState,
    orgs: List<CloudOrg>,
    onOpen: () -> Unit,
    onRefresh: () -> Unit,
) {
    val user = account.user
    when {
        account.loading -> SettingsGroup {
            SettingsRow {
                Text(
                    text = stringResource(R.string.account_loading),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        account.failed -> SettingsGroup {
            SettingsRow {
                Text(
                    text = stringResource(R.string.account_load_failed),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = onRefresh) {
                    Text(stringResource(R.string.action_refresh))
                }
            }
        }

        // Not asked yet: the frame before the sheet's first load starts.
        user == null -> Unit

        else -> SettingsGroup {
            SettingsRow(onClick = onOpen) {
                AccountAvatar(user)
                Column(Modifier.weight(1f)) {
                    Text(
                        text = user.displayName,
                        style = ParleyTextStyles.bodyEmphasized,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = accountSubtitle(user, orgs),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Icon(
                    imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/**
 * The email, and the organization — or how many, when there are several —
 * enough to tell two accounts apart without opening the page. The separator
 * is verbatim, as everywhere else two names are joined.
 */
@Composable
private fun accountSubtitle(user: CloudUser, orgs: List<CloudOrg>): String = when (orgs.size) {
    0 -> user.email
    1 -> "${user.email} · ${orgs[0].name}"
    else -> "${user.email} · " + pluralStringResource(R.plurals.account_org_count, orgs.size, orgs.size)
}

/** The name when the account has one, the email otherwise — iOS `user.name ?? user.email`. */
private val CloudUser.displayName: String
    get() = name?.takeIf { it.isNotBlank() } ?: email

/**
 * The initial on a quiet fill — a list's way of standing an avatar in for a
 * photo. Decorative: the name next to it says the same thing to TalkBack.
 */
@Composable
private fun AccountAvatar(user: CloudUser) {
    Box(
        modifier = Modifier
            .size(40.dp)
            .clip(CircleShape)
            .background(MaterialTheme.colorScheme.surfaceVariant),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = user.displayName.take(1).uppercase(),
            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.clearAndSetSemantics { },
        )
    }
}

// ── 錄音 ──────────────────────────────────────────────────────────────────────

/**
 * Where a finished recording goes, whether it is analysed on its own, whether
 * its audio stays here, and whether it has got to the cloud yet — one
 * question, so one card.
 */
@Composable
private fun RecordingsGroup(
    destination: SaveDestination,
    orgs: List<CloudOrg>,
    targets: FolderDirectory,
    onSelectDestination: (SaveDestination) -> Unit,
    pending: Int,
    uploading: Boolean,
    onRetrySync: () -> Unit,
) {
    SettingsGroup(header = stringResource(R.string.settings_group_recordings)) {
        SaveLocationRow(destination, orgs, targets, onSelectDestination)
        SettingsDivider()
        AnalysisRow()
        SettingsDivider()
        AudioStorageRows()
        SettingsDivider()
        SyncRow(pending = pending, uploading = uploading, onRetry = onRetrySync)
    }
}

/**
 * "Default save location": the personal library or one of its folders, or an
 * organization or one of its folders — the iOS Settings picker, the same four
 * shapes. Picking an organization still saves to the personal library and
 * shares a copy (see [SaveDestination]).
 *
 * A menu rather than a list of radio rows: an account with twenty customers
 * has twenty-odd options, and a card that grew by twenty rows to show one
 * setting would bury everything below it.
 */
@Composable
private fun SaveLocationRow(
    destination: SaveDestination,
    orgs: List<CloudOrg>,
    targets: FolderDirectory,
    onSelect: (SaveDestination) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    val personal = stringResource(R.string.library_scope_personal)

    SettingsMenuRow(
        label = stringResource(R.string.account_save_location_title),
        value = saveDestinationLabel(destination, orgs, targets),
        expanded = open,
        onExpandedChange = { open = it },
    ) {
        fun pick(choice: SaveDestination) {
            open = false
            onSelect(choice)
        }
        SaveLocationItem(personal, LibraryIcons.Folder, destination == SaveDestination.PERSONAL_ROOT) {
            pick(SaveDestination.PERSONAL_ROOT)
        }
        targets.personalFolders.forEach { folder ->
            val choice = SaveDestination(folderId = folder.id)
            SaveLocationItem(
                title = stringResource(R.string.account_save_location_personal_folder, folder.name),
                icon = LibraryIcons.Folder,
                selected = destination == choice,
                indented = true,
            ) { pick(choice) }
        }
        orgs.forEach { org ->
            val root = SaveDestination(orgId = org.id)
            SaveLocationItem(org.name, LibraryIcons.Group, destination == root) { pick(root) }
            targets.orgFolders[org.id].orEmpty().forEach { folder ->
                val choice = SaveDestination(orgId = org.id, folderId = folder.id)
                SaveLocationItem(
                    // Verbatim, as on iOS: two names and a separator, nothing
                    // for a translator to say.
                    title = "${org.name} · ${folder.name}",
                    icon = LibraryIcons.Folder,
                    selected = destination == choice,
                    indented = true,
                ) { pick(choice) }
            }
        }
    }
}

@Composable
private fun SaveLocationItem(
    title: String,
    icon: ImageVector,
    selected: Boolean,
    indented: Boolean = false,
    onClick: () -> Unit,
) {
    DropdownMenuItem(
        text = { Text(title, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        leadingIcon = {
            Icon(
                imageVector = icon,
                contentDescription = null,
                modifier = Modifier
                    .padding(start = if (indented) 16.dp else 0.dp)
                    .size(20.dp),
            )
        },
        trailingIcon = {
            if (selected) {
                Icon(Icons.Default.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
            }
        },
        onClick = onClick,
        modifier = Modifier.semantics { this.selected = selected },
    )
}

/**
 * The setting as a line of text. A folder or an organization that is not in
 * the loaded lists — still loading, or deleted elsewhere — degrades to its
 * parent's name rather than to an id, the same fallback iOS's
 * `SaveDestination.label` makes.
 */
@Composable
private fun saveDestinationLabel(
    destination: SaveDestination,
    orgs: List<CloudOrg>,
    targets: FolderDirectory,
): String {
    val orgId = destination.orgId
    if (orgId != null) {
        val orgName = orgs.firstOrNull { it.id == orgId }?.name
            ?: stringResource(R.string.account_save_location_org)
        val folder = targets.orgFolders[orgId].orEmpty().firstOrNull { it.id == destination.folderId }
        return if (folder != null) "$orgName · ${folder.name}" else orgName
    }
    val folder = targets.personalFolders.firstOrNull { it.id == destination.folderId }
    return if (folder != null) {
        stringResource(R.string.account_save_location_personal_folder, folder.name)
    } else {
        stringResource(R.string.library_scope_personal)
    }
}

/**
 * "Analyze recordings automatically" — the desktop's `autoStudyAnalysis`
 * setting. On by default: opening a recording that has not been analysed
 * writes its report with the hosted model. Off leaves it unanalysed until
 * somebody asks from the recording's analysis menu.
 */
@Composable
private fun AnalysisRow() {
    val settings = rememberContainer().studySettings
    val scope = rememberCoroutineScope()
    val auto by settings.autoAnalysis.collectAsState(initial = StudySettings.DEFAULT_AUTO_ANALYSIS)

    SettingsSwitchRow(
        label = stringResource(R.string.account_auto_study),
        caption = stringResource(R.string.account_auto_study_footnote),
        checked = auto,
        onCheckedChange = { on -> scope.launch { settings.setAutoAnalysis(on) } },
    )
}

/**
 * The last row of 錄音: whether every finished recording has reached the
 * cloud. While some wait, it says how many and why they are safe, and offers
 * the retry; only the icon is orange — one mark that something needs
 * attention, while the retry is the app's tint like every other action here.
 *
 * The library shows the queue too, but only while it is non-empty — so the one
 * question this answers, "is everything safely uploaded?", had no other place
 * that could say yes. Reads on-device state only, which is why it keeps
 * working offline.
 */
@Composable
private fun SyncRow(pending: Int, uploading: Boolean, onRetry: () -> Unit) {
    if (pending > 0) {
        val retryLabel = stringResource(R.string.account_sync_retry)
        SettingsRow {
            Icon(
                imageVector = SettingsIcons.CloudUpload,
                contentDescription = null,
                tint = ParleyTheme.colors.warning,
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                SettingsLabel(pluralStringResource(R.plurals.account_sync_pending, pending, pending))
                Text(
                    text = stringResource(R.string.account_sync_caption),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (uploading) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            } else {
                TextButton(
                    onClick = onRetry,
                    // "Retry" on screen, the whole sentence for TalkBack.
                    modifier = Modifier.semantics { contentDescription = retryLabel },
                ) {
                    Text(stringResource(R.string.account_sync_retry_short))
                }
            }
        }
    } else {
        SettingsValueRow(
            label = stringResource(R.string.account_sync_title),
            value = stringResource(R.string.account_sync_done),
        )
    }
}

// ── 一般 ──────────────────────────────────────────────────────────────────────

/**
 * The app itself: the personal dictionary, Connect AI (when signed in), how it
 * looks, what language it speaks.
 */
@Composable
private fun GeneralGroup(onOpenDictionary: () -> Unit, onOpenConnectAi: (() -> Unit)?) {
    SettingsGroup(header = stringResource(R.string.settings_group_general)) {
        // A setting of the account rather than of the library: it syncs with
        // it, and it changes what every recording is transcribed with.
        SettingsNavRow(label = stringResource(R.string.dictionary_title), onClick = onOpenDictionary)
        SettingsDivider()
        // The whole library to an AI over the cloud MCP — iOS's row, in the
        // same place: after the dictionary (iOS: Saved info), before Appearance.
        if (onOpenConnectAi != null) {
            SettingsNavRow(label = stringResource(R.string.settings_connect_ai), onClick = onOpenConnectAi)
            SettingsDivider()
        }
        AppearanceRow()
        SettingsDivider()
        LanguageRow()
    }
}

/**
 * Light, dark, or whatever the phone is doing. The app reads a stored
 * preference, and this is the only place to set it — iOS offers the same three,
 * and someone who keeps their phone on auto but wants one app dark has nowhere
 * else to say so.
 */
@Composable
private fun AppearanceRow() {
    val store = rememberThemePreferenceStore()
    val current = rememberThemePreference()
    val scope = rememberCoroutineScope()
    var open by remember { mutableStateOf(false) }

    SettingsMenuRow(
        label = stringResource(R.string.account_appearance),
        value = stringResource(appearanceLabel(current)),
        expanded = open,
        onExpandedChange = { open = it },
    ) {
        ThemePreference.entries.forEach { preference ->
            val selected = preference == current
            DropdownMenuItem(
                text = { Text(stringResource(appearanceLabel(preference))) },
                trailingIcon = {
                    if (selected) {
                        Icon(Icons.Default.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
                    }
                },
                onClick = {
                    open = false
                    scope.launch { store.set(preference) }
                },
                modifier = Modifier.semantics { this.selected = selected },
            )
        }
    }
}

@StringRes
private fun appearanceLabel(preference: ThemePreference): Int = when (preference) {
    ThemePreference.SYSTEM -> R.string.account_appearance_system
    ThemePreference.LIGHT -> R.string.account_appearance_light
    ThemePreference.DARK -> R.string.account_appearance_dark
}

/**
 * Which language the app is speaking, and the way to the one place that can
 * change it. Android owns per-app language from 13 on (the manifest's
 * `localeConfig` is what makes Parley appear in that list), and a second switch
 * in here could only take effect on the next launch anyway — the same call iOS
 * `SettingsView` makes. The arrow says the row leaves the app.
 */
@Composable
private fun LanguageRow() {
    val context = LocalContext.current
    val locale = LocalConfiguration.current.locales[0]

    SettingsRow(onClick = { openLanguageSettings(context) }) {
        SettingsLabel(stringResource(R.string.account_language), Modifier.weight(1f))
        // The language named in itself — 中文, not "Chinese" — because the
        // person reading it is reading it in that language.
        SettingsValue(locale.getDisplayName(locale).replaceFirstChar { it.titlecase(locale) })
        Icon(
            imageVector = SettingsIcons.OpenInNew,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(18.dp),
        )
    }
}

/**
 * Android 13+ has a per-app language screen; everything older only has the app's
 * own details page, which is at least where the system language lives two taps
 * away. Either can be missing on an odd OEM build, hence the fallthrough.
 */
internal fun openLanguageSettings(context: Context) {
    val target = Uri.fromParts("package", context.packageName, null)
    val candidates = buildList {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            add(Intent(Settings.ACTION_APP_LOCALE_SETTINGS, target))
        }
        add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, target))
    }
    for (intent in candidates) {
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

// ── 支援 ──────────────────────────────────────────────────────────────────────

/**
 * Help, and the facts about the app.
 *
 * "Report a problem" replaced the old "Support & feedback" web link, which sent
 * somebody off to write an email — and nobody did: 1.13 broke transcription
 * for almost every new Android user for ten days without one report. The sheet
 * it opens attaches the version, the device and the recent errors on its own.
 * The crash switch is on by default (spec §6), and its caption says exactly
 * what a crash report contains — the whole of what makes a default-on report
 * acceptable.
 *
 * The privacy policy is here because Play rejects an app that does not link to
 * one from inside itself; the version because a bug report that cannot name a
 * build is one nobody can act on — with the build number, which is what
 * identifies an artifact on Play.
 */
@Composable
private fun SupportGroup(
    /**
     * Closes this sheet as the report sheet opens: stacked, the report's
     * "Sent" would land behind a full-height sheet where nobody sees it, and
     * the person is done here anyway.
     */
    onReport: () -> Unit,
    onRerunOnboarding: () -> Unit,
    /** Settings › What's New: every release's notes and the feature guide. */
    onOpenWhatsNew: () -> Unit,
) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val feedback = rememberContainer().feedback
    val autoSend by feedback.autoSendCrashes.collectAsState(initial = FeedbackSettings.DEFAULT_AUTO_SEND_CRASHES)

    SettingsGroup(header = stringResource(R.string.settings_group_support)) {
        SettingsNavRow(label = stringResource(R.string.release_notes_title), onClick = onOpenWhatsNew)
        SettingsDivider()
        SettingsActionRow(stringResource(R.string.feedback_report_problem)) {
            feedback.openReport()
            onReport()
        }
        SettingsDivider()
        SettingsSwitchRow(
            label = stringResource(R.string.feedback_auto_crash),
            caption = stringResource(R.string.feedback_auto_crash_footnote),
            checked = autoSend,
            onCheckedChange = feedback::setAutoSendCrashes,
        )
        SettingsDivider()
        // The whole first-run wizard again, from the welcome — the desktop's
        // "Re-run onboarding", iOS's too. It ends where the first run did, so
        // "Try the sample" lands on a fresh getting-started lap. The confirming
        // buzz iOS gives it.
        SettingsActionRow(stringResource(R.string.onboarding_rerun)) {
            haptics.performHapticFeedback(HapticFeedbackType.Confirm)
            onRerunOnboarding()
        }
        SettingsDivider()
        SettingsActionRow(stringResource(R.string.link_desktop)) {
            CustomTabsLauncher.launch(context, ParleyLinks.WEBSITE)
        }
        SettingsDivider()
        SettingsActionRow(stringResource(R.string.link_privacy_policy)) {
            CustomTabsLauncher.launch(context, ParleyLinks.PRIVACY)
        }
        SettingsDivider()
        SettingsValueRow(
            label = stringResource(R.string.account_version_label),
            value = stringResource(
                R.string.account_version_value,
                BuildConfig.VERSION_NAME,
                BuildConfig.VERSION_CODE,
            ),
        )
    }
}

// ── the Account page ─────────────────────────────────────────────────────────

/**
 * Settings › Account: who this is, the organizations and the role in each,
 * this period's usage, and the two ways out. None of it is adjusted; it is
 * looked at now and then.
 */
@Composable
private fun AccountPage(
    user: CloudUser,
    account: HomeViewModel.AccountState,
    orgs: List<CloudOrg>,
    onBack: () -> Unit,
    onSignOut: () -> Unit,
    onArmDelete: () -> Unit,
) {
    SettingsSubPage(title = stringResource(R.string.account_title), onBack = onBack) {
        // Who this is, on the page itself rather than in a card: it is the
        // page's subject, not a setting. Its leading edge is the cards'.
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = SettingsMetrics.CardInset),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AccountAvatar(user)
            Column(Modifier.weight(1f)) {
                Text(
                    text = user.displayName,
                    style = ParleyTextStyles.bodyEmphasized,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = user.email,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // The library's own `GET /orgs/mine` list (the scope switcher's),
        // so the two can never disagree.
        if (orgs.isNotEmpty()) {
            SettingsGroup(header = stringResource(R.string.account_orgs_title)) {
                orgs.forEachIndexed { index, org ->
                    if (index > 0) SettingsDivider()
                    OrgMembershipRow(org)
                }
            }
        }

        account.quota?.let { quota -> UsageGroup(quota) }

        SettingsGroup {
            SettingsActionRow(
                label = stringResource(R.string.account_sign_out),
                destructive = true,
                onClick = onSignOut,
            )
            SettingsDivider()
            DeleteAccountRows(account, onArm = onArmDelete)
        }
    }
}

/** One organization and this account's role in it. */
@Composable
private fun OrgMembershipRow(org: CloudOrg) {
    SettingsRow {
        Icon(
            imageVector = LibraryIcons.Group,
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            text = org.name,
            style = MaterialTheme.typography.bodyLarge,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        SettingsValue(stringResource(orgRoleLabel(org.role)))
    }
}

/**
 * What the plan has left, as two bars, with the plan and the reset date under
 * the card.
 *
 * A bar answers "am I about to run out" at a glance where "24 min of 600 min"
 * took arithmetic, and turns red once the relay would start refusing — the
 * same threshold, not a softer warning shade, because past it transcription
 * stops.
 */
@Composable
private fun UsageGroup(quota: HostedQuota) {
    val plan = quota.plan?.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.account_plan, it) }
    val reset = quota.periodResetTs?.let { stringResource(R.string.account_period_reset, formatDate(it)) }
    // Verbatim separator, as in the account row's subtitle.
    val footer = listOfNotNull(plan, reset).joinToString(" · ").takeIf { it.isNotEmpty() }

    SettingsGroup(header = stringResource(R.string.account_usage_title), footer = footer) {
        QuotaBar(
            label = stringResource(R.string.account_usage_transcription),
            used = (quota.sttSecondsUsed ?: 0.0) / SECONDS_PER_HOUR,
            limit = quota.sttSecondsLimit?.let { it / SECONDS_PER_HOUR },
            unit = stringResource(R.string.account_usage_unit_hours),
        )
        SettingsDivider()
        QuotaBar(
            label = stringResource(R.string.account_usage_credits),
            used = quota.llmCreditsUsed ?: 0.0,
            limit = quota.llmCreditsLimit,
            unit = stringResource(R.string.account_usage_unit_credits),
        )
    }
}

/**
 * One metered resource. An unmetered plan gets the number without a bar — a
 * track that can never fill would be a progress indicator for a thing that has
 * no progress.
 */
@Composable
private fun QuotaBar(label: String, used: Double, limit: Double?, unit: String) {
    val bounded = limit?.takeIf { it > 0.0 }
    val over = bounded != null && used >= bounded

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = SettingsMetrics.RowPadding, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            Text(
                text = label,
                style = ParleyTextStyles.bodyEmphasized,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = if (bounded != null) {
                    stringResource(
                        R.string.account_usage_amount,
                        formatQuotaAmount(used),
                        formatQuotaLimit(bounded),
                        unit,
                    )
                } else {
                    stringResource(
                        R.string.account_usage_amount_unlimited,
                        formatQuotaAmount(used),
                        unit,
                    )
                },
                style = MaterialTheme.typography.bodySmall,
                color = if (over) {
                    MaterialTheme.colorScheme.error
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
        }
        if (bounded != null) {
            LinearProgressIndicator(
                progress = { (used / bounded).toFloat().coerceIn(0f, 1f) },
                modifier = Modifier.fillMaxWidth(),
                color = if (over) {
                    MaterialTheme.colorScheme.error
                } else {
                    MaterialTheme.colorScheme.primary
                },
                trackColor = MaterialTheme.colorScheme.surfaceVariant,
            )
        }
    }
}

/**
 * The first step of deletion: a destructive row that only arms the
 * confirmation dialog, plus whatever the last attempt failed with. Shown only
 * on the Account page, which only exists once `me()` has confirmed who is
 * signed in — the same condition as iOS.
 */
@Composable
private fun DeleteAccountRows(account: HomeViewModel.AccountState, onArm: () -> Unit) {
    SettingsActionRow(
        label = stringResource(
            if (account.deleting) {
                R.string.account_delete_in_progress
            } else {
                R.string.account_delete
            }
        ),
        destructive = true,
        enabled = !account.deleting,
        onClick = onArm,
    )

    account.deleteError?.let { error ->
        SettingsDivider()
        SettingsRow {
            Text(
                text = stringResource(deleteErrorMessage(error)),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@StringRes
private fun deleteErrorMessage(error: DeleteAccountError): Int = when (error) {
    DeleteAccountError.OWNS_ORGANIZATIONS -> R.string.account_delete_error_owns_organizations
    DeleteAccountError.FAILED -> R.string.account_delete_error_failed
}

/**
 * The second step. Its body spells out exactly what is destroyed — the account,
 * every synced recording and its audio, permanently — rather than asking "are you
 * sure?", and the confirm button repeats the action instead of saying "OK", so
 * the destructive tap is never ambiguous.
 */
@Composable
private fun DeleteAccountDialog(onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.account_delete_confirm_title)) },
        text = { Text(stringResource(R.string.account_delete_confirm_body)) },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(
                    text = stringResource(R.string.account_delete_confirm_action),
                    color = MaterialTheme.colorScheme.error,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.action_cancel))
            }
        },
    )
}

/** `24.3`, matching the one decimal iOS shows for the same number. */
private fun formatQuotaAmount(value: Double): String =
    String.format(Locale.getDefault(), "%.1f", value.coerceAtLeast(0.0))

/** Limits are whole numbers on every plan we sell, so they lose the decimal. */
private fun formatQuotaLimit(value: Double): String =
    String.format(Locale.getDefault(), "%.0f", value)

private const val SECONDS_PER_HOUR = 3600.0
