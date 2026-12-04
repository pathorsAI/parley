package com.pathors.parley.upload

import android.content.Context
import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.cloud.CloudException
import com.pathors.parley.cloud.RecordingMeta
import com.pathors.parley.cloud.RecordingMetaLocks
import com.pathors.parley.cloud.RecordingSource
import com.pathors.parley.cloud.RecordingSummary
import com.pathors.parley.cloud.toDtos
import com.pathors.parley.kit.BatchJobStore
import com.pathors.parley.kit.BatchTranscriber
import com.pathors.parley.kit.FileBatchJobStore
import com.pathors.parley.kit.GapBackfill
import com.pathors.parley.kit.ManualRetryBudget
import com.pathors.parley.kit.OggOpusSlicer
import com.pathors.parley.kit.TranscriptCoverage
import com.pathors.parley.playback.AudioRetention
import com.pathors.parley.playback.LocalAudioStore
import com.pathors.parley.util.deleteQuietly
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** What one [TranscriptBackfiller.drain] pass achieved. */
data class BackfillResult(
    /** Recordings whose transcript was replaced (or confirmed not worth replacing). */
    val repaired: Int,
    /** Still waiting after the pass. */
    val remaining: Int,
    /**
     * Requests dropped because they can never run: their audio blob was gone,
     * or the cloud refused the file outright (413, too large for hosted
     * transcription). Either would otherwise block the queue head forever.
     */
    val discarded: Int = 0,
    /** Why the pass stopped early, if it did. Null means the queue drained clean. */
    val failure: Throwable? = null,
)

/**
 * A re-transcription was asked for on a recording that has already used up
 * [TranscriptCoverage.BackfillPolicy.maxManualRetries].
 *
 * A typed refusal rather than a silent no-op: the entry point is expected to be
 * disabled in that case, so reaching here means a screen was open while the last
 * run finished elsewhere, and the person deserves to be told which it was.
 */
class ManualRetryBudgetSpentException(val recordingId: String) :
    IllegalStateException("manual retry budget spent for $recordingId")

/**
 * What a recording's re-transcription is actually doing, as opposed to what
 * the queue directory happens to contain — iOS `MeetingUploader.BackfillState`.
 *
 * The distinction is the bug this type exists for (iOS 1.14). "Is there a
 * manifest" cannot tell a run that is under way from one the system killed
 * with the app, so a screen that asked it spun "Re-transcribing…" over a
 * request nothing was running, with the retry that would have moved it
 * disabled because of it.
 */
sealed interface BackfillStatus {
    /** Nothing queued for this recording. */
    data object None : BackfillStatus

    /** A run is alive in this process right now. */
    data object Running : BackfillStatus

    /**
     * A manifest is on disk and nothing is running it. [lastAttemptAtMs] is
     * when a run last started — null if none ever has.
     */
    data class Queued(val lastAttemptAtMs: Long?) : BackfillStatus
}

/**
 * The transcript safety net: recordings whose live transcript came up short get
 * the audio it is missing transcribed again and the words merged in.
 *
 * ## Why this exists at all
 *
 * A live relay leg can die without saying so, and until now an Android meeting
 * that lost its relay lost those minutes permanently. Nothing on the server side
 * transcribes an uploaded recording — that is a client's job on every platform,
 * and iOS has been doing it since `MeetingUploader.syncPendingBackfills`. This
 * is the Android half.
 *
 * ## Automatic runs fill gaps; a manual one is whole-file
 *
 * An automatic run used to re-transcribe the whole file and replace the
 * transcript, which billed the entire recording a second time even when the
 * live leg had covered nearly all of it (pathorsAI/parley-internal#109). It now
 * sends only the uncovered stretches ([GapBackfill.plan]), cut out of the Ogg as
 * one file ([OggOpusSlicer]) and transcribed as one job under its own resume
 * key ([gapJobKey]), and merges what comes back into the live transcript, which
 * is kept untouched. The seam that costs — another model's speaker numbering
 * meeting the live one — is avoided by leaving gap segments' speaker unknown.
 *
 * A plan that is the whole recording (no live transcript at all), a file the
 * slicer cannot read, and every hand-triggered run take the old whole-file
 * path: transcribe everything, replace the transcript. Somebody asking for a
 * re-run is asking for a different answer over all of it, not a patch.
 *
 * ## What a run is allowed to change
 *
 * The transcript and the duration, and on a recording that has a life of its own
 * (speaker names typed in, a desktop analysis, a brief) nothing else — see
 * [RecordingMeta.replacingTranscript]. The audio in the cloud is untouched: it
 * is the very file that was re-transcribed, so this is a metadata push only and
 * the recording keeps its id, its folder and its sharing.
 */
