package com.pathors.parley.ui

import android.content.Context
import android.text.format.DateUtils
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.pathors.parley.R
import com.pathors.parley.cloud.RecordingMeta
import com.pathors.parley.cloud.TranscriptSegmentDto
import com.pathors.parley.cloud.toKitSegment
import com.pathors.parley.filing.FilingPhase
import com.pathors.parley.feedback.FeedbackTrigger
import com.pathors.parley.kit.ActionOwners
import com.pathors.parley.kit.ArtifactDisplay
import com.pathors.parley.kit.BriefSections
import com.pathors.parley.kit.MeetingContextParts
import com.pathors.parley.kit.SpeakerLabel
import com.pathors.parley.kit.StudyArtifact
import com.pathors.parley.kit.TranscriptAnchor
import com.pathors.parley.kit.TranscriptSearch
import com.pathors.parley.kit.TranscriptSegment
import com.pathors.parley.playback.PlaybackBar
import com.pathors.parley.playback.PlaybackBarActions
import com.pathors.parley.playback.PlaybackController
import com.pathors.parley.playback.PlaybackPhase
import com.pathors.parley.playback.PlaybackState
import com.pathors.parley.playback.rateLabel
import com.pathors.parley.screenshot.DemoMode
import com.pathors.parley.study.RecordingStudy
import com.pathors.parley.ui.theme.ParleyTextStyles
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * A synced recording's result page — iOS `RecordingDetailView` since #781,
 * the desktop's report on a phone: the name (with its pencil) and where it is
 * filed on top, then four fixed tabs — **總結** (the brief, in numbered
 * sections), **後續行動** (the action items by owner, and the brief's next
 * steps), **評分** (the delivery report, computed from the transcript) and
 * **回放** (the player and the transcript) — with 筆記 and 會議背景 behind
 * 更多 ▾ when the meeting has them. The top bar carries 連接 AI (the hand-off
 * to the user's own AI) and the `⋯` menu.
 *
 * On a personal recording the analysis is the study pipeline's
 * (`study/StudyPass`): whatever the desktop or another phone already wrote,
 * and what this phone generates when nothing has been yet. On the sample and
 * an organization's recording it is whatever the recording carries.
 *
 * Every timestamp on every tab is a way into 回放: it switches tabs, sends the
 * audio there, scrolls the turn to the upper third and lights it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RecordingDetailScreen(
    recordingId: String,
    orgId: String? = null,
    openFor: OpenFor = OpenFor.READ,
    onBack: () -> Unit,
    /** "Start your first real meeting" at the end of the guided lap. */
    onStartMeeting: () -> Unit = {},
) {
    val container = rememberContainer()
    val context = LocalContext.current
    val viewModel: RecordingDetailViewModel = viewModel(
        factory = RecordingDetailViewModel.factory(container, recordingId, orgId, context),
        key = "$recordingId@${orgId.orEmpty()}",
    )
    val state by viewModel.state.collectAsState()
    val study by viewModel.study.collectAsState()
    val studyKnown by viewModel.studyKnown.collectAsState()
    val retranscribe by viewModel.retranscribe.collectAsState()
    val filing by viewModel.filing.collectAsState()
    val delete by viewModel.delete.collectAsState()
    val playback by viewModel.playbackState.collectAsState()

    // The folder picker, while it is up. `parley://demo/movetofolder` opens it
    // over the demo transcript — a review frame for the picker, as on iOS.
    var choosingFolder by remember { mutableStateOf(false) }
    DemoFolderPickerRequest(metaLoaded = state.meta != null, onOpen = { choosingFolder = true })

    // Whether the search field is up. Held here because the toolbar summons it.
    var searching by remember { mutableStateOf(false) }

    // Which tab is up: chosen once, when the recording first loads (see
    // [initialTab]), and the reader's after that — a reload never flips it.
    // Chosen only once the study for THIS visit is known: before that an
    // unanalysed recording would lock onto 回放 although the study is about to
    // run. Until then the tab shown is provisional.
    var chosenTab by rememberSaveable { mutableStateOf<ResultTab?>(null) }
    val tab = chosenTab ?: provisionalTab(state, study)
    LaunchedEffect(tab, studyKnown) {
        if (chosenTab == null && tab != null && studyKnown) chosenTab = tab
        // Search belongs to the transcript; leaving 回放 closes the field.
        if (tab != ResultTab.REPLAY) searching = false
    }

    // What the screen renders, and therefore what "copy the transcript" means
    // here: the tentative tail a live session leaves behind never reaches this
    // screen, so it must not reach the clipboard either.
    // Remembered on the meta: the filter walks the whole transcript, and this
    // body recomposes far more often than the meta changes.
    val loadedMeta = state.meta
    val readable = remember(loadedMeta) { loadedMeta?.segments?.filter { it.isFinal }.orEmpty() }
    val openPicker = {
        viewModel.refreshDirectory()
        choosingFolder = true
    }
    // The filing row's "Choose another folder…" asked of the card's cues (the
    // guide, the `adjust` route): the page's one folder picker.
    val filingCard = viewModel.filingCard
    val choosingCard = filingCard?.takeIf { it.cues.choosing.collectAsState().value }
    LaunchedEffect(choosingCard) {
        choosingCard?.let {
            it.closePicker()
            openPicker()
        }
    }
    val menu = rememberDetailMenu(viewModel, state.meta, readable)
    DemoShareMenuRequest(metaLoaded = state.meta != null, onOpen = { menu.open = true })

    // Moved into an organization, or deleted: the recording is not in this
    // library any more, so the page it was read from is where to go back to.
    val leave = rememberUpdatedState(onBack)
    LaunchedEffect(filing.movedTo) { if (filing.movedTo != null) leave.value() }
    LaunchedEffect(delete.deleted) { if (delete.deleted) leave.value() }

    OpenIntentEffect(
        openFor = openFor,
        metaLoaded = state.meta != null,
        canShare = readable.isNotEmpty(),
        menu = menu,
        openPicker = openPicker,
    )

    // The guide bar's "Open the transcript": a request the pages carry out,
    // counted so the same request twice is still two.
    var lapJump by rememberSaveable { mutableIntStateOf(0) }

    // 回放's rename prompt: the speaker key being renamed, and the draft.
    var renaming by remember { mutableStateOf<TranscriptSegmentDto?>(null) }
    DemoRenameRequest(readable.firstOrNull()) { renaming = it }

    val shownTab = tab ?: ResultTab.REPLAY
    Scaffold(
        bottomBar = {
            RecordingGuide(
                viewModel = viewModel,
                guided = LocalLapRecording.current,
                menu = menu,
                onChooseFolder = openPicker,
                onOpenTranscript = { lapJump++ },
                onStartMeeting = onStartMeeting,
            )
        },
        topBar = {
            DetailTopBar(onBack = onBack) {
                DetailToolbarActions(
                    menu = menu,
                    // Only on 回放: what it searches is the transcript.
                    showsSearch = shownTab == ResultTab.REPLAY,
                    onToggleSearch = { searching = !searching },
                    copy = rememberTabCopy(shownTab, state, readable),
                    download = DownloadItem.of(viewModel, orgId, playback),
                )
            }
        },
    ) { padding ->
        DetailContent(
            viewModel = viewModel,
            state = state,
            orgId = orgId,
            pages = PageControl(
                tab = shownTab,
                onTabChange = { chosenTab = it },
                searching = searching,
                onCloseSearch = { searching = false },
                lapJump = lapJump,
            ),
            header = HeaderHooks(openPicker = openPicker, onRenameSpeaker = { renaming = it }),
            generate = menu::shareToAI,
            padding = padding,
        )
    }

    DetailDialogs(
        viewModel = viewModel,
        retranscribe = retranscribe,
        filing = filing,
        delete = delete,
        choosingFolder = choosingFolder,
        onDismissPicker = { choosingFolder = false },
    )

    renaming?.let { segment ->
        val meta = state.meta
        if (meta != null) {
            SpeakerRenameDialog(
                meta = meta,
                segment = segment,
                onDismiss = { renaming = null },
                onSave = { key, name ->
                    renaming = null
                    viewModel.renameSpeaker(key, name, speakerStrings(context))
                },
            )
        }
    }
}

/**
 * The tab to show before the reader has one: none until the recording has
 * loaded, then whatever [initialTab] makes of what the meta already holds.
 * Provisional — [RecordingDetailScreen] fixes it once the study for this visit
 * is known.
 */
private fun provisionalTab(state: RecordingDetailViewModel.UiState, study: RecordingStudy?): ResultTab? =
    state.meta?.let {
        initialTab(
            // A recording the study is about to analyse opens on 總結, where
            // the chip and the sections say what is coming.
            hasAnalysis = state.hasAnalysis || study?.progress?.active == true,
            forced = demoTab(),
        )
    }

/** The tab a screenshot route opens on, if it names one. */
private fun demoTab(): ResultTab? {
    val navigation = DemoMode.navigation.value ?: return null
    navigation.result?.let { result ->
        return when (result.page) {
            DemoMode.ResultPage.SUMMARY -> ResultTab.SUMMARY
            DemoMode.ResultPage.ACTIONS -> ResultTab.ACTIONS
            DemoMode.ResultPage.DELIVERY -> ResultTab.DELIVERY
            DemoMode.ResultPage.REPLAY -> ResultTab.REPLAY
            DemoMode.ResultPage.NOTES -> ResultTab.NOTES
            DemoMode.ResultPage.CONTEXT -> ResultTab.CONTEXT
        }
    }
    return when (navigation.screen) {
        DemoMode.Screen.TRANSCRIPT -> ResultTab.REPLAY
        DemoMode.Screen.REPORT -> ResultTab.SUMMARY
        else -> null
    }
}

/**
 * `parley://demo/result-rename` over a loaded recording opens 回放's rename
 * prompt on the first speaker, once per request — nothing can tap in a
 * screenshot run.
 */
@Composable
private fun DemoRenameRequest(first: TranscriptSegmentDto?, onOpen: (TranscriptSegmentDto) -> Unit) {
    val demoNavigation by DemoMode.navigation.collectAsState()
    var handled by remember { mutableLongStateOf(-1L) }
    LaunchedEffect(demoNavigation, first) {
        val request = demoNavigation ?: return@LaunchedEffect
        val segment = first ?: return@LaunchedEffect
        if (request.result?.renaming == true && request.serial != handled) {
            handled = request.serial
            // A beat for the page to settle, as iOS waits.
            delay(INTENT_DELAY_MS)
            onOpen(segment)
        }
    }
}

/**
 * What the checklist opened this screen for, acted on once the transcript is
 * up (iOS `handleIntent`): the Share-to-AI hand-off, or the folder picker.
 * Saveable, so a rotation does not do it twice.
 *
 * @param canShare whether there is a transcript to hand off yet.
 */
@Composable
private fun OpenIntentEffect(
    openFor: OpenFor,
    metaLoaded: Boolean,
    canShare: Boolean,
    menu: DetailMenu,
    openPicker: () -> Unit,
) {
    var intentHandled by rememberSaveable { mutableStateOf(openFor == OpenFor.READ) }
    LaunchedEffect(metaLoaded) {
        if (intentHandled || !metaLoaded) return@LaunchedEffect
        intentHandled = true
        // A beat for the push to settle, as iOS waits: a sheet thrown up
        // mid-transition reads as the screen glitching rather than as an answer.
        delay(INTENT_DELAY_MS)
        when {
            openFor == OpenFor.SHARE && canShare -> menu.shareToAI()
            openFor == OpenFor.FILE && menu.canFile -> openPicker()
        }
    }
}

/** The transcript as "copy" and "share" hand it on: speaker-labelled final segments. */
private fun plainTranscriptOf(
    context: Context,
    meta: RecordingMeta?,
    readable: List<TranscriptSegmentDto>,
): String {
    if (meta == null) return ""
    return TranscriptClipboard.storedTranscript(readable) { segment ->
        speakerLabel(context, segment, meta.speakerName(segment))
    }
}

/**
 * The guided lap's bar at the bottom of the page — see [GuideBar] — wired to
 * this page: the filing row, the transcript, the hand-off, the checklist.
 * Drawn only on the lap's recording, once it has loaded, and only while the
 * checklist is live ([com.pathors.parley.kit.GuidedLap.isVisible]).
 *
 * @param guided the route's `guided` argument ([LocalLapRecording]).
 */
@Composable
private fun RecordingGuide(
    viewModel: RecordingDetailViewModel,
    guided: Boolean,
    menu: DetailMenu,
    onChooseFolder: () -> Unit,
    onOpenTranscript: () -> Unit,
    onStartMeeting: () -> Unit,
) {
    val container = rememberContainer()
    val context = LocalContext.current
    val state by viewModel.state.collectAsState()
    val lap by viewModel.lap.collectAsState()
    val lastFiling by viewModel.lastFiling.collectAsState()
    val offer = viewModel.filingCard?.state?.collectAsState()?.value
    val hasSuggestion = offer != null && offer.phase == FilingPhase.OFFERING && offer.hasSomethingToOffer
    val current = lap
    val visible = state.meta != null && current != null &&
        current.lap.isVisible(current.checklist, viewModel.isLapRecording(guided))
    val removed = remember(context) { guideAnimationsRemoved(context) }
    val actions = remember(viewModel, menu, container) {
        GuideBarActions(
            showSuggestion = {
                if (viewModel.filingCard?.state?.value?.hasSomethingToOffer == true) {
                    viewModel.washFilingCard()
                } else {
                    onChooseFolder()
                }
            },
            openTranscript = onOpenTranscript,
            share = menu::shareToAI,
            copy = menu::copyWithPrompt,
            notNow = container.gettingStarted::dismiss,
            finish = GuideFinishActions(
                startMeeting = onStartMeeting,
                close = viewModel::closeLap,
                claimCelebration = { container.lapCelebrations.claim(viewModel.recordingId) },
            ),
        )
    }
    AnimatedVisibility(
        visible = visible,
        enter = if (removed) EnterTransition.None else slideInVertically { it } + fadeIn(),
        exit = if (removed) ExitTransition.None else slideOutVertically { it } + fadeOut(),
    ) {
        val shown = current ?: return@AnimatedVisibility
        GuideBar(
            state = GuideBarState(
                display = shown.display,
                questions = remember(viewModel) { viewModel.lapQuestions(context) },
                filedFolder = lastFiling?.folder ?: viewModel.currentFolderName(),
                renamed = lastFiling?.renamed == true,
                hasSuggestion = hasSuggestion,
            ),
            actions = actions,
        )
    }
}

/**
 * `parley://demo/movetofolder` over a loaded recording calls [onOpen] — once
 * per request: the meta changes when the demo recording is moved, and that
 * must not bring the picker straight back.
 */
@Composable
private fun DemoFolderPickerRequest(metaLoaded: Boolean, onOpen: () -> Unit) {
    val demoNavigation by DemoMode.navigation.collectAsState()
    var handledDemoRequest by remember { mutableLongStateOf(-1L) }
    LaunchedEffect(demoNavigation, metaLoaded) {
        val request = demoNavigation ?: return@LaunchedEffect
        if (LibraryRules.opensDemoPicker(request, metaLoaded, handledDemoRequest)) {
            handledDemoRequest = request.serial
            onOpen()
        }
    }
}

/**
 * Where the recording is filed, in a line: the folder, or Unfiled; prefixed
 * with the organization for an org recording.
 */
internal fun placeLabel(orgName: String?, folderName: String?, unfiled: String): String = when {
    orgName != null && folderName != null -> "$orgName · $folderName"
    orgName != null -> orgName
    else -> folderName ?: unfiled
}

/**
 * No title in the bar: the name is the page's, large, under it. The bar keeps
 * the back arrow and, on the right, the page's actions.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DetailTopBar(onBack: () -> Unit, actions: @Composable RowScope.() -> Unit) {
    TopAppBar(
        title = {},
        navigationIcon = {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.action_back))
            }
        },
        actions = actions,
    )
}

/**
 * Everything the toolbar and the `⋯` menu act on, gathered so the composables
 * that draw them take one value instead of eight.
 */
@Stable
private class DetailMenu(
    private val context: Context,
    /** The transcript alone. Evaluated on tap. */
    val transcript: () -> String,
    /** The analysis prompt plus the transcript — [HandoffText]. Evaluated on tap. */
    val handoff: () -> String,
    val transcriptEmpty: Boolean,
    val retranscribe: RetranscribeState,
    /** Null for an org recording or the sample: re-transcribing writes through the personal endpoints. */
    val onRetranscribe: (() -> Unit)?,
    /** Null where deleting is not on offer (an organization's recording). */
    val onDelete: (() -> Unit)?,
    /** Whether the recording has loaded, so it can be filed. */
    val canFile: Boolean,
    private val onCopiedWithPrompt: () -> Unit,
) {
    /** Whether the `⋯` menu is down. Here so a demo route can open it. */
    var open by mutableStateOf(false)

    /** Bumped by every copy, so the `⋯` glyph says "Copied" for a moment. */
    var copies by mutableIntStateOf(0)
        private set

    /** 連接 AI: the share sheet with the analysis prompt; the checklist ticks once a target is picked. */
    fun shareToAI() {
        TranscriptClipboard.shareToAI(
            context,
            handoff(),
            context.getString(R.string.transcript_share_title),
        )
    }

    /** The guide bar's "Copy with analysis prompt". */
    fun copyWithPrompt() {
        val payload = handoff()
        if (payload.isEmpty()) return
        TranscriptClipboard.write(context, payload, context.getString(R.string.transcript_clip_label))
        copies++
        onCopiedWithPrompt()
    }

    /** The menu's one copy: the open tab's text. */
    fun copy(payload: String) {
        if (payload.isEmpty()) return
        TranscriptClipboard.write(context, payload, context.getString(R.string.transcript_clip_label))
        copies++
    }
}

@Composable
private fun rememberDetailMenu(
    viewModel: RecordingDetailViewModel,
    meta: RecordingMeta?,
    readable: List<TranscriptSegmentDto>,
): DetailMenu {
    val context = LocalContext.current
    val retranscribe by viewModel.retranscribe.collectAsState()
    return remember(meta, retranscribe) {
        DetailMenu(
            context = context,
            transcript = { plainTranscriptOf(context, meta, readable) },
            handoff = { viewModel.handoffText(context) },
            transcriptEmpty = readable.isEmpty(),
            retranscribe = retranscribe,
            onRetranscribe = if (viewModel.canRetranscribe) viewModel::askToRetranscribe else null,
            onDelete = if (viewModel.canDelete && meta != null) viewModel::askToDelete else null,
            canFile = meta != null,
            onCopiedWithPrompt = viewModel::noteCopiedWithPrompt,
        )
    }
}

/**
 * `parley://demo/share-menu` over a loaded recording opens the `⋯` menu, once
 * per request — the review frame for the menu.
 */
@Composable
private fun DemoShareMenuRequest(metaLoaded: Boolean, onOpen: () -> Unit) {
    val demoNavigation by DemoMode.navigation.collectAsState()
    var handledDemoRequest by remember { mutableLongStateOf(-1L) }
    LaunchedEffect(demoNavigation, metaLoaded) {
        val request = demoNavigation ?: return@LaunchedEffect
        if (request.screen == DemoMode.Screen.SHARE_MENU && metaLoaded &&
            request.serial != handledDemoRequest
        ) {
            handledDemoRequest = request.serial
            onOpen()
        }
    }
}

/** The menu's one copy: what it is called on the open tab, and what it puts on the clipboard (null: nothing to copy). */
@Immutable
private class TabCopy(@StringRes val label: Int, val text: () -> String?)

/**
 * 「複製總結」 and the rest, named after the open tab so it says what lands on
 * the clipboard — the desktop's `study.copy.page`. 評分 and 回放 copy the
 * transcript.
 */
@Composable
private fun rememberTabCopy(
    tab: ResultTab,
    state: RecordingDetailViewModel.UiState,
    readable: List<TranscriptSegmentDto>,
): TabCopy {
    val context = LocalContext.current
    val meta = state.meta
    val unassigned = stringResource(R.string.result_unassigned)
    return remember(tab, state, readable, unassigned) {
        val transcript = { plainTranscriptOf(context, meta, readable).takeIf { it.isNotBlank() } }
        when (tab) {
            ResultTab.SUMMARY -> TabCopy(R.string.result_copy_summary) {
                val split = BriefSections.split(state.brief)
                (listOf(split.lead) + split.sections.map { "## ${it.title}\n${it.body}" })
                    .filter { it.isNotEmpty() }
                    .joinToString("\n\n")
                    .takeIf { it.isNotBlank() }
            }
            ResultTab.ACTIONS -> TabCopy(R.string.result_copy_actions) {
                meta?.let { actionsCopyText(ownerGroups(it, state.actionItems, speakerStrings(context)), unassigned) }
                    ?.takeIf { it.isNotBlank() }
            }
            ResultTab.NOTES -> TabCopy(R.string.result_copy_notes) {
                meta?.let { MeetingContextParts.notes(it.meetingContext) }?.takeIf { it.isNotBlank() }
            }
            ResultTab.CONTEXT -> TabCopy(R.string.result_copy_background) {
                meta?.let { MeetingContextParts.background(it.meetingContext) }?.takeIf { it.isNotBlank() }
            }
            ResultTab.DELIVERY, ResultTab.REPLAY -> TabCopy(R.string.result_copy_transcript, transcript)
        }
    }
}

/** The action items by owner, as 後續行動 shows them. */
internal fun ownerGroups(
    meta: RecordingMeta,
    items: List<ActionItemRow>,
    strings: SpeakerLabel.Strings,
): List<ActionOwners.Group<ActionItemRow>> =
    ActionOwners.group(items, { ActionOwners.Owner(it.owner, it.ownerKey) }, meta.ownerSpeakers(strings))

/**
 * 後續行動 as plain text that pastes cleanly into a chat or a note: each
 * owner's name on its own line, their items numbered under it from 1, a blank
 * line between owners. No checkboxes, owners or timestamps.
 */
internal fun actionsCopyText(groups: List<ActionOwners.Group<ActionItemRow>>, unassigned: String): String =
    groups.joinToString("\n\n") { group ->
        (listOf(group.name ?: unassigned) + group.items.mapIndexed { index, item -> "${index + 1}. ${item.text}" })
            .joinToString("\n")
    }

/** The menu's Download, while the audio is not on the phone — personal recordings only. */
@Immutable
private class DownloadItem(val downloading: Boolean, val percent: Int, val onClick: () -> Unit) {
    companion object {
        fun of(viewModel: RecordingDetailViewModel, orgId: String?, playback: PlaybackState): DownloadItem? {
            if (orgId != null || viewModel.isSample) return null
            return when (playback.phase) {
                PlaybackPhase.ABSENT, PlaybackPhase.FAILED -> DownloadItem(false, 0, viewModel::downloadAudio)
                PlaybackPhase.DOWNLOADING -> DownloadItem(
                    downloading = true,
                    percent = (playback.downloadFraction.coerceIn(0f, 1f) * 100).roundToInt(),
                    onClick = {},
                )
                else -> null
            }
        }
    }
}

/**
 * The trailing toolbar: search (回放 only), then 連接 AI right next to the
 * `⋯` menu.
 */
@Composable
private fun DetailToolbarActions(
    menu: DetailMenu,
    showsSearch: Boolean,
    onToggleSearch: () -> Unit,
    copy: TabCopy,
    download: DownloadItem?,
) {
    // Its own button rather than a menu row, and absent rather than inert
    // when there is no transcript: finding a phrase is something you do
    // *while reading*, over and over.
    if (showsSearch && !menu.transcriptEmpty) {
        IconButton(onClick = onToggleSearch) {
            Icon(Icons.Default.Search, stringResource(R.string.transcript_search))
        }
    }
    ConnectAiButton(enabled = !menu.transcriptEmpty, onClick = menu::shareToAI)
    DetailOverflowMenu(menu, copy, download)
}

/**
 * 連接 AI — the desktop's AskYourAi, mapped to what the phone has: the share
 * sheet, with the analysis prompt wrapped around the transcript. Drawn as a
 * toolbar glyph in the tint with its words; the plug is the desktop's
 * (lucide `Plug`).
 */
@Composable
private fun ConnectAiButton(enabled: Boolean, onClick: () -> Unit) {
    val tint = if (enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface.copy(alpha = 0.38f)
    Row(
        modifier = Modifier
            .clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(OnboardingIcons.Plug, contentDescription = null, tint = tint, modifier = Modifier.size(21.dp))
        Text(
            text = stringResource(R.string.settings_connect_ai),
            style = MaterialTheme.typography.bodyMedium,
            color = tint,
            maxLines = 1,
        )
    }
}

/**
 * The `⋯` menu — the desktop's 複製 menu: one copy for the open tab (the
 * transcript with the analysis prompt is what 連接 AI hands over, so it is not
 * repeated), Download while the audio is not here, Re-transcribe, Delete. No
 * Move to folder: the folder is on the page, under the name.
 *
 * Re-transcribing and deleting sit last and behind a confirmation each: one
 * spends transcription hours, the other cannot be undone, and neither should
 * be one mis-tap away from "copy". The glyph turns into a tick for a moment
 * after a copy — the menu has closed, so that is the whole confirmation.
 */
@Composable
private fun DetailOverflowMenu(menu: DetailMenu, copy: TabCopy, download: DownloadItem?) {
    val copied = rememberCopiedTick(menu)
    Box {
        IconButton(onClick = { menu.open = true }) {
            if (copied) {
                Icon(Icons.Default.Check, stringResource(R.string.result_copied))
            } else {
                Icon(Icons.Default.MoreVert, stringResource(R.string.detail_more_actions))
            }
        }
        DropdownMenu(expanded = menu.open, onDismissRequest = { menu.open = false }) {
            DetailMenuItems(menu, copy, download)
        }
    }
}

/** True for [COPIED_MS] after each copy [menu] makes: the `⋯` glyph's tick. */
@Composable
private fun rememberCopiedTick(menu: DetailMenu): Boolean {
    var copied by remember { mutableStateOf(false) }
    // Keyed on the menu: a new one (the recording reloaded) starts its count again.
    var handledCopies by remember(menu) { mutableIntStateOf(menu.copies) }
    LaunchedEffect(menu, menu.copies) {
        if (menu.copies == handledCopies) return@LaunchedEffect
        handledCopies = menu.copies
        copied = true
        delay(COPIED_MS)
        copied = false
    }
    return copied
}

/** The `⋯` menu's rows, each closing the menu before it acts. */
@Composable
private fun DetailMenuItems(menu: DetailMenu, copy: TabCopy, download: DownloadItem?) {
    val text = copy.text()
    if (text != null) {
        DropdownMenuItem(
            text = { Text(stringResource(copy.label)) },
            leadingIcon = { Icon(ResultIcons.Copy, contentDescription = null) },
            onClick = {
                menu.open = false
                menu.copy(text)
            },
        )
    }
    if (download != null) {
        if (text != null) HorizontalDivider()
        DownloadMenuItem(download) {
            menu.open = false
            download.onClick()
        }
    }
    val onRetranscribe = menu.onRetranscribe
    if (onRetranscribe != null) {
        HorizontalDivider()
        RetranscribeMenuItem(menu.retranscribe) {
            menu.open = false
            onRetranscribe()
        }
    }
    val onDelete = menu.onDelete
    if (onDelete != null) {
        HorizontalDivider()
        DeleteMenuItem {
            menu.open = false
            onDelete()
        }
    }
}

/** Download, with its progress in the label while it runs. */
@Composable
private fun DownloadMenuItem(download: DownloadItem, onClick: () -> Unit) {
    DropdownMenuItem(
        text = {
            Text(
                if (download.downloading) {
                    stringResource(R.string.result_downloading, download.percent)
                } else {
                    stringResource(R.string.result_download)
                },
            )
        },
        leadingIcon = { Icon(LibraryIcons.Download, contentDescription = null) },
        enabled = !download.downloading,
        onClick = onClick,
    )
}

/** Delete, the glyph in the same red as the word, not the app's tint. */
@Composable
private fun DeleteMenuItem(onClick: () -> Unit) {
    val red = MaterialTheme.colorScheme.error
    DropdownMenuItem(
        text = { Text(stringResource(R.string.result_delete)) },
        leadingIcon = { Icon(Icons.Default.Delete, contentDescription = null) },
        colors = MenuDefaults.itemColors(textColor = red, leadingIconColor = red),
        onClick = onClick,
    )
}

/**
 * "Transcribe again", with the note under the row it is about rather than above
 * the menu, which is where iOS puts it: a Material menu is read top-down, so a
 * sentence explaining the item above it needs no rule about which way to look.
 * Always present, never only-when-disabled — "2 re-transcriptions left" is
 * exactly what somebody deciding whether to spend one wants to know.
 */
@Composable
private fun RetranscribeMenuItem(state: RetranscribeState, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(stringResource(R.string.retranscribe_action)) },
        leadingIcon = { Icon(Icons.Default.Refresh, contentDescription = null) },
        enabled = state.canRequest,
        onClick = onClick,
    )
    Text(
        text = state.block
            ?.let { stringResource(retranscribeNoteRes(it)) }
            ?: stringResource(
                R.string.retranscribe_remaining,
                state.retriesRemaining,
            ),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier
            .width(RETRANSCRIBE_NOTE_WIDTH)
            .padding(horizontal = 12.dp, vertical = 4.dp),
    )
}

