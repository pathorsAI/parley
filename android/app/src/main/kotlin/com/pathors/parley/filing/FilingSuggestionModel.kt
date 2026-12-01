package com.pathors.parley.filing

import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.cloud.CloudFolder
import com.pathors.parley.kit.FilingFolderSuggestion
import com.pathors.parley.kit.FilingSuggestion
import com.pathors.parley.kit.TranscriptSegment
import com.pathors.parley.library.LibraryFolders
import com.pathors.parley.library.SaveDestination
import com.pathors.parley.meeting.MeetingState
import com.pathors.parley.upload.MeetingUploader
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** Where the filing offer for the recording that just finished stands. */
enum class FilingPhase {
    /** Nothing has been considered yet. */
    IDLE,

    /** The pass is in flight; the meeting screen waits for it. */
    THINKING,

    /** The pass came back with something worth showing. */
    OFFERING,

    /** Nothing to offer: skipped, no answer, or answered. */
    SETTLED,
}

/**
 * Where the user asked the recording to live. A folder picked in the picker
 * sheet can be the personal root, which a [FilingFolderSuggestion] cannot say
 * (its null id means "a folder to create").
 */
sealed interface FolderTarget {
    data class Existing(val id: String) : FolderTarget

    /** Created when the answer is written, and not a moment earlier. */
    data class New(val name: String) : FolderTarget

    /** The personal root — "Unfiled" in the picker. */
    data object Root : FolderTarget

    /**
     * An organization, or one of its folders: a copy is shared in and the
     * personal recording stays where it is — what the default save location
     * means by an organization ([SaveDestination]).
     */
    data class Org(val orgId: String, val folderId: String? = null) : FolderTarget

    companion object {
        fun of(suggestion: FilingFolderSuggestion): FolderTarget =
            suggestion.folderId?.let(::Existing) ?: New(suggestion.name)
    }
}

/**
 * Which folder the card will file into when Save is pressed. Tapping a chip
 * or confirming the picker only changes this; nothing is written until Save.
 */
sealed interface FolderPick {
    /** The model's best folder — the first chip — as offered. */
    data object Suggested : FolderPick

    /** No folder: Save answers the folder half by leaving the recording where it is. */
    data object None : FolderPick

    /** A chip, or a place picked in "Choose another…"; [label] is what its chip says. */
    data class Chosen(val target: FolderTarget, val label: String) : FolderPick
}

/**
 * Where an answered offer is written — iOS `FilingSuggestionModel.Target`.
 */
sealed interface FilingTarget {
    /** A personal cloud recording: one read-modify-write of its meta. */
    data class Cloud(val recordingId: String) : FilingTarget

    /**
     * The bundled sample, on this phone only. A new folder is still created in
     * the cloud; only the filing itself stays local. See [SampleFilingTarget].
     */
    class Sample(val store: SampleFilingTarget) : FilingTarget
}

/** Why the pass was not run for a finished recording. */
enum class FilingSkip {
    /** Dropped as a misfire, or still waiting for a network: nothing to write to yet. */
    NOT_UPLOADED,

    /**
     * Auto-shared to an organization. The copy the user will open is the org
     * one, which the phone can neither rename nor re-file.
     */
    ORG_DEFAULT,

    /** No final transcript: nothing for the pass to read. */
    NO_TRANSCRIPT,

    /**
     * The screenshot demo — Android's stand-in for iOS's bundled sample
     * recording. There is no account behind it and no network may be touched.
     */
    DEMO,
}

/**
 * Everything the meeting screen draws for the filing offer. The derived
 * properties are the iOS `FilingSuggestionModel`'s, rule for rule.
 */
