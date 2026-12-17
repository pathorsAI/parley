package com.pathors.parley.upload

import android.content.Context
import com.pathors.parley.cloud.AudioPart
import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.cloud.CloudException
import com.pathors.parley.cloud.RecordingMeta
import com.pathors.parley.cloud.RecordingSource
import com.pathors.parley.cloud.RecordingSummary
import com.pathors.parley.cloud.TranscriptSegmentDto
import com.pathors.parley.cloud.msPrimitive
import com.pathors.parley.library.SaveDestination
import com.pathors.parley.library.SaveLocationStore
import com.pathors.parley.meeting.AgendaItem
import com.pathors.parley.playback.AudioRetention
import com.pathors.parley.playback.LocalAudioStore
import com.pathors.parley.util.deleteQuietly
import java.io.File
import java.io.IOException
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * One finished recording being handed to [MeetingUploader.enqueue].
 *
 * The recording's parameters travel as one object rather than as a long
 * argument list: they describe a single thing, they are always passed together,
 * and the defaults (a fresh id, "now", a live capture) are the same at every
 * call site.
 *
 * [audio] is MOVED into the queue directory by [MeetingUploader.enqueue]; the
 * caller must not touch it afterwards.
 */
data class EnqueueRequest(
    val audio: File,
    val title: String,
    val durationMs: Double,
    val segments: List<TranscriptSegmentDto> = emptyList(),
    val startedAtMs: Long = System.currentTimeMillis(),
    val source: String = RecordingSource.LIVE,
    val id: String = MeetingUploader.newRecordingId(),
    /**
     * A personal folder chosen for this one recording. Wins over the default
     * save location, and means "personal, here" — no org copy.
     */
    val folderId: String? = null,
    /**
     * Where this recording goes, when the caller has decided. Null means the
     * uploader's default (the "Default save location" setting) unless
     * [folderId] was given. See [MeetingUploader.resolveDestination].
     */
    val destination: SaveDestination? = null,
    /**
     * The user typed [title] on the record screen, rather than it being the
     * clock name — the filing pass must not propose over it. iOS
     * `PendingUpload.namedByUser`.
     */
    val namedByUser: Boolean = false,
    /** [destination] is a folder the user picked on the record screen, not the default. */
    val filedByUser: Boolean = false,
    /**
     * What the meeting was prepared with — a meeting draft's context, when it
     * was started from one. Saved into the recording's `meetingContext`.
     */
    val meetingContext: String = "",
    /** The meeting's agenda as ticked, when it was started from a draft. Saved into the recording's `agenda`. */
    val agenda: List<AgendaItem> = emptyList(),
)

/**
 * What the upload queue is doing, as [MeetingUploader.activity] reports it.
 *
 * @param running a pass holds the queue right now.
 * @param passes how many passes have ended since the process started — a
 *   change is the signal to re-read the queue.
 * @param last how the last pass ended; null before the first, and after a pass
 *   that threw or was cancelled (which still counts in [passes]).
 */
data class UploadActivity(
    val running: Boolean = false,
    val passes: Long = 0,
    val last: DrainResult? = null,
) {
    /** This activity once a pass has ended with [result] (null: it threw). */
    fun ended(result: DrainResult?): UploadActivity =
        UploadActivity(running = false, passes = passes + 1, last = result)

    /** The last pass stopped on a 402: what is queued waits for the quota to reset. */
    val waitingForQuota: Boolean get() = last?.quotaExhausted == true

    /**
     * The last pass changed what the cloud library shows — something reached
     * it — or found the session gone, which the library's own load reports.
     * Anything else changed at most the queue, which is cheaper to re-read.
     */
    val changedLibrary: Boolean get() = last?.let { it.uploaded > 0 || it.signedOut } == true
}

/** What one [MeetingUploader.drain] pass achieved. */
data class DrainResult(
    /** Recordings fully uploaded (audio + summary/meta) and removed from the queue. */
    val uploaded: Int,
    /**
     * Still waiting after the pass, parked ones included — what a "N waiting
     * to upload" badge shows.
     */
    val remaining: Int,
    /**
     * Manifests dropped from the queue because their audio blob is gone or
     * empty — there was nothing left to upload or to lose. A refusal never
     * lands here: it parks the recording (see [parked]).
     */
    val discarded: Int = 0,
    /**
     * Why the pass stopped early, or the last refusal it parked a recording
     * over on the way through. Null means nothing went wrong at all.
     */
    val failure: Throwable? = null,
    /**
     * The recordings this pass tried and the server refused (a 4xx that
     * waiting will not clear), by id, with the refusal. They are **parked**
     * in the queue, audio and all — never deleted. A caller that just queued a
     * recording checks here so it can say "not uploaded" instead of "synced".
     */
    val refused: Map<String, Throwable> = emptyMap(),
    /** The recordings this pass actually got into the cloud, by id. */
    val uploadedIds: Set<String> = emptySet(),
    /** How many of [remaining] are parked after a refusal (see [PendingUpload.parked]). */
    val parked: Int = 0,
    /**
     * The recordings this pass uploaded *and* copied into an organization, by
     * id, with the organization's id. A share the org refused for good leaves
     * the recording personal-only and is not listed — which is what lets the
     * live meeting say "shared to" only when it is true (iOS
     * `MeetingUploader.Outcome.sharedToOrgName`).
     */
    val shared: Map<String, String> = emptyMap(),
) {
    /** The session died mid-pass: the UI should show the signed-out state. */
    val signedOut: Boolean get() = (failure as? CloudException)?.isAuthExpired == true

    /** The hosted quota is exhausted; uploads will keep failing until it resets. */
    val quotaExhausted: Boolean get() = (failure as? CloudException)?.isQuotaExhausted == true
}