/** The copy for each reason the action is unavailable. See [RetranscribeBlock]. */
@StringRes
internal fun retranscribeNoteRes(block: RetranscribeBlock): Int = when (block) {
    RetranscribeBlock.IN_FLIGHT -> R.string.retranscribe_already_running
    RetranscribeBlock.BUDGET_SPENT -> R.string.retranscribe_budget_spent
    RetranscribeBlock.NO_AUDIO -> R.string.retranscribe_no_audio
    RetranscribeBlock.TOO_LONG -> R.string.retranscribe_too_long
}

/**
 * The `mic_recovery` prompt for the meeting that just ended and opened this
 * page — under the filing row, where the record screen used to ask it.
 */
@Composable
private fun EndedMeetingPrompt(viewModel: RecordingDetailViewModel) {
    val meeting = viewModel.endedMeeting ?: return
    MicRecoveryPrompt(
        recordingId = meeting.recordingId,
        micRecoveries = meeting.finished.micRecoveries,
        audioRoute = meeting.finished.audioRoute,
        segments = meeting.segments,
        elapsedMs = meeting.elapsedMs,
        modifier = Modifier.padding(horizontal = PAGE_GUTTER, vertical = 8.dp),
    )
}

/** What the header's rows can open: the folder picker, and the rename prompt from 回放. */
@Immutable
private class HeaderHooks(
    val openPicker: () -> Unit,
    val onRenameSpeaker: (TranscriptSegmentDto) -> Unit,
)