class TranscriptBackfiller(
    private val cloud: CloudClient,
    private val queue: PendingBackfillQueue,
    private val ledger: ManualRetryLedger,
    /** Injectable so tests drive the polling loop without a network or a clock. */
    private val transcriber: BatchTranscriber = BatchTranscriber(cloud),
    /** Where a kept recording's audio goes once a run is over. Null always deletes. */
    private val localAudio: LocalAudioStore? = null,
    /** "Keep audio on this phone", read at retirement time. See [MeetingUploader]. */
    private val keepsAudioOnPhone: suspend () -> Boolean = { false },
    private val policy: TranscriptCoverage.BackfillPolicy =
        TranscriptCoverage.BackfillPolicy.STANDARD,
    /** The clock a run's start is stamped with. Injectable for tests. */
    private val now: () -> Long = System::currentTimeMillis,
    /**
     * The personal dictionary's recognition terms, read at the start of each
     * run and sent as the batch job's `terms` (iOS `MeetingUploader` passes
     * `LexiconStore.recognitionTerms()` the same way).
     */
    private val recognitionTerms: () -> List<String> = { emptyList() },
    /**
     * The audio level of each planned gap range, one dBFS value per
     * [GapBackfill.ENERGY_FRAME_MS] frame, so silence inside the gaps is never
     * sent to STT ([GapBackfill.refine]). Null when it could not be read: the
     * plan is then sent unchanged. Injectable because decoding needs a Context
     * and `MediaCodec`, which plain JVM tests have neither of; the default
     * measures nothing.
     */
    private val gapLevels: suspend (File, List<TranscriptCoverage.Span>) -> List<DoubleArray>? =
        { _, _ -> null },
) {
    private val drainMutex = Mutex()

    private val _running = MutableStateFlow<Set<String>>(emptySet())

    /**
     * The recordings a run is alive for in this process, right now. In memory
     * on purpose: a process that dies takes its runs with it, and a set that
     * outlived them would be the very "it says it's running but it isn't" this
     * exists to end.
     */
    val running: StateFlow<Set<String>> = _running.asStateFlow()

    private val _landed = MutableStateFlow(0)

    /**
     * Bumped every time a run finishes for some recording — iOS
     * `AppState.backfillRevision`.
     *
     * A counter rather than the recording's id on purpose: the queue drains on
     * launch, on sign-in, on every foregrounding and from the Re-transcribe tap,
     * so a better transcript can land while somebody is reading the recording it
     * belongs to, and a detail screen that re-reads its meta on every bump costs
     * one wasted fetch where matching ids would cost bookkeeping.
     */
    val landed: StateFlow<Int> = _landed.asStateFlow()

    // ── what a screen needs to know ──────────────────────────────────────────

    /** How many recordings are waiting for a better transcript. */
    suspend fun pendingCount(): Int = withContext(Dispatchers.IO) { queue.count() }

    /**
     * Whether this recording has a re-transcription waiting or in flight, so a
     * detail screen can say so and not offer a second one.
     */
    suspend fun isQueued(id: String): Boolean = withContext(Dispatchers.IO) { queue.has(id) }

    /**
     * Whether this recording's re-transcription is running, merely waiting, or
     * not queued at all. Keyed off the manifest file rather than a successful
     * decode: a manifest this build cannot read is still work somebody is owed.
     */
    suspend fun status(id: String): BackfillStatus {
        if (id in _running.value) return BackfillStatus.Running
        return withContext(Dispatchers.IO) {
            if (!queue.has(id)) {
                BackfillStatus.None
            } else {
                BackfillStatus.Queued(lastAttemptAtMs = queue.request(id)?.lastAttemptAtMs)
            }
        }
    }

    /** How many hand-triggered re-runs this recording has left, 0…3. */
    suspend fun retriesRemaining(id: String): Int =
        withContext(Dispatchers.IO) { ledger.read().remaining(id, policy) }

    /** The whole ledger, for a screen that wants more than one recording's count. */
    suspend fun retryBudget(): ManualRetryBudget = withContext(Dispatchers.IO) { ledger.read() }

    /**
     * Forget a recording: drop anything queued for it and give its budget back.
     * For a deletion, so neither outlives the recording it belongs to.
     */
    suspend fun forget(id: String) {
        withContext(Dispatchers.IO) {
            queue.remove(id)
            ledger.forget(id)
            gapSliceFile(queue.audioFile(id)).deleteQuietly()
        }
        transcriber.forgetJob(id)
        transcriber.forgetJob(gapJobKey(id))
    }

    // ── asking for one by hand ───────────────────────────────────────────────

    /**
     * Queue a re-transcription somebody asked for, on a recording that is
     * already in the cloud.
     *
     * The same queue the automatic backfill uses, and deliberately so: the work
     * is identical — transcribe the whole file, push the metadata, leave the
     * audio in the cloud alone — and a second mechanism would be a second set of
     * retry, persistence and cap bugs. What differs is only how it got there,
     * which is what [BackfillRequest.manualRetries] records.
     *
     * The audio is **copied**, not moved: [audio] is the file the player on
     * screen is reading from.
     *
     * Personal scope only. The caller enforces that (the entry point is hidden
     * in org scope) because only the personal endpoints can be re-pushed from
     * the phone at all.
     *
     * @param meta the recording's full entry as the cloud holds it, for the
     *   request's id, title and fallback transcript. The run itself re-reads
     *   the entry before it pushes and edits the new transcript into THAT, so
     *   a rename, a move or a filing answer made while the job ran survives
     *   it along with the analysis.
     * @param summary the library card, when the caller has one. A detail screen
     *   fetches only the meta, so null derives it via [RecordingSummary.fromMeta]
     *   rather than making every caller find one.
     * @throws ManualRetryBudgetSpentException when the cap is used up.
     */
    suspend fun requestRetranscription(
        meta: RecordingMeta,
        audio: File,
        summary: RecordingSummary? = null,
    ): Unit = withContext(Dispatchers.IO) {
        val resolved = summary ?: RecordingSummary.fromMeta(meta)
        val id = resolved.id.ifEmpty { meta.id }
        require(id.isNotEmpty()) { "a re-transcription needs a recording id" }
        require(audio.isFile && audio.length() > 0L) { "no audio to re-transcribe for $id" }

        val budget = ledger.read()
        if (!budget.allowsRetry(id, policy)) throw ManualRetryBudgetSpentException(id)

        val folderId = meta.folderId ?: resolved.folderId
        val createdAt = if (meta.createdAt > 0) meta.createdAt else resolved.createdAt
        val pending = PendingUpload(
            id = id,
            title = meta.title.ifEmpty { resolved.title },
            source = meta.source.ifEmpty { resolved.source.ifEmpty { RecordingSource.LIVE } },
            startedAtMs = createdAt.toLong(),
            durationMs = maxOf(meta.durationMs, resolved.durationMs),
            // What the recording reads as today. Only a fallback — the new
            // transcript replaces it — but a request carrying no transcript at
            // all would push a blank one if the job came back empty and the
            // fallback path were ever taken.
            segments = meta.segments.filter {
                it.isFinal && !it.id.endsWith(MeetingUploader.TAIL_SUFFIX)
            },
            folderId = folderId,
        )

        // Over whatever is already queued for this recording — an automatic
        // backfill, or one of these whose run never landed.
        val queued = queue.request(id)?.manualRetries ?: 0
        val request = BackfillRequest(
            pending = pending,
            folderId = folderId,
            manualRetries = maxOf(queued + 1, budget.nextAttempt(id)),
            existingMeta = meta.raw,
            existingSummary = resolved,
        )
        // A failure here leaves nothing behind — the queue gives the file back
        // rather than keep an Ogg no manifest points at — and reaches the caller,
        // because a re-transcription that was silently not queued is worse than
        // one that said so.
        queue.enqueueCopying(request, audio)
    }

    // ── running them ─────────────────────────────────────────────────────────

    /**
     * Transcribe everything queued and replace the transcripts that came up
     * short, oldest first.
     *
     * Safe to call concurrently; passes are serialized by a mutex. Never urgent:
     * one failure stops the pass, because a flat network will fail the next one
     * the same way and the recording is already safely in the cloud with the
     * transcript it has.
     */
    suspend fun drain(): BackfillResult = drainMutex.withLock {
        val requests = withContext(Dispatchers.IO) { queue.list() }
        var repaired = 0
        var discarded = 0
        var failure: Throwable? = null

        for (request in requests) {
            val audio = queue.audioFile(request.id)
            if (!withContext(Dispatchers.IO) { audio.isFile && audio.length() > 0L }) {
                // The manifest outlived its blob (an interrupted enqueue, or a
                // user clearing app storage). It can never be run, and keeping
                // it would block the queue head forever — the same protection
                // MeetingUploader.drain gives the upload queue.
                withContext(Dispatchers.IO) { queue.remove(request.id) }
                discarded++
                continue
            }
            when (val outcome = runOne(request, audio)) {
                Outcome.Repaired -> repaired++
                Outcome.Retired -> discarded++
                is Outcome.Failed -> {
                    failure = outcome.error
                    break
                }
            }
        }

        BackfillResult(
            repaired = repaired,
            remaining = withContext(Dispatchers.IO) { queue.count() },
            discarded = discarded,
            failure = failure,
        )
    }

    private sealed interface Outcome {
        data object Repaired : Outcome
        data object Retired : Outcome
        data class Failed(val error: Throwable) : Outcome
    }

    /** One request of [drain]: run it, retire it on a final refusal, or report the failure that stops the pass. */
    private suspend fun runOne(request: BackfillRequest, audio: File): Outcome {
        markAttempt(request)
        _running.update { it + request.id }
        try {
            run(request, audio)
            _landed.update { it + 1 }
            return Outcome.Repaired
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (!isFinalRefusal(e)) return Outcome.Failed(e)
            // The cloud will never take this file (413: past what hosted
            // transcription accepts), so asking again on every pass only
            // keeps the recordings queued behind it waiting forever. The
            // recording itself is already in the cloud with the live
            // transcript it has; only the repair is given up, the way a
            // recording that vanished (404 on the re-read) is.
            retireRefused(request, audio)
            return Outcome.Retired
        } finally {
            _running.update { it - request.id }
        }
    }

    /** Give up on a request the cloud has refused for good; see [isFinalRefusal]. */
    private suspend fun retireRefused(request: BackfillRequest, audio: File) {
        // No log line: this class runs under plain JVM tests, where
        // android.util.Log is not available. [BackfillResult.discarded] counts it.
        transcriber.forgetJob(request.id)
        transcriber.forgetJob(gapJobKey(request.id))
        finish(request.id, audio)
    }

    /**
     * [drain], again while a clean pass leaves requests behind — ones queued
     * while it ran, which a pass started before them never saw. At most
     * [maxPasses]; stops at the first pass that fails.
     */
    suspend fun drainUntilSettled(maxPasses: Int = DEFAULT_MAX_PASSES): BackfillResult {
        var result = drain()
        var passes = 1
        while (result.failure == null && result.remaining > 0 && passes < maxPasses) {
            result = drain()
            passes++
        }
        return result
    }

    /**
     * Stamp a request as tried, in its manifest, before the work starts — so a
     * run the system kills still leaves its time behind. Guarded on the
     * manifest still being there, so this never writes one back that
     * something else has just finished and deleted. Best-effort: a stamp that
     * fails costs a less specific sentence, never the run.
     */
    private suspend fun markAttempt(request: BackfillRequest) = withContext(Dispatchers.IO) {
        if (!queue.has(request.id)) return@withContext
        runCatching {
            queue.writeManifest(
                request.copy(lastAttemptAtMs = now(), attemptCount = request.attemptCount + 1),
            )
        }
        Unit
    }

    private suspend fun run(request: BackfillRequest, audio: File) {
        val id = request.id
        if (!request.isManual) {
            val report = coverage(request.pending)
            val planned = GapBackfill.plan(report)
            // No live transcript at all: the whole file, silence and all.
            val wholeFile = GapBackfill.isWholeFile(planned, report.totalMs)
            val plan = if (wholeFile) planned else withoutSilence(audio, planned, report)
            // Only pauses shorter than a gap worth sending, or silence: no STT at all.
            if (plan.isEmpty()) {
                finish(id, audio)
                return
            }
            if (!wholeFile && runGaps(request, audio, plan, report.totalMs)) return
        }
        // Same call the import path makes: no language hints, so the cloud
        // auto-detects exactly as the desktop does with an empty list.
        //
        // Keyed by the recording, so a run that was cut short — the process
        // frozen or killed in the background — picks up the job it already
        // uploaded instead of uploading the same hour of audio again.
        val transcript = transcriber.transcribe(
            audio = audio,
            diarization = true,
            languageHints = emptyList(),
            terms = recognitionTerms(),
            resumeKey = id,
        )

        // The transcription has completed and been billed, so a hand-triggered
        // run is charged *here* — after the call that could have thrown, and
        // before the empty-transcript exit below. Everything above this line can
        // fail for free; nothing below it can fail in a way that gives the hour
        // back.
        if (request.isManual) withContext(Dispatchers.IO) { ledger.spend(id) }

        // A job that came back with nothing is not an improvement on a thin
        // transcript — keep what the meeting already had rather than blanking
        // it, and stop retrying audio that has now been paid for once.
        if (transcript.segments.isEmpty()) {
            finish(id, audio)
            return
        }

        val segments = transcript.segments.toDtos()
        val durationMs = maxOf(request.pending.durationMs, transcript.durationMs.toDouble())

        // Read the recording as it stands right now and edit the transcript
        // inside it — on BOTH paths.
        //
        // The batch job takes minutes and the run may happen on a later launch,
        // and in between the user may have renamed the recording, moved it, and
        // answered (or been offered) a filing suggestion on it; a desktop may
        // have analysed it. The automatic path used to rebuild the entry out of
        // `request.pending`, and the manual one pushed the copy of the meta it
        // captured when the re-transcription was *asked for*: either way the
        // push put an old name back over the one the user typed, along with the
        // old folder, `filingSuggested`/`filingSuggestion` and analysis — a
        // rename undone later by a background job is silent data loss. (iOS
        // fixed the same thing in 1.14.) `request.existingMeta` stays in the
        // manifest for older builds; it is no longer pushed. `request.folderId`
        // is not applied either: the recording's own folder is the current one.
        //
        // Not wrapped in a fallback: a fetch that failed would leave only the
        // stale copy to push, which is the very thing this exists to stop. The
        // request stays queued, and the network that just failed here is the
        // network the push below needs anyway — except for a recording that is
        // gone (404), which a push would resurrect, and which is finished
        // instead.
        //
        // The read and the push hold the recording's meta lock, so a study
        // stage or a rename landing meanwhile on this phone is read here
        // rather than pushed over.
        RecordingMetaLocks.withLock<Unit>(id) {
            val current = try {
                cloud.recordingMeta(id)
            } catch (e: CloudException) {
                if (!e.isNotFound) throw e
                return@withLock
            }
            val meta = current.replacingTranscript(segments, durationMs)
            val summary = repushSummary(meta, request.pending)

            // Audio is already in the cloud and unchanged, so this is a metadata
            // push only.
            cloud.pushRecording(id, summary, meta)
        }
        finish(id, audio)
    }

    /** [plan] with the silence in its gaps left out; unchanged when the levels cannot be read. */
    private suspend fun withoutSilence(
        audio: File,
        plan: List<TranscriptCoverage.Span>,
        report: TranscriptCoverage.Report,
    ): List<TranscriptCoverage.Span> {
        if (plan.isEmpty()) return plan
        val levels = gapLevels(audio, plan) ?: return plan
        return GapBackfill.refine(report, plan, levels)
    }

    /**
     * The gap path of [run]: slice [plan] out of [audio], transcribe that, merge
     * it into the recording's current transcript and push. False when the file
     * could not be sliced, so the caller transcribes the whole file instead —
     * correctness over savings.
     */
    private suspend fun runGaps(
        request: BackfillRequest,
        audio: File,
        plan: List<TranscriptCoverage.Span>,
        totalMs: Long,
    ): Boolean {
        val id = request.id
        val slice = gapSliceFile(audio)
        try {
            // No log line on failure: this class runs under plain JVM tests,
            // where android.util.Log is not available.
            val pieces = withContext(Dispatchers.IO) {
                runCatching {
                    audio.inputStream().buffered().use { input ->
                        slice.outputStream().buffered().use { output ->
                            OggOpusSlicer.slice(input, plan, output)
                        }
                    }
                }.getOrNull()
            } ?: return false

            // Its own key: a whole-file job an older build left under `id` must
            // never be read through this slice's piece table, nor this one
            // through none.
            val transcript = transcriber.transcribe(
                audio = slice,
                diarization = true,
                languageHints = emptyList(),
                terms = recognitionTerms(),
                resumeKey = gapJobKey(id),
            )
            val mapped = GapBackfill.mapToRecording(transcript.segments, pieces, totalMs).toDtos()

            // Same re-read under the meta lock as the whole-file path, and for
            // the same reasons; see [run].
            RecordingMetaLocks.withLock<Unit>(id) {
                val current = try {
                    cloud.recordingMeta(id)
                } catch (e: CloudException) {
                    if (!e.isNotFound) throw e
                    return@withLock
                }
                val merged = GapBackfill.merge(
                    live = current.segments,
                    mapped = mapped,
                    totalMs = maxOf(totalMs, current.durationMs.toLong()),
                ) { GapBackfill.Timing(it.id, it.isFinal, it.startMs, it.endMs, it.text) }
                    ?: return@withLock
                // The recording's own duration: the job's is the slice's length.
                val meta = current.replacingTranscript(merged, current.durationMs)
                cloud.pushRecording(id, repushSummary(meta, request.pending), meta)
            }
            finish(id, audio)
            return true
        } finally {
            withContext(Dispatchers.IO) { slice.deleteQuietly() }
        }
    }

    /**
     * The summary that goes up beside a re-pushed meta, derived from that meta rather than from the queued request: every field
     * except the ones the transcript speaks for is a fact the *recording* owns
     * — its name, its folder, how much analysis is on it — and the request is
     * out of date about all of them by the time the run happens. [fallback]
     * covers a meta too sparse to name itself, which the server should never
     * return but is cheap to survive.
     */
    private fun repushSummary(meta: RecordingMeta, fallback: PendingUpload): RecordingSummary {
        val derived = RecordingSummary.fromMeta(meta)
        return derived.copy(
            id = derived.id.ifEmpty { fallback.id },
            title = derived.title.ifEmpty { fallback.title },
            source = if (meta.raw.containsKey(SOURCE_KEY)) derived.source else fallback.source,
            createdAt = if (derived.createdAt > 0) derived.createdAt else fallback.startedAtMs.toDouble(),
            // The audio this run transcribed is the blob the cloud holds.
            hasAudio = true,
        )
    }

    /**
     * A backfill that is over, whichever way it ended.
     *
     * The Ogg has been paid for twice by now — once live, once in the batch job
     * — so this is the last chance to keep it, and it is taken on exactly the
     * same terms as a plain upload's: into the local store if the phone keeps
     * its audio, deleted otherwise. A failed move deletes rather than leaving
     * bytes in a directory nothing reads any more.
     */
    private suspend fun finish(id: String, audio: File) = withContext(Dispatchers.IO) {
        queue.removeManifest(id)
        if (!audio.isFile) return@withContext
        val store = localAudio
        if (store != null && keepsAudioOnPhone() && store.put(id, audio)) return@withContext
        audio.deleteQuietly()
    }

    companion object {
        private const val SOURCE_KEY = "source"

        /**
         * Whether [failure] is the cloud refusing this one file for good, so
         * that retrying it can never succeed and it must not stay at the head
         * of the oldest-first queue.
         *
         * Only 413 today: the request body is past the batch route's limit, and
         * the same bytes will be past it on every later pass. Every other
         * failure stops the pass and keeps the request, because a network, a
         * quota or a session coming back is what clears it.
         */
        fun isFinalRefusal(failure: Throwable): Boolean =
            (failure as? CloudException)?.status == 413
        private const val DEFAULT_MAX_PASSES = 3

        /** The batch-job resume key of a recording's gap run, apart from its whole-file one. */
        fun gapJobKey(id: String): String = "$id#gaps"

        /** Where a gap run writes its slice: beside the queued audio, deleted when the run ends. */
        internal fun gapSliceFile(audio: File): File =
            File(audio.parentFile, audio.name.removeSuffix(".ogg") + ".gaps.ogg")

        /** Where the batch jobs a run has uploaded are remembered — see [BatchTranscriber]. */
        fun jobStore(context: Context): BatchJobStore =
            FileBatchJobStore(File(context.filesDir, BATCH_JOBS_DIRECTORY))

        private const val BATCH_JOBS_DIRECTORY = "batch-jobs"

        fun create(context: Context, cloud: CloudClient): TranscriptBackfiller {
            val retention = AudioRetention(context)
            return TranscriptBackfiller(
                cloud = cloud,
                queue = PendingBackfillQueue.default(context),
                ledger = ManualRetryLedger.default(context),
                transcriber = BatchTranscriber(cloud, jobs = jobStore(context)),
                localAudio = LocalAudioStore.default(context),
                keepsAudioOnPhone = retention::keepsAudioOnPhoneNow,
                gapLevels = { audio, ranges -> GapAudioLevels.measure(context, audio, ranges) },
            )
        }

        /**
         * How much of [pending]'s audio its transcript accounts for.
         *
         * Here rather than in [MeetingUploader] because the DTO-to-span mapping
         * and the queue that acts on it belong to the same idea, and because a
         * test can ask this question without a cloud, a queue or a file. The
         * decision is the caller's: ask the returned report
         * [TranscriptCoverage.Report.needsBackfill].
         */
        fun coverage(pending: PendingUpload): TranscriptCoverage.Report {
            val totalMs = pending.durationMs.coerceAtLeast(0.0).toLong()
            val spans = pending.segments.mapNotNull {
                TranscriptCoverage.coverageSpan(it.id, it.isFinal, it.startMs, it.endMs, totalMs)
            }
            return TranscriptCoverage.reportOfSpans(spans, totalMs)
        }
    }
}