/**
 * The durable upload path for finished meetings — the Android counterpart of iOS
 * `App/Parley/MeetingUploader.swift`.
 *
 * A finished recording is written to [PendingUploadQueue] BEFORE any network call
 * and removed only once every cloud step has succeeded, so an interrupted or
 * offline upload simply waits for the next drain. The two cloud steps run in the
 * one order every Parley client uses:
 *
 * 1. `PUT /recordings/{id}/audio` — the Ogg/Opus blob; or, for a file over
 *    64 MiB, the multipart upload under `…/audio/multipart` (see
 *    [AudioUploadPlan] — the edge refuses a body over 100 MB).
 * 2. `POST /recordings/{id}` — `{ summary, meta }`.
 *
 * A summary claiming `hasAudio` must never reach the server before its blob, or
 * another device downloading it gets a 404.
 *
 * When the recording's save destination is an organization, a third step
 * follows the other two: `POST /recordings/{id}/share`, a server-side copy of
 * the personal recording into the org (iOS `MeetingUploader.upload`). It only
 * ever runs after the push, because it copies what the push wrote.
 *
 * [drain] runs on app start, after sign-in, when a validated network returns and
 * when the app comes back to the foreground (see [AutoSync]); it is safe to call
 * concurrently (passes are serialized by an internal mutex).
 */
