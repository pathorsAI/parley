package com.pathors.parley.ui

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.pathors.parley.AppContainer
import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.cloud.CloudException
import com.pathors.parley.cloud.CloudFolder
import com.pathors.parley.cloud.CloudOrg
import com.pathors.parley.cloud.CloudUser
import com.pathors.parley.cloud.HostedQuota
import com.pathors.parley.cloud.RecordingSummary
import com.pathors.parley.feedback.FeedbackTrigger
import com.pathors.parley.feedback.ProblemSignals
import com.pathors.parley.feedback.RecordingContext
import com.pathors.parley.kit.CloudMeetingDraft
import com.pathors.parley.kit.GettingStartedState
import com.pathors.parley.kit.GettingStartedStep
import com.pathors.parley.kit.LapMotion
import com.pathors.parley.kit.MeetingDraftSchedule
import com.pathors.parley.kit.SampleManifest
import com.pathors.parley.kit.TranscriptSearch
import com.pathors.parley.library.FolderDirectory
import com.pathors.parley.library.FolderFilter
import com.pathors.parley.library.FolderScope
import com.pathors.parley.library.LibraryFolders
import com.pathors.parley.library.MovePlan
import com.pathors.parley.library.MoveRules
import com.pathors.parley.library.SaveDestination
import com.pathors.parley.meeting.ImportNotice
import com.pathors.parley.playback.AudioDownloadState
import com.pathors.parley.playback.AudioDownloads
import com.pathors.parley.screenshot.DemoMode
import com.pathors.parley.upload.PendingUpload
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * What went wrong loading the library. The screen owns the copy for each case.
 *
 * [FORBIDDEN] only happens in an organization's library: signed in, but no
 * longer allowed to read it — removed from the team since the scope was picked.
 */
enum class HomeError { NETWORK, SERVER, SIGNED_OUT, FORBIDDEN }

/**
 * Why account deletion did not happen. The sheet owns the copy for each case.
 *
 * [OWNS_ORGANIZATIONS] is deliberately its own case: it is the only one the user
 * can do something about, and telling them to "try again" would be a lie.
 */
enum class DeleteAccountError { OWNS_ORGANIZATIONS, FAILED }

/**
 * Why one recording did not get deleted. The screen owns the copy for each case.
 *
 * [FORBIDDEN] is its own case for the same reason [DeleteAccountError] splits
 * out organization ownership: a 403 means this account is not allowed to delete
 * that row — it belongs to an organization, or it was shared in — and "try
 * again" would send the user round a loop that can never close.
 */
enum class DeleteRecordingError {
    FORBIDDEN,

    /**
     * A 403 from an organization's library, which means something narrower:
     * the server lets the uploader and the org's owners and admins delete a
     * shared recording, and this account is none of those.
     */
    FORBIDDEN_IN_ORG,
    FAILED,
}

/**
 * Why a library action other than delete did not happen. The screen owns the
 * copy; the organization's name travels with the cases that say it, because
 * "you can't share to that team" without naming the team is a riddle.
 */
sealed interface LibraryActionError {
    /** A folder move that did not land. The row is still where it was. */
    data object MoveFailed : LibraryActionError

    /** A 403 moving an org recording between the org's folders. */
    data class MoveForbidden(val orgName: String) : LibraryActionError

    /** A 403 sharing into an organization. */
    data class ShareForbidden(val orgName: String) : LibraryActionError

    /** Sharing did not happen; nothing changed. */
    data object ShareFailed : LibraryActionError

    /**
     * "Move to organization" got half-way: the copy is in the org, and the
     * personal original could not be deleted. Nothing is lost — there are two
     * copies — and saying "move failed" would send someone to do it again and
     * make a third.
     */
    data class OriginalKept(val orgName: String) : LibraryActionError

    /**
     * A 403 renaming or deleting an org folder. Not a fault but the org's rule
     * — only the folder's creator or an admin may change it — and saying so
     * tells the user who can.
     */
    data object FolderForbidden : LibraryActionError

    /** A folder create, rename or delete that did not land; nothing changed. */
    data object FolderFailed : LibraryActionError
}

/**
 * The library screen's state: what the cloud has, what is still waiting to get
 * there, and the account details behind the avatar button.
 *
 * The pending queue is read from disk rather than mirrored in memory, because the
 * uploader mutates it from its own coroutines — the file system is the single
 * source of truth for "what has not reached the cloud yet".
 */
class HomeViewModel(private val container: AppContainer) : ViewModel() {

    data class UiState(
        val loading: Boolean = true,
        val recordings: List<RecordingSummary> = emptyList(),
        val pending: List<PendingUpload> = emptyList(),
        /** "Upload now" or a retry asked for on this screen is running. */
        val uploading: Boolean = false,
        /**
         * An upload pass is running that this screen did not start — the one
         * a finished meeting left in the background, the system job, a
         * network coming back. See [watchUploads].
         */
        val syncing: Boolean = false,
        /** The last upload pass stopped on a 402: the queue waits for the quota to reset. */
        val waitingForQuota: Boolean = false,
        val error: HomeError? = null,
        /**
         * Recording ids with a `DELETE` in flight. A set rather than a single
         * id: the rows are independent, and one slow delete must not lock the
         * rest of the library.
         */
        val deleting: Set<String> = emptySet(),
        val deleteError: DeleteRecordingError? = null,
        /** Which library is showing: null is personal, anything else an org id. */
        val scopeOrgId: String? = null,
        /** The organizations this account belongs to, each with its role. */
        val orgs: List<CloudOrg> = emptyList(),
        /** The folders of the scope that is showing, in the server's order. */
        val folders: List<CloudFolder> = emptyList(),
        val folderFilter: FolderFilter = FolderFilter.All,
        /** Recording ids with a move or a share in flight — see [deleting]. */
        val busy: Set<String> = emptySet(),
        val actionError: LibraryActionError? = null,
        /**
         * The personal library has come back from the cloud at least once
         * since this screen was built — what the getting-started checklist
         * waits for while its existing-user check is pending.
         */
        val personalLoaded: Boolean = false,
        /**
         * Queued recordings under which "keeps failing to sync — send us
         * diagnostics?" is showing. See [considerSyncPrompts].
         */
        val syncPrompts: Set<String> = emptySet(),
        /**
         * The account's meeting drafts, read-only (#774). Personal only: the
         * cloud keeps drafts per account, not per organization, so an
         * organization's scope has none. Empty when they could not be loaded —
         * a draft list that failed is not worth an error over the library.
         */
        val drafts: List<CloudMeetingDraft> = emptyList(),
    ) {
        val isPersonal: Boolean get() = scopeOrgId == null

        /** Some upload pass is running, this screen's or not: no second "Upload now". */
        val uploadBusy: Boolean get() = uploading || syncing

        /** The organization whose library is showing, when one is. */
        val scopeOrg: CloudOrg? get() = orgs.firstOrNull { it.id == scopeOrgId }
    }