/** Loading, failed, or the page: the header over the tabs. */
@Composable
private fun DetailContent(
    viewModel: RecordingDetailViewModel,
    state: RecordingDetailViewModel.UiState,
    orgId: String?,
    pages: PageControl,
    header: HeaderHooks,
    generate: () -> Unit,
    padding: PaddingValues,
) {
    val meta = state.meta
    val modifier = Modifier
        .fillMaxSize()
        .padding(padding)
    when {
        state.loading -> Box(modifier, Alignment.Center) { CircularProgressIndicator() }

        state.failed || meta == null -> LoadFailure(
            failure = state.failure ?: DetailLoadFailure.SERVER,
            modifier = modifier,
        )

        else -> Column(modifier) {
            RecordingHeaderBlock(viewModel, meta, orgId, header.openPicker)
            EndedMeetingPrompt(viewModel)
            val retranscribe by viewModel.retranscribe.collectAsState()
            val prompts by viewModel.prompts.collectAsState()
            // About the whole recording, so readable from every tab.
            RetranscribeStatus(retranscribe, onStartNow = viewModel::startRetranscriptionNow)
            ProblemPrompts(viewModel, prompts, retranscribe)
            val playback by viewModel.playbackState.collectAsState()
            DetailBody(
                meta = meta,
                state = state,
                pages = pages,
                playback = playback,
                player = remember(viewModel) {
                    PlayerActions(jumpTo = viewModel::jumpTo, holdTwoX = viewModel::holdTwoX, pause = viewModel::pause)
                },
                summary = remember(viewModel, generate) {
                    SummaryHooks(
                        canTickActionItems = viewModel.canTickActionItems,
                        tickActionItem = viewModel::tickActionItem,
                        generate = generate,
                        regenerate = viewModel::regenerate,
                        regenerateAll = viewModel::regenerateAll,
                        markSelf = viewModel::markSelf,
                        renameSpeaker = header.onRenameSpeaker,
                    )
                },
                study = viewModel.study.collectAsState().value,
                playbackBar = {
                    // An org recording's audio cannot be fetched from here (see
                    // `downloadAudio`), so the bar is drawn only when the file is
                    // already on this phone — the case where it can actually play.
                    if (LibraryRules.showsPlaybackBar(orgId, playback.phase)) {
                        PlaybackBar(
                            state = playback,
                            actions = remember(viewModel) {
                                PlaybackBarActions(
                                    onPlayPause = viewModel::togglePlayPause,
                                    onSeek = viewModel::seekTo,
                                    onSetRate = viewModel::setRate,
                                    onCycleRate = viewModel::cycleRate,
                                    onDownload = viewModel::downloadAudio,
                                )
                            },
                            markers = state.findings.map { it.atMs },
                        )
                    }
                },
                emptyTranscript = emptyTranscriptSlot(viewModel, prompts, retranscribe),
            )
        }
    }
}

/**
 * The recording's own header: the name, large, with its pencil, and the
 * filing row under it. It does not scroll — the tabs do, under it — so
 * 「變更」 and the tabs are always a tap away.
 */