data class FilingUiState(
    val phase: FilingPhase = FilingPhase.IDLE,
    val suggestion: FilingSuggestion? = null,
    /** What the recording is called in the cloud right now. */
    val currentTitle: String = "",
    /** The (live) folder the recording is in right now; null is the root. */
    val currentFolderId: String? = null,
    /**
     * The personal folders as the pass listed them, kept for the folder picker
     * so it offers the list the suggestion was made against, without a second
     * round trip that could fail on its own.
     */
    val existingFolders: List<CloudFolder> = emptyList(),
    /** The user answered the name half — with the proposed name or their own. */
    val titleAnswered: Boolean = false,
    /** The user answered the home half, wherever it settled. */
    val folderAnswered: Boolean = false,
    /** A push is in flight. One at a time: every accept read-modify-writes the same meta. */
    val isWriting: Boolean = false,
    /** A push the user asked for did not land. Never raised for the pass itself. */
    val writeFailed: Boolean = false,
    /** The folder Save files into. */
    val folderPick: FolderPick = FolderPick.Suggested,
) {
    /**
     * The proposed name, or null when there is nothing left to propose: an
     * answered offer, an empty suggestion, or a recording already called that.
     */
    val proposedTitle: String?
        get() {
            if (titleAnswered) return null
            val proposed = suggestion?.title?.trim().orEmpty()
            return proposed.takeIf { it.isNotEmpty() && it != currentTitle.trim() }
        }

    /**
     * The folders still worth offering, or none once the user has said where
     * the recording lives. The chip pointing at the folder it is already in is
     * dropped; a proposed NEW folder (null id) is never compared away, because
     * null is also "the root" and an unfiled recording is exactly the case a
     * new folder gets proposed for.
     */
    val proposedFolders: List<FilingFolderSuggestion>
        get() {
            if (folderAnswered) return emptyList()
            val folders = suggestion?.folders.orEmpty()
            return folders.filter { it.folderId == null || it.folderId != currentFolderId }.take(MAX_FOLDERS)
        }

    /** The model's best answer: what the card selects before anyone taps a chip. */
    val proposedFolder: FilingFolderSuggestion? get() = proposedFolders.firstOrNull()

    /** Where Save files the recording, or null for "leave it where it is". */
    val selectedFolder: FolderTarget?
        get() = when (val pick = folderPick) {
            FolderPick.Suggested -> proposedFolder?.let(FolderTarget::of)
            FolderPick.None -> null
            is FolderPick.Chosen -> pick.target
        }

    /**
     * A place picked in the picker that is none of the chips, drawn as one more
     * (selected) chip so the card shows where Save will put the recording.
     */
    val chosenElsewhere: FolderPick.Chosen?
        get() = (folderPick as? FolderPick.Chosen)
            ?.takeIf { chosen -> proposedFolders.none { FolderTarget.of(it) == chosen.target } }

    /** A chip's tap: select it, or — when it is the selected one — select nothing. */
    fun toggled(chip: FilingFolderSuggestion): FolderPick {
        val target = FolderTarget.of(chip)
        return if (selectedFolder == target) FolderPick.None else FolderPick.Chosen(target, chip.name)
    }

    val hasSomethingToOffer: Boolean get() = proposedTitle != null || proposedFolders.isNotEmpty()

    /**
     * What the title field starts with: the proposed name while it is still on
     * offer, the recording's own once it has been answered.
     */
    val editableTitle: String get() = proposedTitle ?: currentTitle

    /**
     * The name half has been answered and the folder half has not: the card
     * says "Renamed ✓" under the name instead of "Was: …".
     */
    val showsRenamed: Boolean get() = titleAnswered && proposedTitle == null

    /**
     * Whether the meeting screen should stay up for this: while the pass is
     * thinking, and while there is an offer the user has not answered. Every
     * other state lets the screen go back to the library as it always did.
     */
    val holdsScreen: Boolean
        get() = phase == FilingPhase.THINKING || (phase == FilingPhase.OFFERING && hasSomethingToOffer)

    private companion object {
        /**
         * One folder on the phone: the model's best answer, then 選其他資料夾…
         * and 先不歸檔. The model may return two or three (the desktop shows
         * them all), but a row of near-equal chips on a narrow screen reads as
         * "file it in all of these"; the runners-up are a tap away in the picker.
         */
        const val MAX_FOLDERS = 1
    }
}