    data class AccountState(
        val loading: Boolean = false,
        val user: CloudUser? = null,
        val quota: HostedQuota? = null,
        val failed: Boolean = false,
        /** True while `DELETE /me` is in flight — the destructive action is disabled. */
        val deleting: Boolean = false,
        val deleteError: DeleteAccountError? = null,
        /**
         * Every place a recording can be filed — the personal folders and each
         * organization's — for the account sheet's "Default save location" and
         * the library's "Move to…" picker.
         */
        val directory: FolderDirectory = FolderDirectory(),
    )

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _account = MutableStateFlow(AccountState())
    val account: StateFlow<AccountState> = _account.asStateFlow()

    /**
     * Demo mode's save location. In memory, like everything else demo mode
     * touches: a screenshot run that wrote the real setting would leave a
     * reviewer's next real recording going somewhere they never chose.
     */
    private val demoDestination = MutableStateFlow(DemoMode.saveDestination())

    /** The "Default save location" setting, as the account sheet shows it. */
    val saveDestination: StateFlow<SaveDestination> = combine(
        DemoMode.enabled,
        container.saveLocation.destination,
        demoDestination,
    ) { demo, stored, inDemo -> if (demo) inDemo else stored }
        .stateIn(viewModelScope, SharingStarted.Eagerly, SaveDestination.PERSONAL_ROOT)

    /** The load in flight, so a scope switch can abandon the one it replaces. */
    private var loadJob: Job? = null

    /**
     * What the rows need to say where each recording's audio is: the downloads
     * in flight or failed, and the store's contents. Two snapshots rather than a
     * per-row lookup, so a row reads a map instead of the disk.
     */
    data class LibraryAudio(
        val active: Map<String, AudioDownloadState> = emptyMap(),
        val onPhone: Set<String> = emptySet(),
    ) {
        fun stateOf(id: String): AudioDownloadState =
            if (SampleManifest.isSample(id)) {
                // Bundled with the app: always here, and nothing to fetch.
                AudioDownloadState.Local
            } else {
                AudioDownloads.stateOf(id, active, onPhone)
            }
    }

    val audio: StateFlow<LibraryAudio> = combine(
        container.audioDownloads.active,
        container.audioDownloads.onPhone,
    ) { active, onPhone -> LibraryAudio(active, onPhone) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, LibraryAudio())

    /** The import that just landed, if the library has not moved on since. */
    val importNotice: StateFlow<ImportNotice?> = container.importNotice

    init {
        watchUploads()
    }

    /**
     * Follow every upload pass, whoever started it — above all the one a
     * finished meeting leaves running in the background, which reports here
     * rather than to the meeting screen (that screen has moved on to the next
     * meeting). The header's spinner turns while a pass runs; when one ends
     * the queue is re-read, and the cloud library too when something reached
     * it or the session turned out to be gone. A 402 says so above the queue,
     * where the finished meeting used to say it.
     */
    private fun watchUploads() {
        viewModelScope.launch {
            var seen = container.uploader.activity.value.passes
            container.uploader.activity.collect { activity ->
                _state.update {
                    it.copy(syncing = activity.running, waitingForQuota = activity.waitingForQuota)
                }
                if (activity.passes == seen) return@collect
                seen = activity.passes
                if (DemoMode.isActive) return@collect
                if (activity.changedLibrary) refresh() else reloadPending()
            }
        }
    }

    /** The queue alone, from disk — after a pass that reached nothing in the cloud. */
    private suspend fun reloadPending() {
        val pending = withContext(Dispatchers.IO) { container.uploadQueue.list() }
        _state.update { it.copy(pending = pending) }
        considerSyncPrompts(pending)
    }

    /**
     * "Download" in a row's menu. Personal recordings only — the endpoint is
     * the personal one, and an org copy's audio lives behind a path this client
     * does not speak (iOS gates it the same way) — and never the sample.
     */
    fun downloadAudio(recording: RecordingSummary) {
        if (!_state.value.isPersonal || SampleManifest.isSample(recording.id)) return
        container.audioDownloads.requestDownload(recording.id)
    }

    /** "Remove download": the phone's copy only; the cloud keeps its own. */
    fun removeDownload(recording: RecordingSummary) {
        if (SampleManifest.isSample(recording.id)) return
        container.audioDownloads.removeDownload(recording.id)
    }

    /**
     * Demo mode's library, per scope, seeded from the fixtures on first read
     * and then edited in place by moves and shares — so a screenshot run can
     * show a recording landing in a folder without a cloud to put it in.
     */
    private val demoLibrary = mutableMapOf<String?, List<RecordingSummary>>()
    private val demoFolders = mutableMapOf<String?, List<CloudFolder>>()

    /**
     * Load the scope that is selected: the organizations first (so a scope the
     * account has been removed from falls back to personal), then that scope's
     * recordings and folders side by side.
     *
     * A folder list that fails to load does not fail the library — the
     * recordings are the point, and they render fine without chips; the last
     * good list for the same scope is kept instead.
     */
    fun refresh() {
        loadJob?.cancel()
        // A meeting kept on the phone after uploading reaches the store without
        // passing through the downloader, so the rows re-read it on every load.
        viewModelScope.launch { container.audioDownloads.refresh() }
        if (DemoMode.isActive) {
            refreshDemo()
            return
        }
        loadJob = viewModelScope.launch { load() }
    }

    /**
     * Demo mode's [refresh]: fixtures, not the cloud — and deliberately not the
     * pending queue either: demo mode never reads or writes a real user's disk
     * state.
     */
    private fun refreshDemo() {
        val orgs = DemoMode.orgs()
        val scope = LibraryFolders.resolveScope(_state.value.scopeOrgId, orgs)
        val folders = demoFoldersFor(scope)
        _state.update {
            it.copy(
                loading = false,
                recordings = demoRecordingsFor(scope),
                pending = emptyList(),
                error = null,
                scopeOrgId = scope,
                orgs = orgs,
                folders = folders,
                folderFilter = LibraryFolders.reconcile(it.folderFilter, folders),
                personalLoaded = true,
                drafts = if (scope == null) DemoMode.drafts() else emptyList(),
            )
        }
    }

    /** One scope's recordings, folders (null: didn't load) and drafts (null: didn't load). */
    private data class ScopeLoad(
        val recordings: List<RecordingSummary>,
        val folders: List<CloudFolder>?,
        val drafts: List<CloudMeetingDraft>?,
    )