@Composable
private fun RecordingHeaderBlock(
    viewModel: RecordingDetailViewModel,
    meta: RecordingMeta,
    orgId: String?,
    openPicker: () -> Unit,
) {
    val filing by viewModel.filing.collectAsState()
    val autoNamed by viewModel.autoNamed.collectAsState()
    val card = viewModel.filingCard
    val offer = card?.state?.collectAsState()?.value
    val washed = card?.cues?.washed?.collectAsState()?.value == true
    val actions = remember(card, openPicker) {
        FilingRowActions(
            openPicker = openPicker,
            file = { folder -> card?.file(folder) },
            dismiss = { card?.skip() },
        )
    }
    Column(
        Modifier
            .fillMaxWidth()
            .padding(start = PAGE_GUTTER, end = 8.dp, top = 4.dp, bottom = 6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        RecordingTitle(
            title = meta.title,
            editable = viewModel.canRename,
            autoNamed = autoNamed,
            rename = viewModel::renameTitle,
        )
        FilingRow(
            folderName = viewModel.currentFolderName(),
            orgName = viewModel.orgName(),
            // An org recording moves only within its organization, so only
            // when there are folders to move it between.
            movable = orgId == null || filing.directory.orgFolders[orgId].orEmpty().isNotEmpty(),
            offer = offer,
            highlighted = washed,
            actions = actions,
        )
    }
}

/**
 * What the transcript page shows in place of "no transcript" when the
 * recording has minutes of audio behind it, or null to keep the one-line
 * default.
 */
private fun emptyTranscriptSlot(
    viewModel: RecordingDetailViewModel,
    prompts: DetailPrompts,
    retranscribe: RetranscribeState,
): (@Composable () -> Unit)? = prompts.emptyMinutes?.let { minutes ->
    {
        EmptyTranscriptState(
            minutes = minutes,
            onSend = if (prompts.emptyCanSend) {
                { viewModel.sendDiagnostics(FeedbackTrigger.EMPTY_TRANSCRIPT) }
            } else {
                null
            },
            onRetranscribe = if (viewModel.canRetranscribe && retranscribe.canRequest) {
                viewModel::askToRetranscribe
            } else {
                null
            },
        )
    }
}

/**
 * The two prompts that sit over the tabs rather than in them: "the transcript
 * stops at m:ss" (with "Transcribe again" beside Send, since that is the fix
 * on offer), and the chips after a re-transcription.
 */
@Composable
private fun ProblemPrompts(
    viewModel: RecordingDetailViewModel,
    prompts: DetailPrompts,
    retranscribe: RetranscribeState,
) {
    val promptModifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
    prompts.truncatedAtMs?.let { endMs ->
        DiagnosticsPrompt(
            text = stringResource(R.string.feedback_truncated, formatClock(endMs)),
            onSend = { viewModel.sendDiagnostics(FeedbackTrigger.TRUNCATED_TRANSCRIPT) },
            onDismiss = { viewModel.dismissPrompt(FeedbackTrigger.TRUNCATED_TRANSCRIPT) },
            modifier = promptModifier,
            secondary = if (viewModel.canRetranscribe && retranscribe.canRequest) {
                {
                    TextButton(onClick = viewModel::askToRetranscribe) {
                        Text(stringResource(R.string.retranscribe_action))
                    }
                }
            } else {
                null
            },
        )
    }
    if (prompts.askRetranscribe) {
        RetranscribeChips(
            onPick = viewModel::answerRetranscribe,
            onDismiss = { viewModel.dismissPrompt(FeedbackTrigger.RETRANSCRIBE) },
            modifier = promptModifier,
        )
    }
}

/**
 * Nothing to show, and why: an icon, "Couldn't load", and the reason under it —
 * iOS's `ContentUnavailableView`.
 */
@Composable
private fun LoadFailure(failure: DetailLoadFailure, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.padding(horizontal = 32.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(
            Icons.Default.Warning,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(44.dp),
        )
        Text(
            text = stringResource(R.string.detail_load_failed_title),
            style = MaterialTheme.typography.titleLarge,
            color = MaterialTheme.colorScheme.onSurface,
        )
        Text(
            text = stringResource(loadFailureRes(failure)),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

/** The reason line for each [DetailLoadFailure]. */
@StringRes
internal fun loadFailureRes(failure: DetailLoadFailure): Int = when (failure) {
    DetailLoadFailure.SAMPLE_MISSING -> R.string.sample_missing
    DetailLoadFailure.NETWORK -> R.string.detail_error_network
    DetailLoadFailure.SERVER -> R.string.detail_load_failed
    DetailLoadFailure.NOT_FOUND -> R.string.detail_error_not_found
    DetailLoadFailure.FORBIDDEN -> R.string.detail_error_forbidden
    DetailLoadFailure.SIGNED_OUT -> R.string.home_error_signed_out
}

/** The re-transcription confirmation, the folder picker, a failed move, and Delete's confirmation. */
@Composable
private fun DetailDialogs(
    viewModel: RecordingDetailViewModel,
    retranscribe: RetranscribeState,
    filing: RecordingDetailViewModel.FilingState,
    delete: RecordingDetailViewModel.DeleteState,
    choosingFolder: Boolean,
    onDismissPicker: () -> Unit,
) {
    if (retranscribe.confirming) {
        RetranscribeConfirmation(
            onConfirm = viewModel::confirmRetranscribe,
            onDismiss = viewModel::dismissRetranscribe,
        )
    }

    if (choosingFolder) {
        FolderPickerSheet(
            scopes = viewModel.moveScopes(),
            current = viewModel.currentPlace(),
            callbacks = FolderPickerCallbacks(
                onConfirm = viewModel::moveTo,
                // The sample is filed on this phone; a folder made for it would
                // be a cloud folder nothing else is in.
                onCreate = if (viewModel.isSample) null else viewModel::createFolder,
                onDismiss = onDismissPicker,
            ),
        )
    }

    filing.originalKeptIn?.let { org ->
        AlertDialog(
            onDismissRequest = viewModel::clearMoveError,
            title = { Text(stringResource(R.string.library_action_error_title)) },
            text = { Text(stringResource(R.string.library_share_original_kept, org)) },
            confirmButton = {
                TextButton(onClick = viewModel::clearMoveError) {
                    Text(stringResource(R.string.action_close))
                }
            },
        )
    }

    if (filing.moveFailed) {
        AlertDialog(
            onDismissRequest = viewModel::clearMoveError,
            title = { Text(stringResource(R.string.library_action_error_title)) },
            text = { Text(stringResource(R.string.library_move_failed)) },
            confirmButton = {
                TextButton(onClick = viewModel::clearMoveError) {
                    Text(stringResource(R.string.action_close))
                }
            },
        )
    }

    if (delete.confirming) {
        AlertDialog(
            onDismissRequest = viewModel::dismissDelete,
            title = { Text(stringResource(R.string.result_delete_title)) },
            text = { Text(stringResource(R.string.result_delete_body)) },
            confirmButton = {
                TextButton(onClick = viewModel::confirmDelete) {
                    Text(stringResource(R.string.result_delete), color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = viewModel::dismissDelete) { Text(stringResource(R.string.action_cancel)) }
            },
        )
    }

    if (delete.failed) {
        AlertDialog(
            onDismissRequest = viewModel::dismissDelete,
            title = { Text(stringResource(R.string.home_delete_error_title)) },
            text = { Text(stringResource(R.string.home_delete_error_failed)) },
            confirmButton = {
                TextButton(onClick = viewModel::dismissDelete) { Text(stringResource(R.string.action_close)) }
            },
        )
    }
}

/**
 * 回放's rename prompt: a field whose placeholder is the label the speaker
 * falls back to, so an emptied field says what it will read; Cancel and Save.
 * Every line of theirs, 評分's switch and 後續行動's headings follow.
 */
@Composable
private fun SpeakerRenameDialog(
    meta: RecordingMeta,
    segment: TranscriptSegmentDto,
    onDismiss: () -> Unit,
    onSave: (key: String, name: String) -> Unit,
) {
    val context = LocalContext.current
    val key = meta.speakerKey(segment)
    var draft by rememberSaveable(key) { mutableStateOf(meta.speakerNames[key].orEmpty()) }
    val unnamed = remember(segment) {
        SpeakerLabel.fallback(segment.source, segment.speaker, speakerStrings(context))
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.result_rename_speaker)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(stringResource(R.string.result_rename_speaker_body))
                OutlinedTextField(
                    value = draft,
                    onValueChange = { draft = it.replace("\n", "") },
                    placeholder = { Text(unnamed) },
                    singleLine = true,
                )
            }
        },
        confirmButton = {
            TextButton(onClick = { onSave(key, draft) }) { Text(stringResource(R.string.result_save)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}

/**
 * The second tap, and the only place the cost is stated: the whole recording
 * goes again, the transcript on screen is replaced, and it is billed against
 * the account's hours exactly as a new meeting would be.
 */
@Composable
private fun RetranscribeConfirmation(onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.retranscribe_confirm_title)) },
        text = { Text(stringResource(R.string.retranscribe_confirm_body)) },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(stringResource(R.string.retranscribe_action))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.action_cancel))
            }
        },
    )
}

/**
 * What this recording's re-transcription is actually doing, above the tabs —
 * iOS `reTranscribeStatus`: running (a spinner), waiting (the last complaint,
 * when it will be tried again, and **Start now**), or failed. Never two.
 */
@Composable
private fun RetranscribeStatus(state: RetranscribeState, onStartNow: () -> Unit) {
    val status = state.status
    if (status == RetranscribeState.Status.NONE) return
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        when (status) {
            RetranscribeState.Status.RUNNING -> RetranscribeRunning()
            RetranscribeState.Status.WAITING -> {
                state.failure?.let { RetranscribeError(retranscribeFailureText(it)) }
                RetranscribeWaiting(lastAttemptAtMs = state.lastAttemptAtMs, onStartNow = onStartNow)
            }
            RetranscribeState.Status.FAILURE ->
                state.failure?.let { RetranscribeError(retranscribeFailureText(it)) }
            RetranscribeState.Status.NONE -> Unit
        }
    }
}