/**
 * The post-transcription filing suggestion for the recording that just
 * finished: what it should be CALLED, and where it should LIVE — the Android
 * half of iOS `FilingSuggestionModel`.
 *
 * It waits for the UPLOAD to settle, not for the microphone to stop: a rename
 * or a re-file is a write against a recording the server already holds.
 *
 * Every part of it is best-effort. A failed folder listing, a failed pass, a
 * failed push: each leaves the recording exactly as the upload left it, and
 * only a write the user explicitly asked for ever says so.
 *
 * ## An answered offer is retired, not compared away
 *
 * Each half records what the user did ([FilingUiState.titleAnswered],
 * [FilingUiState.folderAnswered]) instead of inferring it from what the
 * recording ended up being. Comparison cannot express "answered": a name the
 * user typed into the card's title is neither the model's nor the recording's old
 * one, and a proposed new folder has no id to compare. Both flags are set by
 * [apply] — the only accept path — and only once its push has returned: a
 * write that threw leaves the offer open, because it is still worth taking.
 *
 * Plain suspend functions over a [StateFlow], so the rules can be tested
 * against a mock server without a ViewModel; the result page's `FilingCardController` owns
 * the coroutines.
 */
class FilingSuggestionModel(
    private val cloud: CloudClient,
    /**
     * The pass itself — its inputs (the stored transcript, speaker names,
     * meeting context, UI language) and the write that persists what it
     * produced. Shared with the import path, so both ask the same question.
     * Null for a model that only presents a suggestion already waiting on the
     * recording (the recording page), which never runs one.
     */
    private val pass: FilingPass? = null,
    /**
     * Told when a write put the recording in a folder — the getting-started
     * checklist's "filed", which iOS ticks from the same card.
     */
    private val onFiled: () -> Unit = {},
    /**
     * Makes the folder an answer asked for. The cloud's, except in the
     * screenshot demo, where the sample can be filed but nothing may reach the
     * network.
     */
    private val makeFolder: suspend (String) -> CloudFolder = { cloud.createFolder(it) },
) {
    private val _state = MutableStateFlow(FilingUiState())
    val state: StateFlow<FilingUiState> = _state.asStateFlow()

    /** Where the visible offer's answer is written; null once forgotten (and in the demo). */
    private var target: FilingTarget? = null

    /**
     * The recording the pass has already been spent on. Not cleared by
     * [forget]: a dismissed offer must stay dismissed however often the screen
     * recomposes.
     */
    private var consideredId: String? = null

    /**
     * Claim the pass for a finished recording. Returns false when it has
     * already been claimed for this recording, or [skip] says there is nothing
     * to do — in which case the phase settles at once and the screen behaves as
     * it always did.
     */
    fun claim(recordingId: String, skip: FilingSkip?): Boolean {
        if (consideredId == recordingId) return false
        consideredId = recordingId
        if (skip != null) {
            _state.value = FilingUiState(phase = FilingPhase.SETTLED)
            return false
        }
        _state.value = FilingUiState(phase = FilingPhase.THINKING)
        return true
    }

    /**
     * Run the pass for a recording [claim] accepted. [spoken] is the meeting's
     * final transcript as the screen holds it — read only if the uploaded meta
     * somehow carries none, since the stored one is what every other device
     * reads. Never throws: any failure is "no suggestion".
     *
     * [named] / [filed]: the user gave the meeting its name or its folder on the
     * record screen while it recorded, so that half is not offered — see
     * [FilingPass.generate].
     */
    suspend fun run(
        recordingId: String,
        spoken: List<TranscriptSegment>,
        named: Boolean = false,
        filed: Boolean = false,
    ) {
        val offered = try {
            suggest(recordingId, spoken, named, filed)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            // Best-effort by design: the recording is already safely in the
            // cloud under its clock name, and a suggestion nobody asked for is
            // not worth an error on the meeting screen.
            null
        }
        if (offered == null) {
            _state.update { it.copy(phase = FilingPhase.SETTLED) }
            return
        }
        this.target = FilingTarget.Cloud(recordingId)
        _state.value = offered
    }

    private suspend fun suggest(
        recordingId: String,
        spoken: List<TranscriptSegment>,
        named: Boolean,
        filed: Boolean,
    ): FilingUiState? {
        // The cloud's meta rather than what the screen remembers: it is what
        // the server holds — the title and folder the upload actually wrote,
        // the names typed for the speakers — and it says whether another
        // device has already spent a pass on this. The pass persists what it
        // produced before it returns, so the offer below is the same one the
        // desktop and the recording page will see if this one goes unanswered.
        val pass = this.pass ?: return null
        val generated = pass.generate(recordingId, fallbackSegments = spoken, named = named, filed = filed)
            ?: return null
        return FilingUiState(
            phase = FilingPhase.OFFERING,
            suggestion = generated.suggestion,
            currentTitle = generated.meta.title,
            currentFolderId = LibraryFolders.liveFolderId(generated.meta.folderId, generated.folders),
            existingFolders = generated.folders,
        )
    }

    // ── a suggestion that is already pending ─────────────────────────────────

    /**
     * Offer a suggestion the recording already carries — the recording page's
     * route in (a desktop pass left one in the synced meta, the backfill's
     * pass did, or the sample ships with one). iOS
     * `FilingSuggestionModel.present`.
     *
     * Safe to call again with a fuller folder list (the folders arrive after
     * the meta): an offer the user has started to answer, one being written,
     * or one they said no to ([forget] settles it) is left alone — a reload
     * racing Skip's write must not bring the card back.
     *
     * @return whether the offer is now the one on screen.
     */
    fun present(offer: PendingFiling, target: FilingTarget): Boolean {
        val current = _state.value
        if (current.phase == FilingPhase.SETTLED) return false
        if (current.isWriting || current.titleAnswered || current.folderAnswered) return false
        this.target = target
        _state.value = FilingUiState(
            phase = FilingPhase.OFFERING,
            suggestion = offer.suggestion,
            currentTitle = offer.currentTitle,
            currentFolderId = offer.currentFolderId,
            existingFolders = offer.folders,
        )
        return true
    }

    // ── accepting ────────────────────────────────────────────────────────────

    /** Move the card's selection. Writes nothing; ignored while a write is out. */
    fun pick(pick: FolderPick) {
        _state.update { if (it.isWriting) it else it.copy(folderPick = pick, writeFailed = false) }
    }

    /**
     * Save: the name as given (null = leave it) and the selected folder, in
     * one write, and then the offer is over — both halves answered, whatever
     * Save left as it was. A Save with nothing to change still tells the
     * desktop the offer was answered, as Skip does.
     *
     * @return whether the offer is now answered. False keeps it open with
     *   [FilingUiState.writeFailed] up.
     */
    suspend fun save(title: String?): Boolean {
        val target = this.target
        if (_state.value.isWriting) return false
        _state.update { it.copy(writeFailed = false) }
        val wrote = apply(title, _state.value.selectedFolder)
        if (_state.value.writeFailed) return false
        if (target != null && (!wrote || target is FilingTarget.Sample)) markAnswered(target)
        _state.update { it.copy(titleAnswered = true, folderAnswered = true) }
        return true
    }

    /**
     * "New folder…" in the picker: make it now, in the personal library, and
     * list it — the picker selects it, and Save files into it. Throws when it
     * could not be made, so the picker keeps the name on screen with its error.
     */
    suspend fun createFolder(name: String): CloudFolder {
        val created = makeFolder(name)
        _state.update { it.copy(existingFolders = it.existingFolders + created) }
        return created
    }

    /** Take the suggestion as offered: the proposed name and the best proposed folder. */
    suspend fun acceptSuggested(): Boolean {
        val current = _state.value
        return apply(current.proposedTitle, current.proposedFolder?.let(FolderTarget::of))
    }

    /**
     * Rename the recording and file it, either or both, in ONE read-modify-write
     * ([CloudClient.editRecording]) — a rename followed by a move would push a
     * copy read before the first landed. Null means "leave that one as it is";
     * a title the recording already has, or the folder it is already in, is
     * dropped the same way.
     *
     * A folder that does not exist yet is created HERE and nowhere earlier:
     * merely offering a candidate must not bring it into being.
     *
     * Every write carries `filingSuggested` and clears the pending
     * `filingSuggestion`, so the desktop does not ask again.
     *
     * @return whether a write landed. Nothing to change writes nothing.
     */
    suspend fun apply(title: String?, folder: FolderTarget?): Boolean {
        val target = this.target ?: return false
        val current = _state.value
        if (current.isWriting) return false
        val newTitle = title?.trim()?.takeIf { it.isNotEmpty() && it != current.currentTitle }
        val move = folder?.takeUnless { it.isWhere(current.currentFolderId) }
        if (newTitle == null && move == null) return false

        _state.update { it.copy(isWriting = true, writeFailed = false) }
        val landed = try {
            write(target, newTitle, move)
            true
        } catch (e: CancellationException) {
            _state.update { it.copy(isWriting = false) }
            throw e
        } catch (e: Throwable) {
            false
        }
        _state.update { it.copy(isWriting = false, writeFailed = !landed) }
        return landed
    }

    private suspend fun write(target: FilingTarget, newTitle: String?, move: FolderTarget?) {
        val share = move as? FolderTarget.Org
        val refile = move?.takeUnless { it is FolderTarget.Org }
        val folderId = refile?.let { resolve(it) }
        val moved = refile != null
        when (target) {
            is FilingTarget.Cloud -> {
                writeCloud(target.recordingId, newTitle, moved, folderId)
                // After the rename, so the organization's copy carries the new name.
                if (share != null) cloud.shareRecording(target.recordingId, share.orgId, share.folderId)
            }
            // The sample is on this phone only; there is nothing to share.
            is FilingTarget.Sample -> writeSample(target.store, newTitle, moved, folderId)
        }
        // Both halves are settled only once the push is back.
        _state.update { state ->
            state.copy(
                currentTitle = newTitle ?: state.currentTitle,
                titleAnswered = state.titleAnswered || newTitle != null,
                currentFolderId = if (moved) folderId else state.currentFolderId,
                folderAnswered = state.folderAnswered || move != null,
            )
        }
        if (folderId != null || share != null) onFiled()
        // The sample's offer is over once both halves are: it must not come
        // back the next time the sample is opened. (A cloud recording's is
        // already cleared by the push above.)
        if (target is FilingTarget.Sample && !_state.value.hasSomethingToOffer) {
            target.store.answerSuggestion()
        }
    }

    /** One read-modify-write of the meta, answering the offer on the way. */
    private suspend fun writeCloud(id: String, newTitle: String?, moved: Boolean, folderId: String?) {
        cloud.editRecording(id) { meta ->
            val renamed = if (newTitle != null) meta.withTitle(newTitle) else meta
            val filed = if (moved) renamed.withFolderId(folderId) else renamed
            filed.withFilingAnswered()
        }
    }

    /** The sample's local entry. */
    private suspend fun writeSample(store: SampleFilingTarget, newTitle: String?, moved: Boolean, folderId: String?) {
        if (newTitle != null) store.setTitle(newTitle)
        if (moved) store.setFolder(folderId)
    }

    /** The personal folder id a target files into, creating a new folder when asked to. */
    private suspend fun resolve(target: FolderTarget): String? = when (target) {
        is FolderTarget.Existing -> target.id
        FolderTarget.Root, is FolderTarget.Org -> null
        is FolderTarget.New -> createFolder(target.name).id
    }

    /**
     * Name the recording with the offer's title now, and leave the folder half
     * on offer — the result page's way, iOS `FilingSuggestionModel.applyTitle`
     * (the desktop's `applySuggestedTitle`): the page shows one folder to
     * confirm under a name that is already there, rather than a form.
     *
     * Only while the recording is still called what it was when the offer
     * was made: a rename in the meantime (here, or on another device) is the
     * user's answer, and the title is dropped. Either way the title half is
     * answered. The folder half stays pending in the meta, title-less, so the
     * desktop and a later visit offer the same folder and never a second name.
     *
     * @return whether the recording now has the proposed name.
     */
    suspend fun applyProposedTitle(): Boolean {
        val target = this.target ?: return false
        val current = _state.value
        if (current.isWriting) return false
        val title = current.proposedTitle ?: return false
        val expected = current.currentTitle
        val folders = current.suggestion?.folders.orEmpty()
        _state.update { it.copy(isWriting = true) }
        val renamed = try {
            when (target) {
                is FilingTarget.Cloud -> writeCloudTitle(target.recordingId, title, expected, folders)
                is FilingTarget.Sample -> {
                    target.store.setTitle(title)
                    true
                }
            }
        } catch (e: CancellationException) {
            _state.update { it.copy(isWriting = false) }
            throw e
        } catch (e: Throwable) {
            false
        }
        _state.update {
            it.copy(
                isWriting = false,
                titleAnswered = true,
                currentTitle = if (renamed) title else it.currentTitle,
            )
        }
        if (target is FilingTarget.Sample && !_state.value.hasSomethingToOffer) target.store.answerSuggestion()
        return renamed
    }

    /**
     * [applyProposedTitle]'s read-modify-write of a cloud recording's meta: the
     * title half answered, the folder half left pending title-less (or the
     * whole offer answered when it had no folder), and the name written only
     * if the recording is still called [expected].
     *
     * @return whether the name was written.
     */
    private suspend fun writeCloudTitle(
        id: String,
        title: String,
        expected: String,
        folders: List<FilingFolderSuggestion>,
    ): Boolean {
        var wrote = false
        cloud.editRecording(id) { meta ->
            val pending = if (folders.isEmpty()) {
                meta.withFilingAnswered()
            } else {
                meta.withFilingSuggestion(FilingSuggestion(title = "", folders = folders))
            }
            if (meta.title == expected) {
                wrote = true
                pending.withTitle(title)
            } else {
                pending
            }
        }
        return wrote
    }

    // ── declining ────────────────────────────────────────────────────────────

    /**
     * The user said no, or finished with the offer. The offer goes at once —
     * a dismiss that waits on the network reads as a broken button — and the
     * target it belonged to comes back, for [markAnswered] to write the answer
     * behind it.
     */
    fun forget(): FilingTarget? {
        val target = this.target
        this.target = null
        _state.value = FilingUiState(phase = FilingPhase.SETTLED)
        return target
    }

    /**
     * Write "answered" and nothing else — what Skip still owes the desktop
     * (`filingSuggested`, and the pending suggestion cleared), or the sample
     * its `suggestionPending = false`. Failure is ignored: the worst case is
     * the offer coming back once more on a recording that was already dealt
     * with here.
     */
    suspend fun markAnswered(target: FilingTarget) {
        try {
            when (target) {
                is FilingTarget.Cloud -> cloud.editRecording(target.recordingId) { it.withFilingAnswered() }
                is FilingTarget.Sample -> target.store.answerSuggestion()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            // See above: best-effort.
        }
    }

    /**
     * The screenshot demo: an offer worth capturing, over a recording that has
     * landed under its clock name. No recording id, so a tap on the demo's own
     * buttons writes nothing — there is no account behind the fixtures.
     */
    fun seedDemo(
        recordingId: String,
        suggestion: FilingSuggestion,
        currentTitle: String,
        folders: List<CloudFolder>,
    ) {
        // Claimed, so the screen's own `consider` for the same recording is a
        // no-op rather than settling the offer away as a demo skip.
        consideredId = recordingId
        this.target = null
        _state.value = FilingUiState(
            phase = FilingPhase.OFFERING,
            suggestion = suggestion,
            currentTitle = currentTitle,
            existingFolders = folders,
        )
    }

    companion object {
        /**
         * Why a finished recording gets no filing pass, or null when it should.
         * The same rules as iOS: only a recording that is actually in the cloud,
         * saved to the personal library, with something said in it.
         */
        fun skipReason(
            finished: MeetingState.Finished,
            destination: SaveDestination,
            spoken: List<TranscriptSegment>,
            demo: Boolean,
        ): FilingSkip? = when {
            demo -> FilingSkip.DEMO
            finished.recordingId == null || finished.dropped || finished.pendingUpload -> FilingSkip.NOT_UPLOADED
            destination.isOrg -> FilingSkip.ORG_DEFAULT
            spoken.isEmpty() -> FilingSkip.NO_TRANSCRIPT
            else -> null
        }

        /** Only what was actually said: final segments with words in them. */
        fun spoken(segments: List<TranscriptSegment>): List<TranscriptSegment> =
            segments.filter { it.isFinal && it.text.isNotBlank() && !it.id.endsWith(MeetingUploader.TAIL_SUFFIX) }
    }
}

/**
 * A suggestion already waiting on a recording, with what the recording is now
 * — what [FilingSuggestionModel.present] offers.
 */
data class PendingFiling(
    val suggestion: FilingSuggestion,
    val currentTitle: String,
    /** The live folder the recording is in; null is the root (orphans included). */
    val currentFolderId: String?,
    /** The personal folders, for the picker and the "existing folder" captions. */
    val folders: List<CloudFolder>,
)

/** Whether filing into this target would leave the recording where it already is. */
private fun FolderTarget.isWhere(currentFolderId: String?): Boolean = when (this) {
    is FolderTarget.Existing -> id == currentFolderId
    FolderTarget.Root -> currentFolderId == null
    is FolderTarget.New, is FolderTarget.Org -> false
}