    /** The cloud half of [refresh]. */
    private suspend fun load() {
        _state.update { it.copy(loading = true) }
        val pending = withContext(Dispatchers.IO) { container.uploadQueue.list() }
        val orgs = runCatchingCancellable { container.cloud.myOrgs() }.getOrNull()
        val scope = LibraryFolders.resolveScope(_state.value.scopeOrgId, orgs)
        val previous = _state.value
        val result = runCatchingCancellable {
            coroutineScope {
                val recordings = async { recordingsFor(scope) }
                val folders = async { runCatchingCancellable { foldersFor(scope) }.getOrNull() }
                val drafts = async { draftsFor(scope) }
                ScopeLoad(recordings.await(), folders.await(), drafts.await())
            }
        }
        _state.update { current ->
            val base = current.copy(
                loading = false,
                pending = pending,
                orgs = orgs ?: current.orgs,
                scopeOrgId = scope,
            )
            val sameScope = previous.scopeOrgId == scope
            val keptFolders = if (sameScope) previous.folders else emptyList()
            result.fold(
                onSuccess = { loaded -> withLoaded(base, current, loaded, keptFolders, sameScope) },
                onFailure = { error -> withLoadFailure(base, current, error, keptFolders, sameScope) },
            )
        }
        // The checklist's second existing-user check, once per install:
        // a personal library that arrives full of recordings nobody on
        // this phone made.
        if (scope == null) {
            result.getOrNull()?.let { loaded ->
                container.gettingStarted.noteLibraryLoaded(loaded.recordings.size)
            }
        }
        considerSyncPrompts(pending)
    }

    /**
     * [base] with a scope that loaded. [sameScope]: the scope is the one that
     * was showing, so what didn't load this time keeps what was shown.
     */
    private fun withLoaded(
        base: UiState,
        current: UiState,
        loaded: ScopeLoad,
        keptFolders: List<CloudFolder>,
        sameScope: Boolean,
    ): UiState {
        val live = loaded.folders ?: keptFolders
        val scope = base.scopeOrgId
        return base.copy(
            recordings = loaded.recordings,
            // Drafts that didn't load this time keep what was
            // shown, as a failed load does (below): a blip must
            // not empty both draft sections or close a draft's
            // page.
            drafts = loaded.drafts ?: if (sameScope) current.drafts else emptyList(),
            folders = live,
            folderFilter = LibraryFolders.reconcile(current.folderFilter, live),
            error = null,
            personalLoaded = current.personalLoaded || scope == null,
        )
    }

    /** [base] with a scope that failed to load; see [withLoaded] for [sameScope]. */
    private fun withLoadFailure(
        base: UiState,
        current: UiState,
        error: Throwable,
        keptFolders: List<CloudFolder>,
        sameScope: Boolean,
    ): UiState = base.copy(
        // A scope that failed to load must not keep showing
        // the rows of the scope it replaced.
        recordings = if (sameScope) current.recordings else emptyList(),
        folders = keptFolders,
        drafts = if (sameScope) current.drafts else emptyList(),
        error = classify(error, orgScope = base.scopeOrgId != null),
    )

    // ── sync_failed ──────────────────────────────────────────────────────────

    /**
     * Raise "this recording keeps failing to sync" under each queued recording
     * that has failed three passes running or waited a day
     * ([ProblemSignals.isSyncStuck]) — the queue's own rows being the place
     * sync status is shown. Each recording is asked about once, ever; rows
     * that have since synced lose theirs.
     *
     * "Queued" is dated from the end of the recording: the queue does not
     * stamp its entries, and a recording joins it the moment it ends.
     */
    private suspend fun considerSyncPrompts(pending: List<PendingUpload>) {
        if (DemoMode.isActive) return
        val ids = pending.map { it.id }.toSet()
        val failures = withContext(Dispatchers.IO) { container.syncFailures.read() }
        val now = System.currentTimeMillis()
        val stuck = pending.filter { item ->
            item.id !in _state.value.syncPrompts &&
                ProblemSignals.isSyncStuck(
                    consecutiveFailures = failures.entries[item.id]?.consecutiveFailures ?: 0,
                    queuedAtMs = item.startedAtMs + item.durationMs.toLong(),
                    nowMs = now,
                )
        }
        val raised = stuck.filter { container.feedback.claimPrompt(FeedbackTrigger.SYNC_FAILED, it.id) }
        _state.update { it.copy(syncPrompts = (it.syncPrompts intersect ids) + raised.map { item -> item.id }) }
    }

    /** "Send us diagnostics" under a stuck recording. */
    fun sendSyncDiagnostics(pending: PendingUpload) {
        container.feedback.send(
            FeedbackTrigger.SYNC_FAILED,
            RecordingContext(
                recordingId = pending.id,
                recordingDurationMs = pending.durationMs.toLong(),
                transcriptSegments = pending.segments.size,
                lastSegmentEndMs = pending.segments.maxOfOrNull { it.endMs } ?: 0L,
            ),
        )
        _state.update { it.copy(syncPrompts = it.syncPrompts - pending.id) }
    }

    fun dismissSyncPrompt(id: String) {
        if (id !in _state.value.syncPrompts) return
        container.feedback.promptIgnored(FeedbackTrigger.SYNC_FAILED)
        _state.update { it.copy(syncPrompts = it.syncPrompts - id) }
    }

    /**
     * The library going away with a sync prompt still up counts as one
     * brush-off — one, however many rows had one: it was one screen left.
     */
    override fun onCleared() {
        if (_state.value.syncPrompts.isNotEmpty()) {
            container.feedback.promptIgnored(FeedbackTrigger.SYNC_FAILED)
        }
    }

    private suspend fun recordingsFor(scope: String?): List<RecordingSummary> =
        if (scope == null) container.cloud.listRecordings() else container.cloud.orgRecordings(scope)

    private suspend fun foldersFor(scope: String?): List<CloudFolder> =
        if (scope == null) {
            LibraryFolders.personalFolders(container.cloud.listFolders())
        } else {
            container.cloud.orgFolders(scope)
        }