@Composable
private fun RetranscribeRunning() {
    // Top-aligned, not centre-aligned: the sentence can wrap to two lines on a
    // phone, and a spinner centred against both would float in the gap between
    // them rather than sitting beside the line it belongs to.
    Row(verticalAlignment = Alignment.Top) {
        CircularProgressIndicator(
            modifier = Modifier
                .padding(top = 3.dp)
                .size(14.dp),
            strokeWidth = 2.dp,
        )
        Spacer(Modifier.width(8.dp))
        Text(
            text = stringResource(R.string.retranscribe_running),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/**
 * Plain text, and a button that moves it. The button is its own element, not
 * folded into the paragraph, so TalkBack finds it without being talked into it.
 */
@Composable
private fun RetranscribeWaiting(lastAttemptAtMs: Long?, onStartNow: () -> Unit) {
    val text = if (lastAttemptAtMs != null) {
        stringResource(R.string.retranscribe_waiting_last_tried, relativeTime(lastAttemptAtMs))
    } else {
        stringResource(R.string.retranscribe_waiting_never)
    }
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    val label = stringResource(R.string.retranscribe_start_now_label)
    TextButton(
        onClick = onStartNow,
        contentPadding = PaddingValues(horizontal = 0.dp),
        modifier = Modifier.semantics { contentDescription = label },
    ) {
        Text(
            text = stringResource(R.string.retranscribe_start_now),
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
        )
    }
}

/**
 * "5 minutes ago", "yesterday" — in the reader's language, as iOS's
 * `.relative(presentation: .named)`.
 */
@Composable
private fun relativeTime(epochMs: Long): String =
    DateUtils.getRelativeTimeSpanString(epochMs, System.currentTimeMillis(), DateUtils.SECOND_IN_MILLIS).toString()

/** The words for each [RetranscribeFailure]. */
@Composable
private fun retranscribeFailureText(failure: RetranscribeFailure): String = when (failure) {
    is RetranscribeFailure.Cloud -> stringResource(failure.problem.messageRes(), *failure.problem.messageArgs())
    RetranscribeFailure.AudioUnavailable -> stringResource(R.string.retranscribe_audio_failed)
    RetranscribeFailure.BudgetSpent -> stringResource(R.string.retranscribe_budget_spent)
    RetranscribeFailure.DidNotFinish -> stringResource(R.string.retranscribe_did_not_finish)
    RetranscribeFailure.TooLong -> stringResource(R.string.retranscribe_too_long)
}

@Composable
private fun RetranscribeError(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
    )
}

/**
 * How wide the note under the menu item is allowed to be.
 *
 * A `DropdownMenu` sizes itself to its widest child and its items do not wrap,
 * so a sentence left to its own devices would stretch the menu past the edge of
 * the screen. Constraining the only multi-line child is what lets it wrap
 * instead.
 */
private val RETRANSCRIBE_NOTE_WIDTH = 240.dp

/** The page's horizontal margin, which the filing card's text lines up with. */
private val PAGE_GUTTER = 20.dp

/** How long the screen waits after arriving before acting on [OpenFor] — iOS waits the same 600 ms. */
private const val INTENT_DELAY_MS = 600L

/** How long the `⋯` glyph says "Copied" after a copy — iOS's 1.5 s. */
private const val COPIED_MS = 1_500L

/**
 * The turn a moment at [ms] belongs to, with the audio sent there when the
 * recording can seek; -1 when the transcript has no turn for it. The scroll is
 * the caller's: a recording whose audio is not on the phone cannot seek, and
 * the jump must still land on the words.
 */
private fun landOnTurn(ms: Long, starts: List<Long>, playback: PlaybackState, player: PlayerActions): Int {
    val turn = TranscriptAnchor.turnIndex(ms, starts)
    if (turn >= 0 && playback.isSeekable) player.jumpTo(TranscriptAnchor.seekMs(ms, starts))
    return turn
}

/** The tabs this recording has: 筆記 and 會議背景 only when the meeting has them, 評分 only with something said. */
internal fun availableTabs(hasNotes: Boolean, hasBackground: Boolean, hasSpeech: Boolean): List<ResultTab> =
    ResultTab.entries.filter { tab ->
        when (tab) {
            ResultTab.NOTES -> hasNotes
            ResultTab.CONTEXT -> hasBackground
            ResultTab.DELIVERY -> hasSpeech
            else -> true
        }
    }

/** The line a section shows in place of (or over) its artifact while it is queued, generating or failed. */
@Composable
private fun pendingLine(
    display: ArtifactDisplay?,
    @StringRes queued: Int,
    @StringRes running: Int,
    error: String,
): Pair<String, ArtifactDisplay>? = when (display) {
    ArtifactDisplay.QUEUED -> stringResource(queued) to ArtifactDisplay.QUEUED
    ArtifactDisplay.RUNNING -> stringResource(running) to ArtifactDisplay.RUNNING
    ArtifactDisplay.ERROR -> error to ArtifactDisplay.ERROR
    else -> null
}

/**
 * The tabs under the header, and everything that ties them together.
 *
 * Only the tab that is up is composed, but the transcript's scroll state lives
 * here, so 回放 keeps its place: the reader who jumps from a summary link into
 * 回放 and comes back finds it where they left it.
 *
 * **Jumping.** Every timestamp on every tab switches to 回放, seeks there,
 * scrolls the turn to the upper third and washes it in the tint for about two
 * seconds. The target turn is [TranscriptAnchor]'s. A recording whose audio is
 * not on the phone still scrolls and lights; it just does not seek.
 *
 * **Following.** While the audio is playing, the turn the playhead is inside
 * is scrolled to the upper third of the viewport. A seek goes there too,
 * paused or not.
 *
 * **Letting go.** A hand on the transcript turns following off; play and seek
 * turn it back on.
 *
 * **Searching.** Walking matches takes precedence over the playhead while it
 * is happening, and does not seek.
 */
@Composable
private fun DetailBody(
    meta: RecordingMeta,
    state: RecordingDetailViewModel.UiState,
    pages: PageControl,
    playback: PlaybackState,
    player: PlayerActions,
    summary: SummaryHooks,
    /** The study pipeline for this recording, or null where the phone does not run it. */
    study: RecordingStudy?,
    /** The player, drawn at the top of 回放. */
    playbackBar: @Composable () -> Unit,
    /** What 回放 shows when it has no turns, when that is more than one line. */
    emptyTranscript: (@Composable () -> Unit)? = null,
) {
    val searching = pages.searching
    val onCloseSearch = pages.onCloseSearch
    val context = LocalContext.current
    val strings = remember(context) { speakerStrings(context) }
    val transcriptList = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val segments = remember(meta) { meta.segments.filter { it.isFinal } }
    val kitSegments = remember(meta) { meta.segments.map { it.toKitSegment() } }
    val starts = remember(segments) { segments.map { it.startMs } }
    // Whether the playhead can be found by binary search, decided once per
    // transcript rather than on every 50 ms position tick.
    val startsSorted = remember(starts) { starts.zipWithNext().all { (a, b) -> a <= b } }
    val labels = remember(meta, segments) {
        segments.map { speakerLabel(context, it, meta.speakerName(it)) }
    }
    val annotations = remember(state.findings, segments) {
        findingsByTurn(state.findings, starts).mapKeys { (turn, _) -> segments[turn].id }
    }
    val notes = remember(meta) { MeetingContextParts.notes(meta.meetingContext) }
    val background = remember(meta) { MeetingContextParts.background(meta.meetingContext) }
    val tabs = remember(notes, background, segments) {
        availableTabs(notes.isNotEmpty(), background.isNotEmpty(), segments.any { it.text.isNotBlank() })
    }
    val tab = if (pages.tab in tabs) pages.tab else ResultTab.SUMMARY
    val onTabChange = pages.onTabChange
    val layout = remember(state, study) { ReportLayout.of(state, study) }

    var followsAudio by remember { mutableStateOf(true) }
    var query by remember { mutableStateOf("") }
    var currentHit by remember { mutableIntStateOf(0) }
    val matches = rememberTranscriptMatches(segments, query)
    val activeHit = matches.hits.getOrNull(currentHit) ?: matches.hits.firstOrNull()

    val scroll = remember(transcriptList) { TranscriptScroll(transcriptList) }
    // No playhead without audio: a turn starting at 0:00 is not "being played"
    // on a recording that cannot play. Recomputed on every position tick (this
    // body reads `playback`), so it is a binary search over the starts rather
    // than a walk of the whole transcript; what goes downstream is the Int, and
    // [TurnDecoration] is a data class, so the transcript itself only
    // recomposes when the index actually changes.
    val currentIndex = when {
        !playback.isSeekable -> -1
        startsSorted -> currentTurnIndexSorted(starts, playback.positionMs)
        else -> currentTurnIndex(segments, playback.positionMs)
    }
    val isSeekable = playback.isSeekable
    val isHoldingTwoX = playback.isHoldingTwoX
    // Remembered on its real inputs: a fresh instance on every 20 Hz tick made
    // the whole transcript page recompose with the playhead.
    val transcriptContent = remember(segments, labels, annotations, emptyTranscript) {
        TranscriptContent(segments, labels, annotations, emptyTranscript)
    }
    val lit = rememberTurnFlash(LIT_HOLD_MS)
    var jumpRequest by remember { mutableStateOf(JumpRequest()) }
    val onReplay = tab == ResultTab.REPLAY

    FollowPlayheadEffects(
        scroll = scroll,
        followsAudio = followsAudio,
        isPlaying = playback.isPlaying,
        seekGeneration = playback.seekGeneration,
        currentIndex = currentIndex,
        visible = onReplay,
        onFollowChange = { followsAudio = it },
    )
    ClearQueryOnCloseEffect(searching = searching, onQueryChange = { query = it })
    JumpToFirstHitEffect(
        scroll = scroll,
        query = query,
        matches = matches,
        onCurrentHitChange = { currentHit = it },
        onReleaseFollow = { followsAudio = false },
    )
    JumpScrollEffect(scroll = scroll, request = jumpRequest)

    // The guide bar's step 2: 回放, its first turn scrolled to and lit — "this
    // is a turn; tap it". Deliberately no seek.
    val firstTurn = rememberUpdatedState(segments.firstOrNull())
    GuideJumpEffect(request = pages.lapJump) {
        firstTurn.value?.let { first ->
            onTabChange(ResultTab.REPLAY)
            followsAudio = false
            jumpRequest = JumpRequest(turn = 0, serial = jumpRequest.serial + 1)
            lit.light(first.id)
        }
    }

    // A moment on any tab, taken to 回放: switch tabs, send the audio there,
    // scroll the turn into view and light it.
    val jump: (Long) -> Unit = { ms ->
        onTabChange(ResultTab.REPLAY)
        val turn = landOnTurn(ms, starts, playback, player)
        if (turn >= 0) {
            followsAudio = false
            jumpRequest = JumpRequest(turn = turn, serial = jumpRequest.serial + 1)
            lit.light(segments[turn].id)
        }
    }

    Column(Modifier.fillMaxSize()) {
        ResultTabBar(
            tabs = tabs,
            selection = tab,
            onSelect = onTabChange,
            counts = mapOf(
                ResultTab.ACTIONS to state.actionItems.size,
                ResultTab.NOTES to notes.lines().count { it.isNotBlank() },
            ),
            playingElsewhere = playback.isPlaying && !onReplay,
            onPause = player.pause,
        )
        val pageModifier = Modifier
            .fillMaxWidth()
            .weight(1f)
        when (tab) {
            ResultTab.SUMMARY -> Box(pageModifier) {
                SummaryTab(
                    brief = state.brief,
                    briefDisplay = layout.brief,
                    study = study,
                    canGenerate = segments.isNotEmpty(),
                    summary = summary,
                    seek = jump,
                )
            }

            ResultTab.ACTIONS -> Box(pageModifier) {
                val groups = remember(meta, state.actionItems, strings) { ownerGroups(meta, state.actionItems, strings) }
                val next = remember(state.brief) { BriefSections.split(state.brief).next }
                ActionsPage(
                    groups = groups,
                    next = next,
                    pending = pendingLine(
                        layout.actions,
                        queued = R.string.report_actions_queued,
                        running = R.string.report_actions_generating,
                        error = stringResource(
                            R.string.report_actions_error,
                            stringResource(failureText(study?.failures?.get(StudyArtifact.ACTIONS))),
                        ),
                    ),
                    canTick = summary.canTickActionItems,
                    seek = jump,
                    tick = summary.tickActionItem,
                )
            }

            ResultTab.DELIVERY -> Box(pageModifier) {
                DeliveryPage(
                    segments = kitSegments,
                    speakerNames = meta.speakerNames,
                    selfSpeaker = meta.selfSpeaker,
                    tone = DeliveryTone(
                        assessment = state.delivery,
                        status = study?.display(StudyArtifact.DELIVERY),
                    ),
                    strings = strings,
                    markSelf = summary.markSelf,
                    seek = jump,
                )
            }

            ResultTab.NOTES -> Box(pageModifier) {
                ContextPage(stringResource(R.string.result_notes_caption), notes, jump)
            }

            ResultTab.CONTEXT -> Box(pageModifier) {
                ContextPage(stringResource(R.string.result_context_caption), background, jump)
            }

            ResultTab.REPLAY -> ReplayTab(
                playbackBar = playbackBar,
                search = ReplaySearch(
                    open = searching,
                    query = query,
                    onQueryChange = { query = it },
                    onClose = onCloseSearch,
                ),
                transcript = {
                    TranscriptPage(
                        content = transcriptContent,
                        scroll = scroll,
                        decoration = TurnDecoration(
                            currentIndex = currentIndex,
                            isSeekable = isSeekable,
                            matches = matches,
                            activeHit = activeHit,
                            onSeek = player.jumpTo,
                            onRename = summary.renameSpeaker,
                        ),
                        lit = lit,
                        isHoldingTwoX = isHoldingTwoX,
                        onHoldTwoX = player.holdTwoX,
                        modifier = it,
                    )
                },
                matchBar = {
                    MatchBar(
                        hits = matches.hits,
                        currentHit = currentHit,
                        onStep = { delta ->
                            stepHit(currentHit, delta, matches.hits.size)?.let { next ->
                                currentHit = next
                                // The playhead gives way — see DetailBody's doc.
                                followsAudio = false
                                scope.launch {
                                    scroll.toHit(matches.hits[next], matches.turnIndexById)
                                }
                            }
                        },
                    )
                },
                modifier = pageModifier,
            )
        }
    }
}

/** 總結: the brief, led by the analysis chip where the phone runs the analysis. */
@Composable
private fun SummaryTab(
    brief: String,
    briefDisplay: ArtifactDisplay?,
    study: RecordingStudy?,
    canGenerate: Boolean,
    summary: SummaryHooks,
    seek: (Long) -> Unit,
) {
    val chip: (@Composable () -> Unit)? = if (study != null) {
        {
            StudyChip(
                study = study,
                onRegenerate = summary.regenerate,
                onRegenerateAll = summary.regenerateAll,
                openInitially = DemoMode.navigation.value?.report == DemoMode.ReportScenario.MENU,
            )
        }
    } else {
        null
    }
    SummaryPage(
        brief = brief,
        pending = pendingLine(
            briefDisplay,
            queued = R.string.report_brief_queued,
            running = R.string.report_brief_generating,
            error = stringResource(R.string.report_brief_error),
        ),
        canGenerate = canGenerate,
        offerHandoff = study == null || !study.canSpend,
        seek = seek,
        generate = summary.generate,
        header = chip,
    )
}

/** 回放's search field: whether it is open, what is typed, and how to close it. */
private class ReplaySearch(
    val open: Boolean,
    val query: String,
    val onQueryChange: (String) -> Unit,
    val onClose: () -> Unit,
)

/**
 * 回放: the player, the search field under it while searching, the transcript
 * ([transcript] gets the modifier that makes it fill the rest), and the match
 * bar while there is a query.
 */
@Composable
private fun ReplayTab(
    playbackBar: @Composable () -> Unit,
    search: ReplaySearch,
    transcript: @Composable (Modifier) -> Unit,
    matchBar: @Composable () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier) {
        playbackBar()
        // Under the player: searching is a thing you do *to the transcript*.
        if (search.open) {
            SearchField(
                query = search.query,
                onQueryChange = search.onQueryChange,
                hint = stringResource(R.string.transcript_search_hint),
                onClose = search.onClose,
            )
        }
        transcript(
            Modifier
                .fillMaxWidth()
                .weight(1f),
        )
        if (search.query.isNotBlank()) matchBar()
    }
}

/**
 * Which tab is up and whether the search field is, with the two ways to
 * change them — held by the screen, because the toolbar drives both.
 */
@Immutable
private class PageControl(
    val tab: ResultTab,
    val onTabChange: (ResultTab) -> Unit,
    val searching: Boolean,
    val onCloseSearch: () -> Unit,
    /** Bumped by the guide bar's "Open the transcript" — see [GuideJumpEffect]. */
    val lapJump: Int = 0,
)

/** What the page asks of the player. */
@Immutable
private class PlayerActions(
    /** A seek asked for from the text — a turn, a timecode, a 💡 line, a summary link. */
    val jumpTo: (Long) -> Unit,
    /** An edge of the transcript is held (2×), or let go. */
    val holdTwoX: (Boolean) -> Unit,
    /** The tab bar's pause, while 回放 is out of sight. */
    val pause: () -> Unit,
)

/** What the reading tabs can do beyond jumping, handed down from the screen. */
@Immutable
private class SummaryHooks(
    val canTickActionItems: Boolean,
    val tickActionItem: (id: String, done: Boolean) -> Unit,
    val generate: () -> Unit,
    val regenerate: (StudyArtifact) -> Unit,
    val regenerateAll: () -> Unit,
    /** 評分's 標記為我 (null clears the mark). */
    val markSelf: (String?) -> Unit,
    /** 回放: a speaker's label was tapped. */
    val renameSpeaker: (TranscriptSegmentDto) -> Unit,
)

/**
 * Runs [onJump] each time [request] changes after this first composes — the
 * guide bar's "Open the transcript". The value it arrives with is taken as
 * already handled, so coming back to the page does not replay an old request.
 */
@Composable
private fun GuideJumpEffect(request: Int, onJump: () -> Unit) {
    var handled by remember { mutableIntStateOf(request) }
    val jump = rememberUpdatedState(onJump)
    LaunchedEffect(request) {
        if (request == handled) return@LaunchedEffect
        handled = request
        jump.value()
    }
}

/** A jump the transcript has to scroll to. [serial] so the same turn twice is still two requests. */
@Immutable
private data class JumpRequest(val turn: Int = -1, val serial: Int = 0)

/**
 * Which turn each finding starts in, for the 💡 lines — by index into the turns.
 * A finding before the first turn belongs to the first turn (iOS
 * `annotations`).
 */
internal fun findingsByTurn(findings: List<FindingRow>, startsMs: List<Long>): Map<Int, List<FindingRow>> {
    val byTurn = linkedMapOf<Int, MutableList<FindingRow>>()
    for (finding in findings) {
        val turn = TranscriptAnchor.turnIndex(finding.atMs, startsMs)
        if (turn >= 0) byTurn.getOrPut(turn) { mutableListOf() } += finding
    }
    return byTurn
}

/**
 * Everything a query produces, plus the one lookup that turns a hit into
 * somewhere to scroll.
 *
 * [hits] is flat and in document order, because that is what `n of N` counts and
 * what the chevrons walk. [byTurn] is the same hits grouped, handed to each turn
 * so it can tint its own words without re-scanning the whole transcript, while
 * the flat list stays the thing the counter counts. [turnIndexById] is not about
 * the query at all — it is how a hit's segment becomes a lazy-list index.
 */
@Immutable
private class TranscriptMatches(
    val hits: List<TranscriptSearch.Hit>,
    val byTurn: Map<String, List<TranscriptSearch.Hit>>,
    val turnIndexById: Map<String, Int>,
)

/**
 * Run [query] over [segments], keeping everything that does not depend on the
 * query out of the per-keystroke path.
 *
 * The transcript is mapped into the shape the search engine reads once per
 * recording rather than once per keystroke: the search runs on every character
 * typed, and re-copying the whole transcript each time would be the only
 * expensive thing on this screen.
 */
@Composable
private fun rememberTranscriptMatches(
    segments: List<TranscriptSegmentDto>,
    query: String,
): TranscriptMatches {
    val searchable = remember(segments) {
        segments.map { segment ->
            TranscriptSegment(
                id = segment.id,
                source = segment.source,
                speaker = segment.speaker,
                text = segment.text,
                isFinal = segment.isFinal,
                startMs = segment.startMs,
                endMs = segment.endMs,
            )
        }
    }
    val turnIndexById = remember(segments) {
        segments.withIndex().associate { (index, segment) -> segment.id to index }
    }
    val hits = remember(searchable, query) { TranscriptSearch.hits(searchable, query) }
    return remember(hits, turnIndexById) {
        TranscriptMatches(
            hits = hits,
            byTurn = hits.groupBy { it.segmentId },
            turnIndexById = turnIndexById,
        )
    }
}

/**
 * Following the playhead, and the gestures that arm and disarm it.
 *
 * The follow scrolls once per turn change, not once per tick, which is what
 * keying the effect on the turn index rather than on the clock buys; and only
 * while the transcript is the page that is up — coming back to it while the
 * audio plays is itself a turn change for this effect, so the page catches up.
 *
 * A seek is not the same question as following. Following asks whether the app
 * may move the page while nobody asked it to, and while paused the answer is
 * no; a seek *is* the asking, so it takes the reader to the turn
 * unconditionally — paused as much as playing, which is the whole of dragging
 * the timeline to a point to read what was said at it (iOS #381). Unanimated:
 * a scrub seeks on every frame, and animations that pile up read as lag.
 *
 * The distinction that has to be right is *user* scroll versus programmatic
 * scroll, and `interactionSource` is exactly that line — a programmatic scroll
 * emits no drag interaction, so the follow cannot switch itself off.
 *
 * Reports through [onFollowChange] rather than owning the flag, because search
 * and jumps turn it off too: there is one answer to "is this list following the
 * audio" and it lives in [DetailBody].
 */
@Composable
private fun FollowPlayheadEffects(
    scroll: TranscriptScroll,
    followsAudio: Boolean,
    isPlaying: Boolean,
    seekGeneration: Int,
    currentIndex: Int,
    visible: Boolean,
    onFollowChange: (Boolean) -> Unit,
) {
    val listState = scroll.listState
    LaunchedEffect(listState) {
        listState.interactionSource.interactions.collect { interaction ->
            if (interaction is DragInteraction.Start) onFollowChange(false)
        }
    }

    LaunchedEffect(isPlaying) {
        // Pausing does not re-arm: the reader is probably about to scroll.
        if (isPlaying) onFollowChange(true)
    }

    // Read at the moment the seek lands, not when the effect was keyed: the
    // position and the generation move in the same state update.
    val latestIndex = rememberUpdatedState(currentIndex)
    LaunchedEffect(seekGeneration) {
        if (seekGeneration == 0) return@LaunchedEffect
        onFollowChange(true)
        val turn = latestIndex.value
        if (turn >= 0) scroll.snapToTurn(turn)
    }

    LaunchedEffect(currentIndex, followsAudio, isPlaying, visible) {
        if (!visible || !followsAudio || !isPlaying || currentIndex < 0) return@LaunchedEffect
        scroll.toTurn(currentIndex)
    }
}

/**
 * A jump from the report, scrolled to once the transcript is on screen.
 * Unanimated: the page has just changed under the reader, and a scroll
 * animating on top of that reads as the page sliding about.
 */
@Composable
private fun JumpScrollEffect(scroll: TranscriptScroll, request: JumpRequest) {
    LaunchedEffect(request.serial) {
        if (request.serial == 0 || request.turn < 0) return@LaunchedEffect
        // A frame for the transcript page to be composed in place of the summary.
        withFrameNanos { }
        scroll.snapToTurn(request.turn)
    }
}

/**
 * Closing the field clears the query, because a search that is out of sight must
 * not leave the transcript highlighted — the reader has no bar left to explain
 * the tint, or to clear it with.
 */
@Composable
private fun ClearQueryOnCloseEffect(searching: Boolean, onQueryChange: (String) -> Unit) {
    LaunchedEffect(searching) { if (!searching) onQueryChange("") }
}

/**
 * A new query starts again from the top hit and takes the reader there.
 *
 * The jump gives the playhead up for the same reason a chevron does — see
 * [DetailBody]: somebody taken to a match is reading, and the next turn change
 * would otherwise scroll the page off the hit they just asked for.
 */
@Composable
private fun JumpToFirstHitEffect(
    scroll: TranscriptScroll,
    query: String,
    matches: TranscriptMatches,
    onCurrentHitChange: (Int) -> Unit,
    onReleaseFollow: () -> Unit,
) {
    LaunchedEffect(query) {
        onCurrentHitChange(0)
        val first = matches.hits.firstOrNull() ?: return@LaunchedEffect
        onReleaseFollow()
        scroll.toHit(first, matches.turnIndexById)
    }
}

/** The transcript as the page draws it: the turns, what each is labelled, and the 💡 lines under them. */
@Immutable
private class TranscriptContent(
    val segments: List<TranscriptSegmentDto>,
    /** [segments]' speaker labels, index for index. */
    val labels: List<String>,
    /** Segment id → the findings that start in it. */
    val annotations: Map<String, List<FindingRow>>,
    /**
     * Drawn instead of the one-line "no transcript" when there are no turns
     * and the recording is long enough for that to be a failure — see
     * [EmptyTranscriptState].
     */
    val empty: (@Composable () -> Unit)? = null,
)

/**
 * The transcript page: the turns, the hold-for-2× bands at either edge, and
 * the pill that says 2× is on.
 *
 * The hold lives on the page rather than on strips drawn over it, the lesson
 * iOS learned the hard way: a strip that *might* want the touch takes it away
 * from the scroll underneath, which is how 44pt of each edge stopped scrolling
 * at all there. Here the page watches the touch on the way down to the list
 * (the `Initial` pass) and only claims it once the press has lasted — a finger
 * already on its way fails the press and the list scrolls as it always did.
 */
@Composable
private fun TranscriptPage(
    content: TranscriptContent,
    scroll: TranscriptScroll,
    decoration: TurnDecoration,
    lit: TurnFlash,
    isHoldingTwoX: Boolean,
    onHoldTwoX: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val latestHoldTwoX = rememberUpdatedState(onHoldTwoX)
    // Set by the hold itself, synchronously, so a turn's long-press menu — whose
    // own timer runs out just after the hold engages — knows the press was
    // somebody asking for 2× rather than for the menu.
    var edgeHeld by remember { mutableStateOf(false) }
    val band = with(LocalDensity.current) { EDGE_BAND.toPx() }
    Box(
        modifier = modifier.pointerInput(decoration.isSeekable, band) {
            // No audio, nothing to speed up.
            if (!decoration.isSeekable) return@pointerInput
            detectEdgeHold(band) { holding ->
                edgeHeld = holding
                latestHoldTwoX.value(holding)
            }
        },
    ) {
        TranscriptList(
            content = content,
            scroll = scroll,
            decoration = decoration,
            lit = lit,
            canOpenMenu = { !edgeHeld },
            modifier = Modifier.fillMaxSize(),
        )
        if (decoration.isSeekable) EdgeZones()
        if (isHoldingTwoX) {
            TwoXPill(
                Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 8.dp),
            )
        }
    }
}