class MeetingUploader(
    private val cloud: CloudClient,
    private val queue: PendingUploadQueue,
    /**
     * Where a recording goes when its transcript does not account for its audio.
     *
     * Null means this uploader has no safety net and retires every Ogg the
     * moment the cloud has it — the pre-backfill behaviour, kept as the default
     * so a test that is asking about upload retries does not have to hand one
     * over. [create] wires the real queue.
     */
    private val backfills: PendingBackfillQueue? = null,
    /**
     * Where a kept recording's audio goes once the cloud has it. Null means this
     * uploader has nowhere to keep audio and always deletes — which is what the
     * upload tests want, and nothing else.
     */
    private val localAudio: LocalAudioStore? = null,
    /**
     * The "keep audio on this phone" setting, read at retirement time rather
     * than captured at construction: the switch can be flipped between a
     * recording finishing and its upload finally going through.
     */
    private val keepsAudioOnPhone: suspend () -> Boolean = { false },
    /**
     * The "Default save location" setting, read when a recording is queued.
     * The personal root by default, which is what every test that is not about
     * destinations wants and what the app did before the setting existed.
     */
    private val defaultDestination: suspend () -> SaveDestination = {
        SaveDestination.PERSONAL_ROOT
    },
    /** Attempts per recording within one drain pass, including the first. */
    private val maxAttempts: Int = 3,
    /** Backoff between attempts: 1 s, 2 s, 4 s … Injectable so tests do not sleep. */
    private val retryDelay: suspend (attempt: Int) -> Unit = { attempt ->
        delay(1_000L shl attempt.coerceAtMost(4))
    },
    /**
     * Told once a recording is safe in the queue — the getting-started
     * checklist's "recorded". Saved on the phone is saved: whatever the upload
     * does next, the meeting is not going to be lost, which is the event iOS
     * ticks on too (`MeetingUploader.finishAndUpload`).
     */
    private val onSaved: () -> Unit = {},
    /**
     * Told how each recording's turn in a drain pass ended: with the failure
     * that left it in the queue, or with null once it is no longer failing —
     * uploaded, or its manifest dropped because the audio was already gone.
     * A refusal that parks the recording reports its failure. Called off the main thread. Feeds the
     * "keeps failing to sync" prompt (`feedback/SyncFailureLedger`); a no-op
     * by default so the upload tests need not care.
     */
    private val onSyncAttempt: (id: String, failure: Throwable?) -> Unit = { _, _ -> },
    /** Wall clock, epoch milliseconds — stamps and schedules parked uploads. */
    private val now: () -> Long = System::currentTimeMillis,
    /** When audio goes up in parts, and how big they are. See [AudioUploadPlan]. */
    private val audioPlan: AudioUploadPlan = AudioUploadPlan(),
) {
    private val drainMutex = Mutex()

    private val _activity = MutableStateFlow(UploadActivity())

    /**
     * Whether a pass is running, and how the last one ended — for every pass,
     * whoever started it (the meeting that just ended, the system job,
     * AutoSync, "Upload now"). The library observes it: an upload a finished
     * meeting left running in the background reports how it ended here, not
     * to the meeting screen, which has moved on to the next meeting.
     */
    val activity: StateFlow<UploadActivity> = _activity.asStateFlow()

    /** How many recordings are waiting to reach the cloud. */
    suspend fun pendingCount(): Int = withContext(Dispatchers.IO) { queue.count() }

    /**
     * Hand a finished recording to the durable queue. [EnqueueRequest.audio] is
     * MOVED into the queue directory, so the caller must not use it afterwards.
     *
     * Segments are filtered to the finals, dropping the tentative `"-tail"`
     * segment — the same filter iOS applies before persisting.
     *
     * A live capture shorter than [MIN_LIVE_DURATION_MS] is discarded (audio and
     * all), matching iOS: a two-second tap of the record button is a misfire, not
     * a meeting. An imported file is never discarded — importing it was explicit.
     *
     * @return the queued recording's id, or null when it was dropped as too short.
     */
    suspend fun enqueue(request: EnqueueRequest): String? = withContext(Dispatchers.IO) {
        if (request.source == RecordingSource.LIVE &&
            request.durationMs < MIN_LIVE_DURATION_MS
        ) {
            request.audio.deleteQuietly()
            return@withContext null
        }
        val destination = resolveDestination(request)
        val pending = PendingUpload(
            id = request.id,
            title = request.title,
            source = request.source,
            startedAtMs = request.startedAtMs,
            durationMs = request.durationMs,
            segments = request.segments.filter { it.isFinal && !it.id.endsWith(TAIL_SUFFIX) },
            folderId = destination.personalFolderId,
            shareOrgId = destination.orgId,
            shareFolderId = destination.orgFolderId,
            namedByUser = request.namedByUser,
            filedByUser = request.filedByUser,
            // Blank saves "" — only a draft's context is worth carrying.
            meetingContext = request.meetingContext.takeIf { it.isNotBlank() }.orEmpty(),
            agenda = request.agenda,
        )
        queue.enqueue(pending, request.audio)
        onSaved()
        request.id
    }

    /**
     * Where a queued recording goes: the caller's explicit destination, else a
     * personal folder the caller named, else the default save location.
     *
     * A failed read of the setting falls back to the personal root rather than
     * failing the enqueue — a finished meeting that could not be queued because
     * a preference was unreadable would be the worst possible trade.
     */
    private suspend fun resolveDestination(request: EnqueueRequest): SaveDestination =
        request.destination
            ?: request.folderId?.let { SaveDestination(folderId = it) }
            ?: runCatching { defaultDestination() }.getOrElse { error ->
                if (error is CancellationException) throw error
                SaveDestination.PERSONAL_ROOT
            }

    /**
     * [enqueue] then immediately try to upload — what the "stop recording" path
     * calls. Returns null when the recording was dropped as too short.
     */
    suspend fun finishAndUpload(request: EnqueueRequest): DrainResult? {
        enqueue(request) ?: return null
        return drain()
    }

    /**
     * Upload everything waiting, oldest first.
     *
     * Each recording gets [maxAttempts] tries with exponential backoff for
     * transient failures (network drop, 5xx, 408, 429). What happens when those
     * are spent, or on a failure retrying cannot fix, is decided by
     * [dispositionOf]:
     *
     * - a refusal waiting alone will not clear (most 4xx) **parks that
     *   recording** — manifest and audio stay, stamped with the refusal — and
     *   the pass carries on with the next one. It used to *delete* it, which
     *   on a flaky network meant deleting a meeting: a body cut off mid-upload
     *   comes back as a 400. Parked recordings are kept out of the
     *   oldest-first line so they cannot jam it, and are tried again on
     *   [ParkedRetrySchedule] (1 h, 6 h, 24 h, then by hand via [retryNow]);
     * - anything a later event can clear (sign in again, the quota resetting,
     *   wait, the network coming back, the server recovering) **stops the pass**
     *   with the queue untouched, because the next recording would fail the same
     *   way. Nothing in that class is retried within the pass beyond what
     *   [CloudException.isRetryable] allows — a 402 gets exactly one request.
     *
     * Audio leaves the queue only after a confirmed upload (or with a manifest
     * whose blob is already gone). Order within a pass: recordings asked for by
     * hand ([retryNow]), then the ordinary queue, then parked recordings that
     * are due — the last only if the ordinary queue did not stop the pass.
     */
    suspend fun drain(): DrainResult = drain(retryNow = emptySet())

    /**
     * "Retry" on a recording that is not uploaded: one pass that tries [id]
     * first, whether or not it is parked or due.
     */
    suspend fun retryNow(id: String): DrainResult = drain(retryNow = setOf(id))

    /**
     * The person deleted a recording that never reached the cloud — the one
     * deliberate way a queued recording's audio goes without uploading (iOS
     * `MeetingUploader.discardPending`). Waits for any pass in flight, so it
     * cannot pull the file out from under an upload.
     */
    suspend fun deletePending(id: String) {
        drainMutex.withLock {
            withContext(Dispatchers.IO) { queue.remove(id) }
            pushesAttempted -= id
            // An open multipart upload is left to expire server-side (R2 drops
            // incomplete uploads after 7 days); a delete must not wait on the network.
            multipartUploads -= id
            audioUploaded -= id
        }
        noteAttempt(id, null)
    }

    /**
     * Finish the enqueues the last process died in the middle of, and return
     * the queued audio that has no manifest to upload it with — see
     * [PendingUploadQueue.recoverInterrupted]. Launch only; the caller routes
     * what comes back through the orphan adoption.
     */
    suspend fun recoverInterruptedEnqueues(): List<File> =
        withContext(Dispatchers.IO) { queue.recoverInterrupted() }

    /** The queued audio for [id], when there is any, for "save or share". */
    fun pendingAudio(id: String): File? = queue.audioFile(id).takeIf { it.isFile && it.length() > 0L }

    private suspend fun drain(retryNow: Set<String>): DrainResult = drainMutex.withLock {
        _activity.update { it.copy(running = true) }
        var result: DrainResult? = null
        try {
            pass(retryNow).also { result = it }
        } finally {
            // Also when the pass threw or was cancelled: a pass that is over
            // must not leave the library's spinner turning.
            val finished = result
            _activity.update { it.ended(finished) }
        }
    }

    /** One pass over the queue; the body of [drain], under [drainMutex]. */
    private suspend fun pass(retryNow: Set<String>): DrainResult {
        val pending = withContext(Dispatchers.IO) { queue.list() }
        val tally = DrainTally()
        val asked = pending.filter { it.id in retryNow }
        val (parked, active) = pending.filter { it.id !in retryNow }.partition { it.parked != null }

        val carriedOn = (asked + active).all { item -> drainOne(item, tally) }
        if (carriedOn) {
            val nowMs = now()
            for (item in parked) {
                val parking = item.parked ?: continue
                if (!ParkedRetrySchedule.isDue(parking, nowMs)) continue
                if (!drainOne(item, tally)) break
            }
        }

        val left = withContext(Dispatchers.IO) { queue.list() }
        return DrainResult(
            uploaded = tally.uploaded,
            remaining = left.size,
            discarded = tally.discarded,
            failure = tally.failure,
            refused = tally.refused,
            shared = tally.shared,
            uploadedIds = tally.uploadedIds,
            parked = left.count { it.parked != null },
        )
    }

    /** What one [drain] pass has done so far. */
    private class DrainTally {
        val uploadedIds = LinkedHashSet<String>()
        var uploaded = 0
        var discarded = 0
        var failure: Throwable? = null
        val refused = LinkedHashMap<String, Throwable>()
        val shared = LinkedHashMap<String, String>()
    }

    /**
     * One recording's turn in a [drain] pass, recorded into [tally].
     *
     * @return false when the pass must stop here (see [dispositionOf]).
     */
    private suspend fun drainOne(item: PendingUpload, tally: DrainTally): Boolean {
        val audio = queue.audioFile(item.id)
        if (!withContext(Dispatchers.IO) { audio.isFile && audio.length() > 0L }) {
            // The manifest outlived its blob (an interrupted enqueue, or a user
            // clearing app storage). It can never be uploaded, and keeping it
            // would block the queue head forever.
            withContext(Dispatchers.IO) { queue.remove(item.id) }
            tally.discarded++
            noteAttempt(item.id, null)
            return true
        }
        return try {
            uploadAndRetire(item, audio)?.let { orgId -> tally.shared[item.id] = orgId }
            tally.uploaded++
            tally.uploadedIds += item.id
            noteAttempt(item.id, null)
            true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            onUploadFailed(item, e, tally)
        }
    }

    /** [onSyncAttempt], off the main thread, and never the reason a pass fails. */
    private suspend fun noteAttempt(id: String, failure: Throwable?) {
        withContext(Dispatchers.IO) { runCatching { onSyncAttempt(id, failure) } }
    }

    /** @return the organization the recording was copied into, if it was. */
    private suspend fun uploadAndRetire(item: PendingUpload, audio: File): String? {
        val sharedTo = uploadWithRetry(item, audio)
        // The cloud now holds everything, so the *queue's* copy has done
        // its job — unless the transcript that went up does not account
        // for the audio that went with it, in which case the Ogg is the
        // only thing that can still fix it and is handed to the backfill
        // queue instead of retired.
        if (!handOffForBackfill(item, audio)) {
            retireAudio(item.id, audio)
        }
        withContext(Dispatchers.IO) { queue.remove(item.id) }
        pushesAttempted -= item.id
        multipartUploads -= item.id
        audioUploaded -= item.id
        return sharedTo
    }

    /** @return whether the pass carries on with the next recording. */
    private suspend fun onUploadFailed(
        item: PendingUpload,
        e: Throwable,
        tally: DrainTally,
    ): Boolean {
        tally.failure = e
        return when (dispositionOf(e)) {
            UploadFailureDisposition.PARK -> {
                park(item, e)
                tally.refused[item.id] = e
                // A failure, not a resolution: the "keeps failing to sync"
                // prompt is exactly for a recording the cloud keeps refusing.
                noteAttempt(item.id, e)
                true
            }
            UploadFailureDisposition.STOP_PASS -> {
                noteAttempt(item.id, e)
                false
            }
        }
    }

    /**
     * Stamp [item] as refused in its manifest. Its audio is not touched.
     *
     * A manifest that cannot be rewritten (disk full) leaves the recording an
     * ordinary pending upload: it is retried — and refused, and parked — on the
     * next pass. Either way nothing is deleted.
     */
    private suspend fun park(item: PendingUpload, e: Throwable) {
        val status = (e as? CloudException)?.status ?: 0
        val nowMs = now()
        val parking = item.parked?.refusedAgain(status, nowMs) ?: ParkedUpload.first(status, nowMs)
        val updated = item.copy(
            parked = parking,
            pushAttempted = item.pushAttempted || item.id in pushesAttempted,
        )
        withContext(Dispatchers.IO) {
            runCatching {
                if (queue.manifestFile(item.id).exists()) queue.writeManifest(updated)
            }
        }
    }

    /**
     * The end of an Ogg's life in the upload queue, for every path that reaches
     * it: a live meeting, an import, and a queued upload that finally synced.
     *
     * One function because the setting has to mean the same thing down all of
     * them — a "keep audio on this phone" that only held live recordings would
     * be a setting nobody could predict. (iOS makes the same argument in
     * `MeetingUploader.retireAudio`.)
     *
     * A failed move deletes instead. The cloud already has the file, so the cost
     * is a recording that has to be downloaded to play back; leaving it in a
     * queue directory that nothing reads any more would cost the same bytes
     * forever with no way to see or clear them.
     *
     * The one path deliberately NOT routed through here is the too-short live
     * capture dropped by [enqueue]: a two-second misfire was never a recording,
     * it is not in the cloud, and keeping it would put a row of noise in the
     * storage total that no screen could explain.
     */
    /**
     * Give the Ogg to the backfill queue when the transcript that just went up
     * leaves too much of the recording unaccounted for.
     *
     * Deliberately quiet about its own failures. The recording is safely in the
     * cloud with the transcript it has by the time this runs; failing to queue a
     * backfill costs quality, not the meeting, and must not surface as an upload
     * failure. A failure here falls through to the ordinary retirement, which is
     * exactly what would have happened before there was a safety net.
     *
     * @return whether the backfill queue now owns the file. False means the
     *   caller still has to retire it.
     */
    private suspend fun handOffForBackfill(pending: PendingUpload, audio: File): Boolean {
        val queue = backfills ?: return false
        if (!TranscriptBackfiller.coverage(pending).needsBackfill()) return false
        return withContext(Dispatchers.IO) {
            runCatching {
                queue.enqueueMoving(
                    BackfillRequest(pending = pending, folderId = pending.folderId),
                    audio,
                )
            }.isSuccess
        }
    }

    private suspend fun retireAudio(id: String, audio: File) = withContext(Dispatchers.IO) {
        if (!audio.isFile) return@withContext
        val store = localAudio
        if (store != null && keepsAudioOnPhone() && store.put(id, audio)) return@withContext
        audio.deleteQuietly()
    }

    private suspend fun uploadWithRetry(pending: PendingUpload, audio: File): String? =
        withRetry { upload(pending, audio) }

    /**
     * [block] with the uploader's retry rules: [maxAttempts] tries, [retryDelay]
     * between them, and only for failures retrying can fix — a retryable
     * [CloudException] (5xx, 408, 429, never-reached-HTTP) or a bare
     * [IOException]. Used for a whole upload and, inside a multipart one, for
     * each part.
     */
    private suspend fun <T> withRetry(block: suspend () -> T): T {
        var attempt = 0
        while (true) {
            try {
                return block()
            } catch (e: CloudException) {
                if (!e.isRetryable || attempt >= maxAttempts - 1) throw e
            } catch (e: IOException) {
                // Socket/DNS failure that never reached the server.
                if (attempt >= maxAttempts - 1) throw e
            }
            retryDelay(attempt)
            attempt++
        }
    }

    /**
     * Audio FIRST, then the summary+meta push — the contract's ordering — and
     * then, for an organization destination, the org copy.
     *
     * @return the organization the copy landed in, or null when there was
     *   none to make or the organization refused it.
     */
    private suspend fun upload(pending: PendingUpload, audio: File): String? {
        uploadAudio(pending.id, audio)
        pushMeta(pending)
        return pending.shareOrgId?.takeIf { shareIfAsked(pending) }
    }

    /**
     * The audio half of [upload]: one `PUT` up to [AudioUploadPlan.thresholdBytes],
     * a multipart upload above it (the edge refuses a body over 100 MB, #755).
     */
    private suspend fun uploadAudio(id: String, audio: File) {
        val size = withContext(Dispatchers.IO) { audio.length() }
        if (!audioPlan.usesMultipart(size)) {
            cloud.uploadAudio(id, audio)
            return
        }
        // A retry of the whole upload after the audio is already in (the meta
        // push failed, a share was retried) must not send 150 MB again.
        if (audioUploaded[id] == size) return
        uploadAudioInParts(id, audio, size)
        audioUploaded[id] = size
    }

    /**
     * A multipart upload in progress, kept for the life of this process so that
     * a retried upload — the next attempt in this pass, or a later drain — sends
     * only the parts that have not gone up yet. Deliberately not persisted: a
     * process that dies starts the upload again on its next drain, which costs
     * bytes and never correctness. Only touched under [drainMutex].
     */
    private class MultipartProgress(
        val uploadId: String,
        val sizeBytes: Long,
        val parts: List<AudioUploadPlan.Part>,
    ) {
        val etags = sortedMapOf<Int, String>()

        fun uploaded(): List<AudioPart> = etags.map { (number, etag) -> AudioPart(number, etag) }
    }

    /** See [MultipartProgress]. Only touched under [drainMutex]. */
    private val multipartUploads = mutableMapOf<String, MultipartProgress>()

    /**
     * Recordings whose multipart audio upload completed in this process, with
     * the file size it completed at. Only touched under [drainMutex].
     */
    private val audioUploaded = mutableMapOf<String, Long>()

    /**
     * Start (or carry on) a multipart upload of [audio], send each missing part
     * with the uploader's retry rules, then complete it.
     *
     * An upload id the server no longer knows (404 `no_such_upload`, at a part
     * or at `complete`) or a `complete` it could not assemble (400
     * `invalid_parts`) starts the upload over once within this call; a second
     * time is thrown like any other refusal, and parks the recording. 410 (the
     * recording was deleted) is never caught here: it goes out exactly as it
     * does for the single PUT.
     */
    private suspend fun uploadAudioInParts(id: String, audio: File, size: Long) {
        var restarted = false
        while (true) {
            val progress = multipartProgress(id, size)
            try {
                sendMissingPartsAndComplete(id, audio, progress)
                multipartUploads -= id
                return
            } catch (e: CloudException) {
                if (restarted || !(e.isNoSuchUpload || e.isInvalidParts)) throw e
                multipartUploads -= id
                if (e.isInvalidParts) abortQuietly(id, progress.uploadId)
                restarted = true
            }
        }
    }

    /** This process's upload of [id] at this size, or a newly started one. */
    private suspend fun multipartProgress(id: String, size: Long): MultipartProgress =
        multipartUploads[id]?.takeIf { it.sizeBytes == size }
            ?: withRetry { cloud.startAudioMultipart(id) }.let { started ->
                MultipartProgress(
                    uploadId = started.uploadId,
                    sizeBytes = size,
                    parts = audioPlan.parts(size, audioPlan.partSizeFor(started.partSize)),
                ).also { multipartUploads[id] = it }
            }

    /** Upload every part not yet acknowledged (recording each etag as it lands), then complete. */
    private suspend fun sendMissingPartsAndComplete(id: String, audio: File, progress: MultipartProgress) {
        for (part in progress.parts) {
            if (part.number in progress.etags) continue
            val uploaded = withRetry {
                cloud.uploadAudioPart(id, progress.uploadId, part.number, audio, part.offset, part.length)
            }
            progress.etags[part.number] = uploaded.etag
        }
        withRetry { cloud.completeAudioMultipart(id, progress.uploadId, progress.uploaded()) }
    }

    /** Best-effort abort of an upload we are giving up on; R2 expires it anyway. */
    private suspend fun abortQuietly(id: String, uploadId: String) {
        try {
            cloud.abortAudioMultipart(id, uploadId)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Nothing to do: the upload holds nothing visible and expires in 7 days.
        }
    }

    /**
     * Recordings whose meta push has been attempted in this process — the
     * in-memory half of [PendingUpload.pushAttempted], for a retry within the
     * same pass. Only touched under [drainMutex].
     */
    private val pushesAttempted = mutableSetOf<String>()

    /**
     * The `{ summary, meta }` push, safe to repeat.
     *
     * The first attempt pushes the entry built from the queue ([buildMeta]):
     * nothing else can exist yet. Any later one — a retry after a share that
     * failed, a response lost on the way back, a process killed between the
     * push and the queue's cleanup — may find the recording already in the
     * cloud and already changed there: renamed, filed, offered a filing
     * suggestion, analysed on the desktop. Pushing the rebuilt entry over that
     * would put the clock title back. So a retry re-reads the existing meta and
     * only fills in what the upload owns and the entry lacks (see
     * [fillUploadInto]); a recording the cloud does not have (404) is pushed
     * fresh, as on the first attempt.
     *
     * Whether a push was attempted is written to the manifest before it goes
     * out, so the answer survives the process.
     */
    private suspend fun pushMeta(pending: PendingUpload) {
        if (pending.pushAttempted || pending.id in pushesAttempted) {
            try {
                cloud.editRecording(pending.id) { existing -> fillUploadInto(existing, pending) }
                return
            } catch (e: CloudException) {
                if (!e.isNotFound) throw e
            }
        } else {
            markPushAttempted(pending)
        }
        cloud.pushRecording(pending.id, buildSummary(pending), buildMeta(pending))
    }

    /** Best-effort: a mark that failed costs one stale-but-harmless retry path, never the upload. */
    private suspend fun markPushAttempted(pending: PendingUpload) {
        pushesAttempted += pending.id
        withContext(Dispatchers.IO) {
            runCatching {
                if (queue.manifestFile(pending.id).exists()) {
                    queue.writeManifest(pending.copy(pushAttempted = true))
                }
            }
        }
    }

    /**
     * Copy the just-pushed recording into its organization.
     *
     * By the time this runs the recording is safe in the personal library, so
     * a failure here has two very different meanings:
     *
     * - **Transient** (network, 5xx, 408, 429) or **signed out** (401): thrown,
     *   so the pass stops and the whole upload is retried later. Audio and push
     *   are idempotent upserts, so the retry repeats them harmlessly and then
     *   makes the copy.
     * - **Refused for good** (any other 4xx — no longer a member, the org is
     *   gone, a folder that does not exist): swallowed. The recording stays
     *   personal-only, which is what the setting's footer promises it always
     *   is, and the queue moves on. Throwing would park a recording that has
     *   *already uploaded* at the head of a stop-at-first-failure queue and
     *   hold every meeting behind it hostage to a membership change.
     *
     * iOS treats 403 as a retryable stop; the phone that would be stuck behind
     * it is the difference.
     *
     * @return true when the copy was made; false when there was none to make or
     *   the organization refused it for good.
     */
    private suspend fun shareIfAsked(pending: PendingUpload): Boolean {
        val orgId = pending.shareOrgId ?: return false
        return try {
            cloud.shareRecording(pending.id, orgId, pending.shareFolderId)
            true
        } catch (e: CloudException) {
            if (e.isAuthExpired || e.isRetryable || e.status !in 400..499) throw e
            false
        }
    }

    companion object {
        /**
         * What a failed upload means for the recording it was carrying.
         *
         * | Status | Disposition | Why |
         * |---|---|---|
         * | 401 | stop the pass | signing in again clears it |
         * | 402 | stop the pass | the quota resets; the recording must survive until it does |
         * | 403 | stop the pass | being granted access clears it |
         * | 408, 425, 429 | stop the pass | waiting clears it |
         * | any other 4xx (400, 404, 413, …) | **park** the recording | waiting alone will not clear it |
         * | 5xx, 0, a bare [IOException], anything else | stop the pass | the server or the network recovers |
         *
         * Neither outcome deletes anything. iOS's `isTerminal` drops the "other
         * 4xx" class, and so did this until a three-hour meeting vanished: the
         * server answers 400 to an upload body that was cut off mid-transfer,
         * so a flaky network looked like a permanent refusal and the only copy
         * of the audio was removed. Parking keeps the recording out of the
         * oldest-first line (so it cannot jam the meetings behind it) without
         * betting the meeting on the status code meaning what it says.
         */
        fun dispositionOf(failure: Throwable): UploadFailureDisposition {
            val status = (failure as? CloudException)?.status ?: return UploadFailureDisposition.STOP_PASS
            return when (status) {
                401, 402, 403, 408, 425, 429 -> UploadFailureDisposition.STOP_PASS
                in 400..499 -> UploadFailureDisposition.PARK
                else -> UploadFailureDisposition.STOP_PASS
            }
        }

        /** Live captures shorter than this are treated as a misfire (iOS parity). */
        const val MIN_LIVE_DURATION_MS = 2_000.0

        /** The id suffix the live transcriber uses for its tentative segment. */
        const val TAIL_SUFFIX = "-tail"

        /** Audio file name recorded inside the meta JSON, as on desktop and iOS. */
        const val AUDIO_FILE_NAME = "audio.ogg"

        /** Lowercase UUID — the same id shape every Parley client generates. */
        fun newRecordingId(): String = UUID.randomUUID().toString().lowercase(Locale.ROOT)

        fun create(context: Context, cloud: CloudClient): MeetingUploader {
            val retention = AudioRetention(context)
            return MeetingUploader(
                cloud = cloud,
                queue = PendingUploadQueue.default(context),
                backfills = PendingBackfillQueue.default(context),
                localAudio = LocalAudioStore.default(context),
                keepsAudioOnPhone = retention::keepsAudioOnPhoneNow,
                defaultDestination = SaveLocationStore.default(context)::current,
            )
        }

        /**
         * The full entry JSON pushed as `meta` — the desktop's `HistoryEntry`
         * restricted to what a phone can fill in. Field-for-field identical to iOS
         * `MeetingUploader.buildMeta`; see `android/docs/api-cloud.md` for the
         * documented schema.
         *
         * The analysis fields are written empty rather than omitted: the desktop
         * reads this object directly into a `HistoryEntry`, and `analyzed: false`
         * is what tells it the findings/action-items pipeline has not run yet.
         *
         * `folderId` is written only when set — an absent key means the personal
         * root, and pushing an explicit null would be a different statement.
         */
        fun buildMeta(pending: PendingUpload): RecordingMeta = RecordingMeta(
            buildJsonObject {
                put("id", pending.id)
                put("title", pending.title)
                put("source", pending.source)
                put("createdAt", pending.startedAtMs)
                put("durationMs", msPrimitive(pending.durationMs))
                putJsonArray("segments") {
                    pending.segments.forEach { segment ->
                        addJsonObject {
                            put("id", segment.id)
                            put("source", segment.source)
                            put("speaker", segment.speaker)
                            put("text", segment.text)
                            put("isFinal", true)
                            put("startMs", segment.startMs)
                            put("endMs", segment.endMs)
                        }
                    }
                }
                put("speakerNames", JsonObject(emptyMap()))
                put("findings", JsonArray(emptyList()))
                put("actionItems", JsonArray(emptyList()))
                put("meetingContext", pending.meetingContext)
                put("meetingBatna", "")
                put("meetingTarget", "")
                put("meetingFloor", "")
                put("audio", AUDIO_FILE_NAME)
                put("analyzed", false)
                pending.folderId?.let { put("folderId", it) }
                // Named and filed by the user while recording: the filing
                // question is answered, and the flag is how every platform
                // knows not to ask it. iOS `MeetingUploader.buildMeta`.
                if (pending.namedByUser && pending.filedByUser) put("filingSuggested", true)
                // Only a meeting with an agenda writes one — the desktop's
                // `agendaField` — so every other meta is as before.
                if (pending.agenda.isNotEmpty()) put("agenda", agendaJson(pending.agenda))
            }
        )

        /**
         * The desktop's `TodoItem[]`: `id`, `text`, `done`, and the optional
         * fields only when set — an absent `doneBy` is what an unticked (or
         * never-attributed) item looks like there.
         */
        private fun agendaJson(agenda: List<AgendaItem>): JsonArray = buildJsonArray {
            agenda.forEach { item ->
                addJsonObject {
                    put("id", item.id)
                    put("text", item.text)
                    put("done", item.done)
                    item.doneBy?.let { put("doneBy", it) }
                    item.doneAtMs?.let { put("doneAtMs", it) }
                    if (item.aiDismissed) put("aiDismissed", true)
                }
            }
        }

        /**
         * The entry a repeated upload pushes when the cloud already has one:
         * [existing], with only what the upload owns filled in where it is
         * missing. Every key [buildMeta] would write goes in only when
         * [existing] lacks it — so a title, a folder (an explicit
         * `"folderId": null` included: that is somebody un-filing it), speaker
         * names, a filing suggestion or flag, and analysis all stay as the
         * cloud has them — and the transcript goes in only when the existing
         * one is empty. The duration is the longer of the two.
         */
        fun fillUploadInto(existing: RecordingMeta, pending: PendingUpload): RecordingMeta {
            val uploaded = buildMeta(pending).raw
            val merged = LinkedHashMap(existing.raw)
            uploaded.forEach { (key, value) -> if (!merged.containsKey(key)) merged[key] = value }
            if (existing.segments.isEmpty()) merged["segments"] = uploaded.getValue("segments")
            merged["durationMs"] = msPrimitive(maxOf(existing.durationMs, pending.durationMs))
            return RecordingMeta(JsonObject(merged))
        }

        /**
         * The library card pushed as `summary`. Identical to iOS
         * `MeetingUploader.buildSummary`: distinct `"{source}-{speaker}"` pairs for
         * the speaker count, the first three final lines (capped at 120 chars) for
         * the snippet, and zero analysis counts because the phone does not analyze.
         */
        fun buildSummary(pending: PendingUpload): RecordingSummary {
            val speakers = pending.segments.map { "${it.source}-${it.speaker}" }.toSet().size
            val snippet = pending.segments.take(3).joinToString(" ") { it.text }.take(120)
            return RecordingSummary(
                id = pending.id,
                title = pending.title,
                source = pending.source,
                createdAt = pending.startedAtMs.toDouble(),
                durationMs = pending.durationMs,
                speakerCount = maxOf(speakers, if (pending.segments.isEmpty()) 0 else 1),
                findingsCount = 0,
                actionItemsCount = 0,
                hasAudio = true,
                snippet = snippet,
                folderId = pending.folderId,
                updatedAt = null,
            )
        }
    }
}

/** What [MeetingUploader.drain] does with a recording whose upload failed. */
enum class UploadFailureDisposition {
    /**
     * The server refused this recording in a way waiting alone will not clear:
     * keep it (manifest and audio), mark it parked, carry on with the rest of
     * the queue, and try it again on [ParkedRetrySchedule].
     */
    PARK,

    /** Worth trying again later: keep it, and stop this pass. */
    STOP_PASS,
}