    /**
     * The account's drafts for the personal scope, none for an organization's;
     * null when they could not be loaded. A failure is logged — its status or
     * its kind, never a draft's content — and the overview goes on without
     * the two draft sections, as iOS does.
     */
    private suspend fun draftsFor(scope: String?): List<CloudMeetingDraft>? {
        if (scope != null) return emptyList()
        return try {
            container.cloud.listDrafts().also { drafts ->
                // Drafts hidden on this phone (a meeting was started from
                // them) that the cloud no longer lists are forgotten — only
                // off a list that loaded, never off a failure's nothing.
                container.startedDrafts.prune(MeetingDraftSchedule.live(drafts).map { it.id }.toSet())
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: CloudException) {
            Log.w(DRAFTS_LOG_TAG, "drafts: load failed, status ${e.status}")
            null
        } catch (e: Exception) {
            Log.w(DRAFTS_LOG_TAG, "drafts: load failed, ${e.javaClass.simpleName}")
            null
        }
    }

    private fun demoRecordingsFor(scope: String?): List<RecordingSummary> {
        if (scope == null && DemoMode.isLibraryEmpty) return emptyList()
        return demoLibrary.getOrPut(scope) {
            if (scope == null) DemoMode.recordings() else DemoMode.orgRecordings(scope)
        }
    }

    private fun demoFoldersFor(scope: String?): List<CloudFolder> =
        demoFolders.getOrPut(scope) {
            if (scope == null) DemoMode.folders() else DemoMode.orgFolders(scope)
        }

    /**
     * Switch between the personal library and an organization's. The rows of
     * the old scope go at once rather than lingering under the new name while
     * the new ones load, and the folder page goes back to All — folders belong
     * to a scope, so the selected one means nothing in the next.
     */
    fun selectScope(orgId: String?) {
        if (orgId == _state.value.scopeOrgId) return
        // The notice is about the library it landed in; iOS drops it on a
        // scope switch too.
        container.clearImportNotice()
        _state.update {
            it.copy(
                scopeOrgId = orgId,
                recordings = emptyList(),
                folders = emptyList(),
                folderFilter = FolderFilter.All,
                error = null,
                loading = true,
            )
        }
        refresh()
    }

    fun selectFolder(filter: FolderFilter) {
        _state.update { it.copy(folderFilter = filter) }
    }

    // ── moving and sharing ───────────────────────────────────────────────────

    /**
     * File [recording] under [folderId] (null = the scope's root).
     *
     * Personal: a re-push of the entry with the new folder
     * ([com.pathors.parley.cloud.CloudClient.refileRecording]). Organization: the
     * dedicated `PATCH …/folder`. Either way the row is updated in place on
     * success rather than by a reload, the same reasoning as [deleteRecording].
     */
    fun moveToFolder(recording: RecordingSummary, folderId: String?) {
        val state = _state.value
        if (recording.id in state.busy) return
        if (LibraryFolders.liveFolderId(recording.folderId, state.folders) == folderId) return
        if (SampleManifest.isSample(recording.id)) {
            fileSample(folderId)
            return
        }
        val scope = state.scopeOrgId
        if (DemoMode.isActive) {
            demoLibrary[scope] = demoRecordingsFor(scope).map {
                if (it.id == recording.id) it.copy(folderId = folderId) else it
            }
            refresh()
            return
        }
        viewModelScope.launch { move(recording, folderId, scope) }
    }

    private suspend fun move(recording: RecordingSummary, folderId: String?, scope: String?) {
        markBusy(recording.id, true)
        val result = runCatchingCancellable {
            if (scope == null) {
                container.cloud.refileRecording(recording.id, folderId, recording)
            } else {
                container.cloud.moveOrgRecordingToFolder(scope, recording.id, folderId)
            }
        }
        _state.update { current ->
            val done = current.copy(busy = current.busy - recording.id)
            when {
                // The scope changed while the request was out: the row is not
                // on screen any more, and the next load will show it right.
                current.scopeOrgId != scope -> done
                result.isSuccess -> done.copy(
                    recordings = current.recordings.map {
                        if (it.id == recording.id) it.copy(folderId = folderId) else it
                    },
                )
                else -> done.copy(
                    actionError = LibraryRules.moveError(
                        scopeOrgId = scope,
                        forbidden = result.isForbidden(),
                        orgName = current.scopeOrg?.name,
                    ),
                )
            }
        }
        if (result.isSuccess && folderId != null) {
            container.gettingStarted.mark(GettingStartedStep.FILED)
        }
    }

    /**
     * The "Move to…" picker's confirm: file [recording] wherever [destination]
     * is — a folder of the library it is in, or (from the personal library)
     * an organization, which is "Move to organization" into that folder. See
     * [MoveRules] for what each takes, and what is not offered.
     */
    fun moveTo(recording: RecordingSummary, destination: SaveDestination) {
        val state = _state.value
        val from = LibraryFolders.liveFolderId(recording.folderId, state.folders)
        when (val plan = MoveRules.plan(state.scopeOrgId, from, destination)) {
            MovePlan.Stay, MovePlan.Unsupported -> Unit
            is MovePlan.RefilePersonal -> moveToFolder(recording, plan.folderId)
            is MovePlan.RefileInOrg -> moveToFolder(recording, plan.folderId)
            is MovePlan.MoveIntoOrg -> {
                val org = state.orgs.firstOrNull { it.id == plan.orgId }
                    ?: _account.value.directory.orgs.firstOrNull { it.id == plan.orgId }
                    ?: return
                shareToOrg(recording, org, thenDelete = true, folderId = plan.folderId)
            }
        }
    }

    /**
     * "New folder…" in the picker: create the folder in the library that is
     * showing — the personal one, or the organization's (any member may) —
     * and hand it back for the picker to select. Nothing is moved until the
     * picker's confirm.
     *
     * Throws when the folder could not be created, so the picker can keep the
     * name on screen with the error under it — the one failure the person can
     * fix right there.
     */
    suspend fun createFolder(name: String): CloudFolder {
        val scope = _state.value.scopeOrgId
        val folder = when {
            DemoMode.isActive -> CloudFolder(id = CloudClient.newCloudId(), name = name, orgId = scope)
                .also { demoFolders[scope] = demoFoldersFor(scope) + it }
            scope == null -> container.cloud.createFolder(name)
            else -> container.cloud.createOrgFolder(scope, name)
        }
        _state.update { current ->
            if (current.scopeOrgId == scope) current.copy(folders = current.folders + folder) else current
        }
        _account.update { it.copy(directory = it.directory.withFolder(scope, folder)) }
        return folder
    }

    // ── folder management (chip row) ─────────────────────────────────────────
    //
    // iOS `LibraryView`'s chip-row menu: long-press a folder for Rename /
    // Delete, and the trailing "+" for a new one. None of it is optimistic —
    // an org folder's id is the server's, and a rename or delete an org can
    // refuse would have to be walked back on screen — so the row changes once,
    // to what is true. The scope is read before each call and checked after
    // it: a folder landing in a library the user has since switched away from
    // would be a folder from somewhere else.

    /**
     * The chip row's "+": create [name] in the library that is showing and
     * select it, the way iOS does. Unlike the picker's [createFolder], a
     * failure is reported through [UiState.actionError] — there is no sheet
     * left open to show it in.
     */
    fun createFolderFromRow(name: String) {
        val trimmed = LibraryRules.folderNameToCommit(name, current = null) ?: return
        val scope = _state.value.scopeOrgId
        viewModelScope.launch {
            val result = runCatchingCancellable { createFolder(trimmed) }
            if (_state.value.scopeOrgId != scope) return@launch
            result.fold(
                onSuccess = { selectFolder(FolderFilter.Folder(it.id)) },
                onFailure = { reportFolderFailure(result) },
            )
        }
    }

    /**
     * Rename [folder] to [name], trimmed, and — for a personal folder — set the
     * user's [note] about what goes in it. Nothing is sent for a blank name or
     * the name it already has, nor for a note that did not change; an emptied
     * note is cleared.
     */
    fun renameFolder(folder: CloudFolder, name: String, note: String = folder.note.orEmpty()) {
        val newName = LibraryRules.folderNameToCommit(name, current = folder.name)
        val scope = _state.value.scopeOrgId
        val newNote = noteToCommit(folder, scope, note)
        if (newName == null && newNote == null) return
        val storedNote = newNote?.ifEmpty { null }
        if (DemoMode.isActive) {
            demoFolders[scope] = demoFoldersFor(scope).map {
                if (it.id == folder.id) it.edited(newName, newNote, storedNote) else it
            }
            applyFolderEdited(scope, folder.id, newName, newNote, storedNote)
            return
        }
        viewModelScope.launch {
            val result = runCatchingCancellable { sendFolderEdit(scope, folder.id, newName, newNote, storedNote) }
            when {
                _state.value.scopeOrgId != scope -> Unit
                result.isSuccess -> applyFolderEdited(scope, folder.id, newName, newNote, storedNote)
                else -> reportFolderFailure(result)
            }
        }
    }

    /** The note edit to send, or null for none: a note is a personal folder's,
     *  since an org folder's PATCH takes a name only. */
    private fun noteToCommit(folder: CloudFolder, scope: String?, note: String): String? =
        if (scope == null && folder.orgId == null) LibraryRules.folderNoteToCommit(note, current = folder.note) else null

    /** The rename (personal or org) and the note change, each only when it changed. */
    private suspend fun sendFolderEdit(
        scope: String?,
        folderId: String,
        newName: String?,
        newNote: String?,
        storedNote: String?,
    ) {
        if (newName != null) {
            if (scope == null) {
                container.cloud.renameFolder(folderId, newName)
            } else {
                container.cloud.renameOrgFolder(scope, folderId, newName)
            }
        }
        if (newNote != null) container.cloud.setFolderNote(folderId, storedNote)
    }

    /**
     * Delete [folder]. The server re-homes its recordings to the scope's root
     * and tombstones the folder; [withFolderDeleted] does the same to what is
     * on screen, so the rows land in Unfiled without a reload, and a page that
     * was showing the folder goes back to All.
     */
    fun deleteFolder(folder: CloudFolder) {
        val scope = _state.value.scopeOrgId
        if (DemoMode.isActive) {
            demoFolders[scope] = demoFoldersFor(scope).filterNot { it.id == folder.id }
            demoLibrary[scope] = demoRecordingsFor(scope).map {
                if (it.folderId == folder.id) it.copy(folderId = null) else it
            }
            applyFolderDeleted(scope, folder.id)
            return
        }
        viewModelScope.launch {
            val result = runCatchingCancellable {
                if (scope == null) {
                    container.cloud.deleteFolder(folder.id)
                } else {
                    container.cloud.deleteOrgFolder(scope, folder.id)
                }
            }
            when {
                _state.value.scopeOrgId != scope -> Unit
                result.isSuccess -> applyFolderDeleted(scope, folder.id)
                else -> reportFolderFailure(result)
            }
        }
    }

    /**
     * What a confirmed rename dialog leaves on screen: the new name when
     * [newName] is set, the new note ([storedNote], null = cleared) when
     * [newNote] is set.
     */
    private fun applyFolderEdited(
        scope: String?,
        folderId: String,
        newName: String?,
        newNote: String?,
        storedNote: String?,
    ) {
        if (newName != null) {
            _state.update { if (it.scopeOrgId == scope) withFolderRenamed(it, folderId, newName) else it }
            _account.update { it.copy(directory = it.directory.withFolderRenamed(scope, folderId, newName)) }
        }
        if (newNote != null) {
            _state.update { if (it.scopeOrgId == scope) withFolderNote(it, folderId, storedNote) else it }
            _account.update { it.copy(directory = it.directory.withFolderNote(scope, folderId, storedNote)) }
        }
    }

    private fun CloudFolder.edited(newName: String?, newNote: String?, storedNote: String?): CloudFolder =
        copy(name = newName ?: name, note = if (newNote != null) storedNote else note)

    private fun applyFolderDeleted(scope: String?, folderId: String) {
        _state.update { if (it.scopeOrgId == scope) withFolderDeleted(it, folderId) else it }
        _account.update { it.copy(directory = it.directory.withoutFolder(scope, folderId)) }
        // The sample is filed on this phone only (`SampleRecordingStore`), so
        // the server's re-home never reaches it.
        if (scope == null && sample.value?.folderId == folderId) {
            viewModelScope.launch { container.sample.setFolder(null) }
        }
    }

    private fun reportFolderFailure(result: Result<*>) {
        _state.update { it.copy(actionError = LibraryRules.folderError(forbidden = result.isForbidden())) }
    }

    /**
     * Share a personal recording into [org] as a server-side copy, and — for
     * "Move to organization" — delete the personal original afterwards.
     *
     * Copy first, delete only once the copy exists: a failure half-way must
     * leave the original where it was (desktop `moveRecordingToOrg`, iOS
     * `shareToOrg`). The copy lands in [folderId] of the org, or at its root.
     */
    fun shareToOrg(
        recording: RecordingSummary,
        org: CloudOrg,
        thenDelete: Boolean,
        folderId: String? = null,
    ) {
        val state = _state.value
        if (!state.isPersonal || recording.id in state.busy) return
        if (DemoMode.isActive) {
            if (thenDelete) demoMoveToOrg(recording, org, folderId)
            return
        }
        viewModelScope.launch { share(recording, org, thenDelete, folderId) }
    }

    /** The demo library's "Move to organization": the fixtures change hands, nothing is sent. */
    private fun demoMoveToOrg(recording: RecordingSummary, org: CloudOrg, folderId: String?) {
        demoLibrary[null] = demoRecordingsFor(null).filterNot { it.id == recording.id }
        demoLibrary[org.id] = listOf(recording.copy(folderId = folderId)) + demoRecordingsFor(org.id)
        refresh()
    }

    private suspend fun share(recording: RecordingSummary, org: CloudOrg, thenDelete: Boolean, folderId: String?) {
        markBusy(recording.id, true)
        val shared = runCatchingCancellable {
            container.cloud.shareRecording(recording.id, org.id, folderId)
        }
        if (shared.isFailure) {
            val error = LibraryRules.shareError(forbidden = shared.isForbidden(), orgName = org.name)
            _state.update { it.copy(busy = it.busy - recording.id, actionError = error) }
            return
        }
        // Filed with a team is filed: iOS ticks the checklist here too.
        container.gettingStarted.mark(GettingStartedStep.FILED)
        if (thenDelete) {
            deleteSharedOriginal(recording, org)
        } else {
            markBusy(recording.id, false)
        }
    }

    /** The second half of "Move to organization", once the org copy exists. */
    private suspend fun deleteSharedOriginal(recording: RecordingSummary, org: CloudOrg) {
        val gone = runCatchingCancellable { container.cloud.deleteRecording(recording.id) }.isGone()
        if (gone) forgetLocally(recording.id)
        _state.update { it.afterSharedOriginalDeleted(recording.id, gone, org.name) }
    }

    // ── getting started ──────────────────────────────────────────────────────

    /** The sample's library row, or null when it is not in the library. */
    val sample: StateFlow<RecordingSummary?> = container.sample.entry
        .map { container.sample.summary(it) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, null)

    val gettingStarted: StateFlow<GettingStartedState?> = container.gettingStarted.state

    val existingUserChecked: StateFlow<Boolean> = container.gettingStarted.existingUserChecked

    /** Whether this build carries the sample in [language]. */
    fun canLoadSample(language: String): Boolean = container.sample.isBundled(language)

    private val _walkingThrough = MutableStateFlow(false)

    /**
     * "Walk through it with the sample recording" was tapped and its 1.5 s
     * "Transcribing…" is up on the checklist's header.
     */
    val walkingThrough: StateFlow<Boolean> = _walkingThrough.asStateFlow()

    private val _lapOpens = MutableSharedFlow<String>(extraBufferCapacity = 1)

    /**
     * The id of a recording the checklist wants opened as the guided lap's
     * recording — the sample at the end of the walk-through. The screen
     * collects it while it is up; one that lands after the library has left
     * the screen is dropped rather than replayed on the way back.
     */
    val lapOpens: SharedFlow<String> = _lapOpens.asSharedFlow()

    /**
     * 用範例錄音走一遍: a moment of "Transcribing…" on the list, then the sample
     * goes into the library (back on All, so its row is on screen behind it) and
     * opens on its summary with its suggestion waiting. iOS
     * `LibraryView.walkThroughSample`.
     *
     * The pause is theatre, and deliberately so. The sample is transcribed
     * already; opening it instantly made the name, the folder and the summary
     * read as fixtures that were always there, where the point of the lap is
     * that Parley *made* them from a recording. A second and a half is enough to
     * see the step happen and short enough not to be a wait.
     */
    fun walkThroughSample(language: String) {
        if (_walkingThrough.value) return
        _walkingThrough.value = true
        viewModelScope.launch {
            delay((LapMotion.TRANSCRIBING_BEAT * MILLIS_PER_SECOND).toLong())
            val summary = container.sample.load(language)
            _walkingThrough.value = false
            if (summary == null) return@launch
            selectFolder(FolderFilter.All)
            _lapOpens.tryEmit(summary.id)
        }
    }

    /** "Not now". */
    fun dismissChecklist() = container.gettingStarted.dismiss()

    /**
     * The account sheet's "Re-run onboarding" — the desktop's
     * `settings.basic.rerunSetup`, iOS `SettingsView.rerunOnboarding`: the
     * wizard covers the library again from its welcome (the account step shows
     * the signed-in confirmation), with the checklist and the sample reset
     * first so the wizard's "Try the sample" starts the lap from the top. The
     * speaker background and terms are kept for the context step to show.
     */
    fun rerunOnboarding() {
        showChecklistAgain()
        container.onboarding.startRerun()
    }

    /**
     * The checklist reset ([rerunOnboarding] starts with it): the list
     * reset, and everything that would keep it off screen gone — an org scope,
     * a folder page. The screen closes the search and scrolls up.
     *
     * The lap starts over from the sample, too: out of the library with its
     * rename, its folder and its ticks, back to "Walk through it with the sample
     * recording". The APK keeps the files, and the lap's finish can play its
     * burst again. iOS `SettingsView.showGettingStartedAgain`.
     */
    fun showChecklistAgain() {
        container.gettingStarted.reset()
        container.lapCelebrations.forgetAll()
        viewModelScope.launch { container.sample.remove() }
        selectScope(null)
        selectFolder(FolderFilter.All)
    }

    /** The sample is filed on this phone and nowhere else — see `SampleRecordingStore`. */
    private fun fileSample(folderId: String?) {
        viewModelScope.launch { container.sample.setFolder(folderId) }
        if (folderId != null) container.gettingStarted.mark(GettingStartedStep.FILED)
    }

    /** Dismiss the move/share error. */
    fun clearActionError() {
        if (_state.value.actionError != null) _state.update { it.copy(actionError = null) }
    }

    private fun markBusy(id: String, busy: Boolean) {
        _state.update { it.copy(busy = if (busy) it.busy + id else it.busy - id) }
    }

    /** "Upload now" on the pending banner — a manual drain, then a reload. */
    fun uploadNow() {
        if (_state.value.uploading) return
        viewModelScope.launch {
            _state.value = _state.value.copy(uploading = true)
            runCatching { container.uploader.drain() }
            _state.value = _state.value.copy(uploading = false)
            refresh()
        }
    }

    /**
     * Tap on a recording the cloud refused: one pass that tries it first,
     * parked or not, then a reload so the row says what happened.
     */
    fun retryUpload(id: String) {
        if (_state.value.uploading || DemoMode.isActive) return
        viewModelScope.launch {
            _state.value = _state.value.copy(uploading = true)
            runCatching { container.uploader.retryNow(id) }
            _state.value = _state.value.copy(uploading = false)
            refresh()
        }
    }

    /**
     * "Delete from this phone" on a recording that never uploaded, after the
     * confirmation. The only copy goes, so it is never called without one.
     */
    fun deletePending(id: String) {
        if (DemoMode.isActive) return
        viewModelScope.launch {
            container.uploader.deletePending(id)
            refresh()
        }
    }

    /** The queued Ogg for [id], for "save or share the audio"; null if it is gone. */
    fun pendingAudio(id: String): File? =
        if (DemoMode.isActive) null else container.uploader.pendingAudio(id)

    /**
     * Delete one recording from the cloud (`DELETE /recordings/{id}`).
     *
     * The call has existed since the sync work landed and had no caller at all,
     * which left the library append-only: a mis-tapped recording, a test, a
     * meeting recorded in the wrong room — all permanent. That is also a
     * user-data-control inconsistency Play cares about, since deleting the whole
     * *account* was already possible and deleting one row was not.
     *
     * The row is dropped locally on success instead of triggering a refresh: the
     * list is already correct, and a reload would blank the screen and re-fetch
     * everything to learn one thing we know. A 404 counts as success — the row is
     * gone, which is what was asked for, and showing an error for it would leave
     * a ghost in the list that no amount of retrying can remove.
     */
    fun deleteRecording(id: String) {
        // Out of the library, not out of the app: the checklist can load the
        // sample again, and there is nothing in the cloud to delete.
        if (SampleManifest.isSample(id)) {
            viewModelScope.launch { container.sample.remove() }
            return
        }
        // Demo mode renders fixtures; there is nothing in the cloud to delete and
        // a screenshot run must never write against a real account.
        if (DemoMode.isActive) return
        if (id in _state.value.deleting) return
        val scope = _state.value.scopeOrgId
        viewModelScope.launch { delete(id, scope) }
    }

    private suspend fun delete(id: String, scope: String?) {
        // Read before the row leaves the list: whether the recording looked
        // broken decides the "send its diagnostics?" offer afterwards.
        val deleted = _state.value.recordings.firstOrNull { it.id == id }
        _state.update { it.copy(deleting = it.deleting + id, deleteError = null) }
        val result = runCatchingCancellable {
            if (scope == null) {
                container.cloud.deleteRecording(id)
            } else {
                container.cloud.deleteOrgRecording(scope, id)
            }
        }
        val gone = result.isGone()
        // Only a personal recording has anything on this phone: an org
        // row is the server's copy, under an id of its own.
        if (gone && scope == null) {
            forgetLocally(id)
            deleted?.let { container.feedback.recordingDeleted(deletedShape(it)) }
        }
        val error = if (gone) {
            null
        } else {
            classifyRecordingDeletion(result.exceptionOrNull(), orgScope = scope != null)
        }
        _state.update { it.afterRecordingDeleted(id, scope, error) }
    }

    /**
     * Everything this phone still holds for a recording that no longer exists:
     * the audio it kept for playback, a queued re-transcription of it, and the
     * retry ledger that would otherwise keep charging a deleted recording's
     * budget.
     */
    private suspend fun forgetLocally(id: String) {
        withContext(Dispatchers.IO) {
            container.localAudio.remove(id)
            container.backfiller.forget(id)
        }
        container.audioDownloads.refresh()
    }

    /**
     * What a deleted recording's transcript looked like, for the delete_failed
     * offer. The detail screen's reading when there is one — it saw the whole
     * transcript, so it knows where it ends — otherwise the library row's: an
     * empty preview line means no transcript at all, and a non-empty one says
     * nothing about truncation, so the segment count is left unknown and no
     * offer is made on it.
     */
    private fun deletedShape(summary: RecordingSummary): RecordingContext =
        container.feedback.recordingShape(summary.id) ?: RecordingContext(
            recordingId = summary.id,
            recordingDurationMs = summary.durationMs.toLong(),
            transcriptSegments = if (summary.snippet.isNullOrEmpty()) 0 else null,
            lastSegmentEndMs = if (summary.snippet.isNullOrEmpty()) 0L else null,
        )

    /** Dismiss the deletion error so the next attempt starts clean. */
    fun clearDeleteRecordingError() {
        if (_state.value.deleteError != null) {
            _state.value = _state.value.copy(deleteError = null)
        }
    }

    private fun classifyRecordingDeletion(error: Throwable?, orgScope: Boolean): DeleteRecordingError =
        when {
            (error as? CloudException)?.isForbidden != true -> DeleteRecordingError.FAILED
            orgScope -> DeleteRecordingError.FORBIDDEN_IN_ORG
            else -> DeleteRecordingError.FORBIDDEN
        }

    fun loadAccount() {
        if (DemoMode.isActive) {
            val orgs = DemoMode.orgs()
            _account.value = AccountState(
                user = DemoMode.user(),
                quota = DemoMode.quota(),
                directory = demoDirectory(orgs),
            )
            if (_state.value.orgs.isEmpty()) _state.update { it.copy(orgs = orgs) }
            return
        }
        if (_account.value.loading) return
        viewModelScope.launch {
            _account.value = AccountState(loading = true)
            val user = runCatching { container.cloud.me() }
            val quota = runCatching { container.cloud.usage() }
            _account.value = AccountState(
                loading = false,
                user = user.getOrNull(),
                quota = quota.getOrNull(),
                // Who is signed in is the part the sheet cannot do without: a
                // quota that loaded under an identity that did not still
                // offers Refresh.
                failed = user.getOrNull() == null,
                directory = _account.value.directory,
            )
            loadDirectory()
        }
    }

    /**
     * The folders the "Default save location" picker and the "Move to…" picker
     * offer, every scope's. Best-effort throughout: a picker missing one org's
     * folders still offers the org itself, which is the choice that matters most.
     */
    private suspend fun loadDirectory() {
        val directory = FolderDirectory.load(container.cloud, knownOrgs = _state.value.orgs)
        if (directory.orgs.isNotEmpty()) _state.update { it.copy(orgs = directory.orgs) }
        _account.update { it.copy(directory = directory) }
    }

    /** Refresh the directory for a "Move to…" picker that is about to open. */
    fun refreshDirectory() {
        if (DemoMode.isActive) {
            _account.update { it.copy(directory = demoDirectory(DemoMode.orgs())) }
            return
        }
        viewModelScope.launch { loadDirectory() }
    }

    private fun demoDirectory(orgs: List<CloudOrg>) = FolderDirectory(
        personalFolders = demoFoldersFor(null),
        orgs = orgs,
        orgFolders = orgs.associate { it.id to demoFoldersFor(it.id) },
    )

    /** "Default save location" in the account sheet. */
    fun setSaveDestination(destination: SaveDestination) {
        // Choosing a real home for every recording to come — a folder or an
        // organization, not the personal root — is filing (iOS SettingsView).
        // The store routes this to demo mode's checklist by itself.
        if (destination != SaveDestination.PERSONAL_ROOT) {
            container.gettingStarted.mark(GettingStartedStep.FILED)
        }
        if (DemoMode.isActive) {
            demoDestination.value = destination
            return
        }
        viewModelScope.launch { container.saveLocation.set(destination) }
    }

    fun signOut() {
        // In demo mode "sign out" is how you leave demo mode: there is no session
        // to revoke, and the real sign-out must never run against a live account.
        if (DemoMode.isActive) {
            DemoMode.disable()
            return
        }
        viewModelScope.launch { container.auth.signOut() }
    }

    /**
     * Permanently delete this account (`DELETE /me`) — the Play Store's required
     * in-app deletion route, and the same call iOS Settings makes.
     *
     * On success the server has already destroyed the session, so this clears the
     * token locally rather than signing out (there is nothing left to revoke) and
     * wipes the pending-upload queue: those recordings have no account to land in
     * any more, and the confirmation dialog promised the audio would be gone.
     * Clearing the token is also what returns the app to the sign-in wall —
     * `ParleyRoot` watches `isSignedIn`.
     *
     * The queue is emptied BEFORE the token, so the sign-in screen can never
     * appear over a still-populated queue that a re-sign-in would then upload
     * into a brand-new account.
     */
    fun deleteAccount() {
        if (_account.value.deleting) return
        viewModelScope.launch {
            _account.value = _account.value.copy(deleting = true, deleteError = null)
            val result = runCatching { container.cloud.deleteAccount() }
            result.fold(
                onSuccess = {
                    // Every queue that holds audio, not just the upload one:
                    // the backfill queue keeps the same kind of file, and the
                    // confirmation dialog promises all of it is discarded.
                    withContext(Dispatchers.IO) { container.discardLocalRecordings() }
                    container.auth.clearSession()
                },
                onFailure = { error ->
                    _account.value = _account.value.copy(
                        deleting = false,
                        deleteError = classifyDeletion(error),
                    )
                },
            )
        }
    }

    /** Dismiss the deletion error so re-opening the dialog starts clean. */
    fun clearDeleteAccountError() {
        if (_account.value.deleteError != null) {
            _account.value = _account.value.copy(deleteError = null)
        }
    }

    private fun classifyDeletion(error: Throwable): DeleteAccountError =
        if ((error as? CloudException)?.ownsOrganizations == true) {
            DeleteAccountError.OWNS_ORGANIZATIONS
        } else {
            DeleteAccountError.FAILED
        }

    private fun classify(error: Throwable, orgScope: Boolean): HomeError = when {
        (error as? CloudException)?.isAuthExpired == true -> HomeError.SIGNED_OUT
        orgScope && (error as? CloudException)?.isForbidden == true -> HomeError.FORBIDDEN
        error is CloudException && error.status > 0 -> HomeError.SERVER
        else -> HomeError.NETWORK
    }

    companion object {
        private const val MILLIS_PER_SECOND = 1_000

        /** [state] with folder [folderId] called [name] — a rename the server took. */
        internal fun withFolderRenamed(state: UiState, folderId: String, name: String): UiState =
            state.copy(folders = state.folders.map { if (it.id == folderId) it.copy(name = name) else it })

        /** [state] after folder [folderId]'s note became [note] (null = none). */
        internal fun withFolderNote(state: UiState, folderId: String, note: String?): UiState =
            state.copy(folders = state.folders.map { if (it.id == folderId) it.copy(note = note) else it })

        /**
         * [state] after folder [folderId] is deleted: the folder gone, every row
         * filed in it moved to the root (Unfiled), and the page back to All if
         * it was showing that folder — the recordings that were on it are still
         * there, just no longer under a name.
         */
        internal fun withFolderDeleted(state: UiState, folderId: String): UiState = state.copy(
            folders = state.folders.filterNot { it.id == folderId },
            recordings = state.recordings.map { if (it.folderId == folderId) it.copy(folderId = null) else it },
            folderFilter = if (state.folderFilter == FolderFilter.Folder(folderId)) {
                FolderFilter.All
            } else {
                state.folderFilter
            },
        )

        /**
         * What the delete dialog says will move: the rows of [library] (the
         * sample included, when it is there) filed in [folderId]. The count is
         * what this phone has loaded, which is the library the user is looking at.
         */
        internal fun folderRecordingCount(library: List<RecordingSummary>, folderId: String): Int =
            library.count { it.folderId == folderId }

        /**
         * What the "Move to…" picker lists for [recording]: the library that is
         * showing, with its folders as the screen has them, then — from the
         * personal library — every organization. The sample lives on this
         * phone only, so it is filed among the personal folders and nowhere else.
         */
        internal fun moveScopes(
            state: UiState,
            directory: FolderDirectory,
            recording: RecordingSummary,
        ): List<FolderScope> {
            if (SampleManifest.isSample(recording.id)) return listOf(FolderScope(null, state.folders))
            val scope = state.scopeOrgId
            val known = directory.copy(orgs = directory.orgs.ifEmpty { state.orgs })
            val live = if (scope == null) {
                known.copy(personalFolders = state.folders)
            } else {
                known.copy(orgFolders = known.orgFolders + (scope to state.folders))
            }
            return live.scopesFor(scope)
        }

        /**
         * The personal library with the sample merged in, at its place by date
         * (the server lists newest first). The sample is local-only and belongs
         * to no organization, so [isPersonal] false leaves the list alone.
         */
        internal fun withSample(
            recordings: List<RecordingSummary>,
            sample: RecordingSummary?,
            isPersonal: Boolean,
        ): List<RecordingSummary> {
            if (sample == null || !isPersonal) return recordings
            val others = recordings.filterNot { it.id == sample.id }
            val index = others.indexOfFirst { it.createdAt < sample.createdAt }
                .let { if (it < 0) others.size else it }
            return others.take(index) + sample + others.drop(index)
        }

        /**
         * What the list shows: the scope newest first, narrowed to the selected
         * folder page, then the search, which is one query across the whole
         * scope — a search on "All" and the same search two chips over are the
         * same search, narrowed (iOS `LibraryView.filtered` makes the same
         * choice).
         */
        internal fun visibleRecordings(
            recordings: List<RecordingSummary>,
            folders: List<CloudFolder>,
            filter: FolderFilter,
            query: String,
        ): List<RecordingSummary> =
            filterRecordings(LibraryFolders.filter(LibraryFolders.newestFirst(recordings), folders, filter), query)

        /**
         * The library narrowed to a query: titles and snippets, nothing else.
         *
         * Pure, in-memory and re-run on every keystroke, because the whole
         * library is already here — `GET /recordings` returns the account's
         * rows in one response, so asking the server to filter them would be a
         * round trip to learn something this process already knows. It also
         * means the field keeps working with no network, which is the state the
         * error banner above the list exists for.
         *
         * Title *and* snippet, the same pair iOS searches (`LibraryView.swift`
         * `filtered`): a meeting is as often remembered by something that was
         * said in it as by what it ended up being called, and the snippet is the
         * only part of what was said that the list has.
         *
         * Matching is [TranscriptSearch.matches] rather than a lowercased
         * `contains`, so "cafe" finds "Café" and the library agrees with the
         * search inside a transcript about what a query means.
         */
        internal fun filterRecordings(
            recordings: List<RecordingSummary>,
            query: String,
        ): List<RecordingSummary> {
            if (query.isBlank()) return recordings
            return recordings.filter { recording ->
                TranscriptSearch.matches(recording.title, query) ||
                    TranscriptSearch.matches(recording.snippet.orEmpty(), query)
            }
        }

        fun factory(container: AppContainer) = viewModelFactory {
            initializer { HomeViewModel(container) }
        }
    }
}

private const val DRAFTS_LOG_TAG = "Drafts"

/**
 * [runCatching] that lets cancellation through. A scope switch cancels the load
 * it replaces, and a plain `runCatching` would turn that cancellation into an
 * error banner on the new scope.
 */
private inline fun <T> runCatchingCancellable(block: () -> T): Result<T> =
    try {
        Result.success(block())
    } catch (e: CancellationException) {
        throw e
    } catch (e: Throwable) {
        Result.failure(e)
    }

private fun Result<*>.isForbidden(): Boolean =
    (exceptionOrNull() as? CloudException)?.isForbidden == true

/** A delete that worked, or found the row already gone (a 404 is the same outcome). */
private fun Result<*>.isGone(): Boolean =
    isSuccess || (exceptionOrNull() as? CloudException)?.isNotFound == true

/**
 * The library after "Move to organization" tried to delete the personal
 * original. [gone] false keeps the row and says the copy exists anyway.
 */
private fun HomeViewModel.UiState.afterSharedOriginalDeleted(
    id: String,
    gone: Boolean,
    orgName: String,
): HomeViewModel.UiState = copy(
    busy = busy - id,
    recordings = if (gone && isPersonal) recordings.filterNot { it.id == id } else recordings,
    actionError = if (gone) null else LibraryActionError.OriginalKept(orgName),
)

/**
 * The library after a delete in [scope] came back: the row leaves on success
 * (only if that library is still on screen), and [error] is shown otherwise.
 */
private fun HomeViewModel.UiState.afterRecordingDeleted(
    id: String,
    scope: String?,
    error: DeleteRecordingError?,
): HomeViewModel.UiState = if (error == null) {
    copy(
        recordings = if (scopeOrgId == scope) recordings.filterNot { it.id == id } else recordings,
        deleting = deleting - id,
    )
} else {
    copy(deleting = deleting - id, deleteError = error)
}