/**
 * Hold a band at either edge for 2×, released on let-go — YouTube's gesture,
 * on the only part of this screen with room for it. iOS `twoXHold`.
 *
 * Watches on the `Initial` pass, so it sees the touch before the list does,
 * and consumes nothing until the press has lasted [EDGE_HOLD_MS] without moving
 * past the touch slop: before that, a finger on its way is a scroll and is left
 * entirely to the list. Once it holds, it claims the rest of the gesture — the
 * list does not scroll and the turn under it does not take the release as a
 * tap — and the `finally` is what makes the release unmissable: a gesture that
 * is cancelled, or a page that goes away mid-hold, still lets go of 2×.
 */
private suspend fun PointerInputScope.detectEdgeHold(band: Float, onHold: (Boolean) -> Unit) {
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        val width = size.width
        val inBand = width > 0 && (down.position.x < band || down.position.x > width - band)
        if (!inBand) return@awaitEachGesture
        val slop = viewConfiguration.touchSlop
        val endedEarly = withTimeoutOrNull(EDGE_HOLD_MS) {
            var ended = false
            while (!ended) {
                val change = awaitPointerEvent(PointerEventPass.Initial)
                    .changes.firstOrNull { it.id == down.id }
                ended = change == null || !change.pressed ||
                    (change.position - down.position).getDistance() > slop
            }
            true
        }
        if (endedEarly != null) return@awaitEachGesture
        onHold(true)
        try {
            do {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                event.changes.forEach { it.consume() }
            } while (event.changes.any { it.pressed })
        } finally {
            onHold(false)
        }
    }
}

/**
 * The two bands, for TalkBack only: they draw nothing and take no touches (the
 * hold is on the page — see [TranscriptPage]), but a screen reader user
 * exploring the page learns the gesture is there, as iOS's strips say.
 */
@Composable
private fun BoxScope.EdgeZones() {
    val label = stringResource(R.string.transcript_two_x_zone) + ". " +
        stringResource(R.string.transcript_two_x_hint)
    listOf(Alignment.CenterStart, Alignment.CenterEnd).forEach { edge ->
        Box(
            Modifier
                .align(edge)
                .fillMaxHeight()
                .width(EDGE_BAND)
                .semantics { contentDescription = label },
        )
    }
}

/**
 * What YouTube shows while the same gesture is held: a small mark saying the
 * speed is not the one you chose, so a release is obviously what ends it. A
 * plain box rather than a `Surface`, which would take touches — it appears
 * exactly where the reader is already pressing.
 */
@Composable
private fun TwoXPill(modifier: Modifier = Modifier) {
    Row(
        modifier = modifier
            .clip(CircleShape)
            .background(MaterialTheme.colorScheme.background)
            .border(0.5.dp, MaterialTheme.colorScheme.outlineVariant, CircleShape)
            .clearAndSetSemantics {}
            .padding(horizontal = 10.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = rateLabel(PlaybackController.HELD_RATE),
            style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
            color = MaterialTheme.colorScheme.onSurface,
        )
        Icon(
            Icons.Default.PlayArrow,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.size(14.dp),
        )
    }
}

/**
 * The scroll itself: one continuous column, the way the desktop reads a
 * transcript — turn after turn separated by whitespace. No header, no cards:
 * the title is in the top bar, the analysis is on the report page, and here it
 * appears only as a 💡 line under the turn a finding starts in.
 *
 * Turn *n* is item *n*, which is what [TranscriptScroll] scrolls by; the one
 * other item, the "no transcript" line, only exists when there are no turns.
 */
@Composable
private fun TranscriptList(
    content: TranscriptContent,
    scroll: TranscriptScroll,
    decoration: TurnDecoration,
    lit: TurnFlash,
    canOpenMenu: () -> Boolean,
    modifier: Modifier = Modifier,
) {
    val flash = rememberTurnFlash(FLASH_HOLD_MS)
    val segments = content.segments
    // Ids key the rows so a turn keeps its state across a change elsewhere in
    // the list — but a duplicate key crashes a LazyColumn, and nothing upstream
    // promises unique ids, so a transcript that has one falls back to positions.
    val idsUnique = remember(segments) { segments.mapTo(HashSet()) { it.id }.size == segments.size }

    LazyColumn(
        state = scroll.listState,
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        if (segments.isEmpty()) {
            item(contentType = EMPTY_CONTENT_TYPE) {
                val empty = content.empty
                if (empty != null) {
                    empty()
                } else {
                    Text(
                        text = stringResource(R.string.detail_no_transcript),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 6.dp),
                    )
                }
            }
        }
        items(
            count = segments.size,
            key = { index -> if (idsUnique) segments[index].id else index },
            contentType = { TURN_CONTENT_TYPE },
        ) { index ->
            val segment = segments[index]
            // Remembered per turn, so a playhead move that recomposes the list
            // re-creates no turn's handlers and leaves every turn but the two
            // whose `isCurrent` flipped to skip.
            val seekable = decoration.isSeekable
            val onSeek = decoration.onSeek
            val onRename = decoration.onRename
            val actions = remember(segment, seekable, onSeek, onRename, canOpenMenu, flash, lit) {
                TurnActions(
                    canOpenMenu = canOpenMenu,
                    onTap = {
                        onSeek(segment.startMs)
                        flash.light(segment.id)
                    },
                    onFinding = { finding ->
                        // Goes to the finding's own moment, which may be inside the turn.
                        if (seekable) onSeek(finding.atMs)
                        lit.light(segment.id)
                    },
                    onRename = { onRename(segment) },
                )
            }
            TranscriptTurn(
                turn = TurnView(
                    label = content.labels[index],
                    segment = segment,
                    isCurrent = index == decoration.currentIndex,
                    wash = TurnWash(isFlashing = flash.isFlashing(segment.id), isLit = lit.isFlashing(segment.id)),
                    enabled = decoration.isSeekable,
                    hits = decoration.matches.byTurn[segment.id].orEmpty(),
                    activeHit = decoration.activeHit,
                    findings = content.annotations[segment.id].orEmpty(),
                ),
                actions = actions,
            )
        }
    }
}

private const val TURN_CONTENT_TYPE = "turn"
private const val EMPTY_CONTENT_TYPE = "empty"

/**
 * Which turn is washed with colour right now, and the timer that takes it away.
 *
 * One object rather than a bare id plus a coroutine at the call site because the
 * timer needs a guard: a second light elsewhere, landing inside the first one's
 * hold, must not have its own wash cancelled by the first one's timer coming
 * due. Guarding on the id is what makes the late timer a no-op.
 *
 * Two of them: the tap's acknowledgement (a quarter of a second) and a jump's
 * "here it is" (two seconds — long enough for the eye to find it).
 */
@Stable
private class TurnFlash(private val scope: CoroutineScope, private val holdMs: Long) {
    private var flashed by mutableStateOf<String?>(null)

    /** Whether [segmentId] is the turn currently lit. */
    fun isFlashing(segmentId: String): Boolean = flashed == segmentId

    /** Light [segmentId], and put it out again once the hold is up. */
    fun light(segmentId: String) {
        flashed = segmentId
        scope.launch {
            delay(holdMs)
            if (flashed == segmentId) flashed = null
        }
    }
}

@Composable
private fun rememberTurnFlash(holdMs: Long): TurnFlash {
    val scope = rememberCoroutineScope()
    return remember(scope, holdMs) { TurnFlash(scope, holdMs) }
}

/**
 * `n of N` and the two chevrons, pinned under the transcript while a query is
 * live and gone the moment it is cleared.
 *
 * Pinned rather than scrolled for the same reason the player above it is:
 * walking hits is the one activity on this screen where the control and the
 * thing it moves cannot be the same piece of paper. The transcript scrolls under
 * it; the counter stays where the thumb left it.
 *
 * Up and down, not left and right — the transcript is one column, and the
 * previous match is above the thumb rather than behind it.
 *
 * The chevrons stay in place, disabled, when nothing matched. Taking them away
 * would move the "No matches" text sideways on the keystroke that lost the last
 * hit, and a control that leaves the screen as you are reaching for it is worse
 * than one that is plainly unavailable.
 */
@Composable
private fun MatchBar(
    hits: List<TranscriptSearch.Hit>,
    currentHit: Int,
    onStep: (Int) -> Unit,
) {
    HorizontalDivider()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 20.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = if (hits.isEmpty()) {
                stringResource(R.string.transcript_search_empty)
            } else {
                stringResource(
                    R.string.transcript_search_position,
                    currentHit.coerceAtMost(hits.size - 1) + 1,
                    hits.size,
                )
            },
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.weight(1f))
        IconButton(onClick = { onStep(-1) }, enabled = hits.isNotEmpty()) {
            Icon(
                Icons.Default.KeyboardArrowUp,
                stringResource(R.string.transcript_search_previous),
            )
        }
        IconButton(onClick = { onStep(1) }, enabled = hits.isNotEmpty()) {
            Icon(
                Icons.Default.KeyboardArrowDown,
                stringResource(R.string.transcript_search_next),
            )
        }
    }
}

/**
 * Where a chevron leaves the counter: one step from [current], wrapping at both
 * ends, or null when there is no hit to walk to.
 *
 * [current] is clamped before it is stepped because the hit list is rebuilt on
 * every keystroke and may have shrunk under the index since it was set.
 */
private fun stepHit(current: Int, delta: Int, total: Int): Int? {
    if (total <= 0) return null
    val from = current.coerceAtMost(total - 1)
    return (from + delta + total) % total
}

/**
 * How to scroll to the *n*th turn of the conversation — which is item *n* of
 * the list (see [TranscriptList]).
 *
 * The one place the anchor is applied, so following the playhead, a seek, a
 * jump from the report and walking search hits cannot drift apart about where
 * "here" is on screen.
 */
@Stable
private class TranscriptScroll(val listState: LazyListState) {

    /** Turn [turn] to the upper third of the viewport, animated. */
    suspend fun toTurn(turn: Int) {
        listState.animateScrollToItem(index = turn, scrollOffset = anchorOffset())
    }

    /**
     * The same, at once — for a seek (a scrub emits one per frame, and
     * animations that pile up read as lag) and for a jump (the page has just
     * changed under the reader).
     *
     * Waits for the list to have a height first: straight after a page switch
     * it has not been measured, and an anchor worked out against zero would put
     * the turn flush against the top.
     */
    suspend fun snapToTurn(turn: Int) {
        withTimeoutOrNull(MEASURE_WAIT_MS) {
            snapshotFlow { listState.layoutInfo.viewportSize.height }.first { it > 0 }
        }
        listState.scrollToItem(index = turn, scrollOffset = anchorOffset())
    }

    /**
     * Put a hit on screen: the turn it is in, a third of the way down, animated.
     *
     * By turn rather than by character — a `LazyListState` addresses items, and
     * a turn is the smallest thing it can be asked for. That is the right grain
     * anyway: the reader needs the sentence around the word, not the word alone.
     */
    suspend fun toHit(hit: TranscriptSearch.Hit, turnIndexById: Map<String, Int>) {
        val turn = turnIndexById[hit.segmentId] ?: return
        toTurn(turn)
    }

    /** Negative, so the turn lands a third of the way down rather than flush against the top. */
    private fun anchorOffset(): Int = -(listState.layoutInfo.viewportSize.height * FOLLOW_ANCHOR).toInt()
}

/**
 * How each turn in the list is drawn, and what a tap on one does.
 *
 * Which turn is current, whether taps do anything at all, what the query matched
 * and which match is the live one are four answers that [TranscriptList] never
 * reads for itself — it passes every one of them straight through to the turns.
 * A data class rather than a loose bundle so a render that changed none of them
 * still lets the list skip.
 */
@Stable
private data class TurnDecoration(
    val currentIndex: Int,
    val isSeekable: Boolean,
    val matches: TranscriptMatches,
    val activeHit: TranscriptSearch.Hit?,
    val onSeek: (Long) -> Unit,
    /** A speaker's label was tapped: rename them. */
    val onRename: (TranscriptSegmentDto) -> Unit,
)

/** The two washes a turn can be under. See [TurnFlash]. */
@Immutable
private data class TurnWash(val isFlashing: Boolean, val isLit: Boolean)

/** Everything one turn draws: its words, its label, and what is marked on it. */
@Immutable
private data class TurnView(
    val label: String,
    val segment: TranscriptSegmentDto,
    /** The playhead is inside this turn: its speaker label goes blue. */
    val isCurrent: Boolean,
    val wash: TurnWash,
    /** Whether a tap can seek — false when there is no audio to move. */
    val enabled: Boolean,
    val hits: List<TranscriptSearch.Hit>,
    val activeHit: TranscriptSearch.Hit?,
    /** The findings that start in this turn, for its 💡 lines. */
    val findings: List<FindingRow>,
)

/** What a turn does when it is touched. */
@Immutable
private class TurnActions(
    /** False while an edge hold is on, so the hold does not also open the menu. */
    val canOpenMenu: () -> Boolean,
    val onTap: () -> Unit,
    val onFinding: (FindingRow) -> Unit,
    /** The speaker label's tap: rename this speaker. */
    val onRename: () -> Unit,
)

/**
 * One turn of the conversation, and the gestures on it.
 *
 * The split follows iOS: a tap moves the audio, a long press opens the menu that
 * copies or shares this turn. `onLongClickLabel` is what tells TalkBack the
 * gesture is there, since nobody discovers a long press on their own.
 *
 * Disabled — not just inert — when there is nothing to seek: a paragraph that
 * flashed while the player stayed put would be a lie about what just happened.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TranscriptTurn(turn: TurnView, actions: TurnActions) {
    val label = turn.label
    val segment = turn.segment
    val wash = turn.wash
    val enabled = turn.enabled
    val hits = turn.hits
    val activeHit = turn.activeHit
    val canOpenMenu = actions.canOpenMenu
    val onTap = actions.onTap
    val onFinding = actions.onFinding
    var menuOpen by remember { mutableStateOf(false) }
    val highlight = MaterialTheme.colorScheme.primary
    val text = remember(segment.text, hits, activeHit, highlight) {
        highlightedTurnText(segment.text, hits, activeHit, highlight)
    }
    val litWash = washColor(wash.isLit, LIT_ALPHA, LIT_IN_MS, LIT_OUT_MS)
    val flashWash = washColor(wash.isFlashing, FLASH_ALPHA, FLASH_IN_MS, FLASH_OUT_MS)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(MaterialTheme.shapes.small)
            .background(litWash)
            .background(flashWash)
            // The menu does not need a player, so the long press stays live even
            // when there is nothing to seek; only the tap goes quiet.
            .combinedClickable(
                onClick = { if (enabled) onTap() },
                onClickLabel = stringResource(R.string.transcript_seek_here),
                onLongClick = { if (canOpenMenu()) menuOpen = true },
                onLongClickLabel = stringResource(R.string.transcript_segment_actions),
            )
            .padding(horizontal = 6.dp, vertical = 4.dp),
    ) {
        TurnHeading(label = label, startMs = segment.startMs, isCurrent = turn.isCurrent, onRename = actions.onRename)
        SelectionContainer {
            Text(text = text, style = MaterialTheme.typography.bodyLarge)
        }
        turn.findings.forEach { finding ->
            FindingNote(finding = finding, onTap = { onFinding(finding) })
        }
        TurnActionsMenu(
            expanded = menuOpen,
            onDismiss = { menuOpen = false },
            segment = segment,
            label = label,
        )
    }
}

/**
 * The speaker, the timecode, and the only mark the playhead leaves in the
 * transcript.
 *
 * The speaker label goes **blue while the audio is inside this turn** — the
 * same rule as the live screen and iOS, where blue means "this is happening
 * now". On a finished recording nothing is happening until somebody presses
 * play, and then exactly one turn is. The timecode stays a plain tertiary
 * numeral: it is one of dozens on the screen, and colouring every one of them
 * would spend the signal on furniture.
 */
@Composable
private fun TurnHeading(label: String, startMs: Long, isCurrent: Boolean, onRename: () -> Unit) {
    val renameLabel = stringResource(R.string.result_rename_speaker_named, label)
    Row(verticalAlignment = Alignment.CenterVertically) {
        // Tapping the name renames the speaker — every line of theirs, 評分's
        // switch and 後續行動's headings follow (iOS 回放).
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
            color = if (isCurrent) {
                MaterialTheme.colorScheme.primary
            } else {
                MaterialTheme.colorScheme.onSurfaceVariant
            },
            modifier = Modifier
                .clip(MaterialTheme.shapes.small)
                .clickable(onClickLabel = renameLabel, role = Role.Button, onClick = onRename)
                .padding(vertical = 2.dp),
        )
        Spacer(Modifier.width(8.dp))
        Text(
            text = formatClock(startMs),
            style = ParleyTextStyles.caption2.copy(fontFeatureSettings = "tnum"),
            color = MaterialTheme.colorScheme.outline,
        )
    }
}

/**
 * The analysis as a margin note: a finding that starts in this turn, in
 * secondary ink under the words, behind a lightbulb. Tapping it goes to the
 * finding's own moment and lights the turn. iOS `annotation(_:in:)`.
 */
@Composable
private fun FindingNote(finding: FindingRow, onTap: () -> Unit) {
    val description = stringResource(R.string.transcript_highlight, finding.title)
    Row(
        modifier = Modifier
            .padding(top = 4.dp)
            .clip(MaterialTheme.shapes.small)
            .clickable(onClick = onTap)
            .clearAndSetSemantics { contentDescription = description }
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(
            imageVector = TranscriptIcons.Lightbulb,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier
                .padding(top = 2.dp)
                .size(14.dp),
        )
        Text(
            text = finding.title,
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Normal),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/**
 * The colour behind a turn: the tap's quick flash (in fast and out slow), and
 * the softer, longer wash a jump from the report leaves.
 *
 * The flash is the whole acknowledgement of a tap: a tap on a paragraph produces
 * no other visible change when the audio is already near it, and without one
 * the gesture reads as not having registered. It is a wash of the primary
 * colour behind the text rather than a colour change in it — the transcript is
 * a page of prose in one weight, and re-weighting a paragraph inside it makes
 * the page look mis-set.
 */
@Composable
private fun washColor(active: Boolean, alpha: Float, inMs: Int, outMs: Int): Color {
    val tint = MaterialTheme.colorScheme.primary.copy(alpha = alpha)
    val color by animateColorAsState(
        targetValue = if (active) tint else Color.Transparent,
        animationSpec = tween(durationMillis = if (active) inMs else outMs),
        label = "turnWash",
    )
    return color
}

/**
 * The turn's words with its search hits tinted, or the words alone when the
 * query found nothing in this one.
 *
 * Search hits are a wash of colour behind the glyphs rather than bold or a
 * colour change in the words. The transcript is a page of prose in one weight,
 * and re-weighting words inside it makes the paragraph look mis-set — a tint
 * leaves the text reading exactly as it does unsearched, which matters because
 * every other hit stays on screen while the reader works through them.
 *
 * Two strengths. Every hit gets the pale one, so the reader can see how the
 * matches are spread down the page; the current one gets twice that, so `n of N`
 * is pointing at something findable without needing a second kind of mark.
 *
 * Deliberately not a `@Composable`: it is a pure mapping from text plus hits to
 * spans, which is what lets the call site `remember` it against exactly those
 * inputs and do no work on the keystrokes that did not change this turn.
 */
private fun highlightedTurnText(
    text: String,
    hits: List<TranscriptSearch.Hit>,
    activeHit: TranscriptSearch.Hit?,
    highlight: Color,
): AnnotatedString {
    if (hits.isEmpty()) return AnnotatedString(text)
    return buildAnnotatedString {
        append(text)
        for (hit in hits) {
            val alpha = if (hit == activeHit) HIT_ACTIVE_ALPHA else HIT_ALPHA
            addStyle(
                SpanStyle(background = highlight.copy(alpha = alpha)),
                start = hit.start,
                end = hit.endExclusive,
            )
        }
    }
}

/**
 * The long press's menu: this turn, copied or shared *with* its speaker and
 * timecode.
 *
 * Selecting the words by hand can never reach those two — they are separate
 * `Text`s — which is why the turn-level action exists at all.
 */
@Composable
private fun TurnActionsMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    segment: TranscriptSegmentDto,
    label: String,
) {
    val context = LocalContext.current
    val clipLabel = stringResource(R.string.transcript_clip_label)
    val shareTitle = stringResource(R.string.transcript_share_title)

    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        DropdownMenuItem(
            text = { Text(stringResource(R.string.transcript_copy_segment)) },
            onClick = {
                onDismiss()
                TranscriptClipboard.write(
                    context,
                    TranscriptClipboard.plainText(segment, label),
                    clipLabel,
                )
            },
        )
        DropdownMenuItem(
            text = { Text(stringResource(R.string.action_share)) },
            leadingIcon = { Icon(Icons.Default.Share, contentDescription = null) },
            onClick = {
                onDismiss()
                TranscriptClipboard.share(
                    context,
                    TranscriptClipboard.plainText(segment, label),
                    shareTitle,
                )
            },
        )
    }
}

/**
 * The turn the playhead is inside: the last one that has started, or -1 before
 * the first.
 *
 * Deliberately by `startMs` alone rather than by the `startMs…endMs` range. The
 * ranges have gaps — a pause between turns belongs to neither — and during a
 * pause the turn that was just spoken is the one a reader's eye is on, so it
 * keeps the mark rather than handing it back to nobody.
 */
internal fun currentTurnIndex(segments: List<TranscriptSegmentDto>, positionMs: Long): Int {
    var found = -1
    for ((index, segment) in segments.withIndex()) {
        if (segment.startMs <= positionMs) found = index else break
    }
    return found
}

/**
 * [currentTurnIndex] by binary search, for [starts] already in non-decreasing
 * order (the caller checks once per transcript) — where the two always agree:
 * the last turn that has started, or -1 before the first. The playhead asks
 * twenty times a second, and an hour's transcript is a thousand turns.
 */
internal fun currentTurnIndexSorted(starts: List<Long>, positionMs: Long): Int {
    var low = 0
    var high = starts.size - 1
    var found = -1
    while (low <= high) {
        val mid = (low + high) ushr 1
        if (starts[mid] <= positionMs) {
            found = mid
            low = mid + 1
        } else {
            high = mid - 1
        }
    }
    return found
}

/** The glyph the core icon set lacks — see [LibraryIcons] for why these are drawn by hand. */
private object TranscriptIcons {

    /** An outlined lightbulb — a finding's margin note (iOS `lightbulb`). */
    val Lightbulb: ImageVector by lazy {
        ImageVector.Builder(
            name = "Lightbulb",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).addPath(
            pathData = addPathNodes(
                "M9,21c0,0.55 0.45,1 1,1h4c0.55,0 1,-0.45 1,-1v-1L9,20v1z" +
                    "M12,2C8.14,2 5,5.14 5,9c0,2.38 1.19,4.47 3,5.74L8,17c0,0.55 0.45,1 1,1h6" +
                    "c0.55,0 1,-0.45 1,-1v-2.26c1.81,-1.27 3,-3.36 3,-5.74 0,-3.86 -3.14,-7 -7,-7z" +
                    "M14.85,13.1l-0.85,0.6L14,16h-4v-2.3l-0.85,-0.6C7.8,12.16 7,10.63 7,9" +
                    "c0,-2.76 2.24,-5 5,-5s5,2.24 5,5c0,1.63 -0.8,3.16 -2.15,4.1z",
            ),
            fill = SolidColor(Color.Black),
        ).build()
    }
}

/** Where a followed turn lands in the viewport: a third of the way down. */
private const val FOLLOW_ANCHOR = 0.3f

/** How long [TranscriptScroll.snapToTurn] waits for a freshly shown list to be measured. */
private const val MEASURE_WAIT_MS = 1_000L

/** Every hit, and then the one `n of N` is pointing at, at twice the strength. */
private const val HIT_ALPHA = 0.25f
private const val HIT_ACTIVE_ALPHA = 0.50f

/** A tapped turn's acknowledgement. */
private const val FLASH_ALPHA = 0.20f
private const val FLASH_IN_MS = 100
private const val FLASH_OUT_MS = 200
private const val FLASH_HOLD_MS = 250L

/** A jump's "here it is" — iOS washes the turn at 12% for about two seconds. */
private const val LIT_ALPHA = 0.12f
private const val LIT_IN_MS = 150
private const val LIT_OUT_MS = 600
private const val LIT_HOLD_MS = 2_000L

/** The width of the hold-for-2× band at either edge — iOS `edgeBand`, 44pt. */
private val EDGE_BAND = 44.dp

/** How long a press in a band has to last to be a hold — iOS's 0.35 s. */
private const val EDGE_HOLD_MS = 350L
