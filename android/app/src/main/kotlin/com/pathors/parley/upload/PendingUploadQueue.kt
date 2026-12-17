package com.pathors.parley.upload

import android.content.Context
import com.pathors.parley.cloud.CloudJson
import com.pathors.parley.cloud.RecordingSource
import com.pathors.parley.cloud.TranscriptSegmentDto
import com.pathors.parley.meeting.AgendaItem
import com.pathors.parley.util.deleteQuietly
import java.io.File
import kotlinx.serialization.Serializable

/**
 * One finished recording waiting to reach the cloud — everything needed to
 * rebuild its summary + meta on a later app launch, with the Ogg blob sitting
 * next to it on disk.
 *
 * Mirrors the iOS `MeetingUploader.PendingUpload` manifest, with two additions
 * the phone did not need:
 *
 * - `title` is stored rather than derived. iOS formats "Meeting <date>" at upload
 *   time; Android carries the title because an imported file is titled after the
 *   file, and because display copy belongs to the (bilingual) UI layer.
 * - `source` distinguishes a live capture from an imported file — iOS only ever
 *   pushes `"live"`.
 *
 * The save destination is flattened into three fields rather than stored as
 * iOS's nested `defaultSave`: [folderId] is where the upload itself is filed,
 * and [shareOrgId] / [shareFolderId] are the organization copy made after it.
 * All three are captured when the recording is queued, so a recording keeps the
 * destination it was made under even if the setting changes while it waits.
 */
@Serializable
data class PendingUpload(
    /** The recording's UUID — its global id; a push is an idempotent upsert on it. */
    val id: String,
    val title: String,
    /** [RecordingSource.LIVE] or [RecordingSource.UPLOAD]. */
    val source: String = RecordingSource.LIVE,
    /** Client-side creation time, epoch milliseconds. */
    val startedAtMs: Long,
    /** Recording length in milliseconds; fractional, since it is derived from sample counts. */
    val durationMs: Double,
    /** Final segments only — the tentative tail is dropped before enqueueing. */
    val segments: List<TranscriptSegmentDto> = emptyList(),
    /** Personal folder to file the recording under; null = the personal root. */
    val folderId: String? = null,
    /**
     * The organization to share a copy into once the personal upload has
     * landed (`POST /recordings/{id}/share`); null = personal only.
     */
    val shareOrgId: String? = null,
    /** The folder inside [shareOrgId] the copy goes into; null = the org's root. */
    val shareFolderId: String? = null,
    /**
     * A meta push has been attempted for this recording, so the cloud may
     * already hold it — and may hold a NEWER version of it (renamed, filed,
     * offered a filing suggestion, analysed) by the time the upload is tried
     * again. A retry then edits what the upload owns into the existing entry
     * instead of pushing a rebuilt one over it. See `MeetingUploader.pushMeta`.
     */
    val pushAttempted: Boolean = false,
    /**
     * Set once the cloud has refused this upload with a 4xx that waiting alone
     * will not clear (see `MeetingUploader.dispositionOf`). A refused upload is
     * **parked, never deleted**: the queue's Ogg is the only copy of the
     * meeting, and a 400 is also what a body cut off mid-transfer comes back as.
     * Null = an ordinary pending upload.
     */
    val parked: ParkedUpload? = null,
    /**
     * The user named the meeting, or picked its folder, on the record screen
     * while it was recording. The title is in [title] and the folder in
     * [folderId] / [shareOrgId] either way; these only say the choice was
     * theirs, so the filing pass does not propose over it. False on an import
     * and on every manifest written before they existed (decoded by default).
     */
    val namedByUser: Boolean = false,
    val filedByUser: Boolean = false,
    /**
     * The context the meeting was prepared with — a meeting draft's, when it
     * was started from one — which the meta's `meetingContext` carries. In the
     * manifest, so a retry hours later still has it. Empty on an import, a
     * meeting started from the record button, and every manifest written
     * before it existed (decoded by default).
     */
    val meetingContext: String = "",
    /**
     * The meeting's agenda as it was ticked — a meeting draft's, when it was
     * started from one — which the meta's `agenda` carries. Empty otherwise,
     * and on every manifest written before it existed (decoded by default).
     */
    val agenda: List<AgendaItem> = emptyList(),
)

/**
 * Why and since when a [PendingUpload] is parked, and how many times it has
 * been refused — what [ParkedRetrySchedule] reads to decide when to try again.
 */
@Serializable
data class ParkedUpload(
    /** The HTTP status of the latest refusal. */
    val httpStatus: Int,
    /** When the cloud first refused it, epoch milliseconds. */
    val firstRefusedAtMs: Long,
    /** When the cloud last refused it, epoch milliseconds — the schedule's anchor. */
    val lastRefusedAtMs: Long,
    /** Refusals so far, including the first. */
    val refusals: Int = 1,
) {
    /** The same parking, refused once more at [nowMs] with [status]. */
    fun refusedAgain(status: Int, nowMs: Long): ParkedUpload =
        copy(httpStatus = status, lastRefusedAtMs = nowMs, refusals = refusals + 1)

    companion object {
        fun first(status: Int, nowMs: Long): ParkedUpload =
            ParkedUpload(httpStatus = status, firstRefusedAtMs = nowMs, lastRefusedAtMs = nowMs)
    }
}

/**
 * When a parked upload is tried again on its own: 1 h after the first refusal,
 * 6 h after the second, 24 h after the third, and after that only when someone
 * taps it. Long on purpose — a refusal that is real will be repeated, and the
 * point of retrying at all is the refusal that was not (a truncated body, a
 * server bug that has since been fixed).
 */
object ParkedRetrySchedule {
    private const val HOUR_MS = 60L * 60L * 1_000L

    /** Wait after the Nth refusal (index N-1). Past the end: manual only. */
    val DELAYS_MS: List<Long> = listOf(1 * HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS)

    /** When [parked] is next due for an automatic retry; null = manual only. */
    fun nextRetryAtMs(parked: ParkedUpload): Long? =
        DELAYS_MS.getOrNull(parked.refusals - 1)?.let { parked.lastRefusedAtMs + it }

    /** Whether [parked] should be tried in a pass running at [nowMs]. */
    fun isDue(parked: ParkedUpload, nowMs: Long): Boolean =
        nextRetryAtMs(parked)?.let { nowMs >= it } ?: false
}

/**
 * The durable pending-upload queue: `filesDir/PendingUploads/{id}.ogg` plus
 * `{id}.json`, exactly the iOS layout (which uses Application Support because
 * that is the iOS equivalent of `filesDir`).
 *
 * Files are written before the first upload attempt and deleted only after every
 * cloud step for that recording has succeeded, so a crash, an offline phone or a
 * killed process can never lose a finished meeting.
 *
 * All methods do blocking file I/O; [MeetingUploader] is what dispatches them off
 * the main thread.
 */
class PendingUploadQueue(private val directory: File) {

    /** The Ogg/Opus blob for [id] (may not exist yet). */
    fun audioFile(id: String): File = File(directory, "$id$AUDIO_SUFFIX")

    /** The manifest for [id] (may not exist yet). */
    fun manifestFile(id: String): File = File(directory, "$id$MANIFEST_SUFFIX")

    /**
     * The manifest [enqueue] writes before it moves the audio, under a name
     * [list] does not read. See [enqueue].
     */
    private fun stagedManifestFile(id: String): File = File(directory, "$id$STAGED_SUFFIX")

    /**
     * Take ownership of a finished recording: write its manifest and move
     * [audioSource] into the queue.
     *
     * ## Ordering
     *
     * 1. The manifest is written first, atomically, as `{id}.json.staged` —
     *    a name [list] and [count] never read, so no drain can see it.
     * 2. The audio is moved in as `{id}.ogg`.
     * 3. The staged manifest is renamed to `{id}.json`: the commit.
     *
     * Every crash point leaves something that is found again:
     *
     * - before 2, the audio is still where it was (for a live meeting, the
     *   recordings directory [com.pathors.parley.meeting.RecordingFiles]
     *   sweeps at launch), and [recoverInterrupted] drops the stale staged
     *   manifest;
     * - between 2 and 3, the audio is here with its staged manifest beside
     *   it, and [recoverInterrupted] finishes the commit — segments, title,
     *   destination and all.
     *
     * The manifest is staged rather than written as `{id}.json` up front
     * because a drain can run at any moment (it does not share a lock with
     * this), and a drain that met a manifest whose audio had not arrived yet
     * would discard it as "audio gone" — leaving the audio to land with no
     * manifest at all. With staging, a visible manifest always has its audio.
     *
     * The old order (audio first, manifest second) orphaned the audio in this
     * directory when the process died between the two, where nothing listed
     * or adopted it.
     */
    fun enqueue(pending: PendingUpload, audioSource: File) {
        directory.mkdirs()
        val staged = stagedManifestFile(pending.id)
        writeAtomically(staged, CloudJson.encodeToString(PendingUpload.serializer(), pending))
        val destination = audioFile(pending.id)
        if (audioSource.absolutePath != destination.absolutePath) {
            if (!audioSource.renameTo(destination)) {
                // Different filesystem (cacheDir → filesDir on some devices): copy.
                audioSource.copyTo(destination, overwrite = true)
                audioSource.deleteQuietly()
            }
        }
        replace(staged, manifestFile(pending.id))
    }

    /** Re-write a manifest in place (e.g. after re-titling a queued recording). */
    fun writeManifest(pending: PendingUpload) {
        directory.mkdirs()
        writeAtomically(
            manifestFile(pending.id),
            CloudJson.encodeToString(PendingUpload.serializer(), pending),
        )
    }

    /** [text] into [target] through a temp file, so a crash leaves the old file or the new one. */
    private fun writeAtomically(target: File, text: String) {
        val temp = File(directory, target.name + TEMP_SUFFIX)
        temp.writeText(text)
        replace(temp, target)
    }

    /**
     * Move [from] over [to]. `rename(2)` replaces an existing target
     * atomically on Android's filesystems, so there is no moment with neither
     * file — which deleting the target first, as this used to, created.
     */
    private fun replace(from: File, to: File) {
        if (!from.renameTo(to)) {
            from.copyTo(to, overwrite = true)
            from.deleteQuietly()
        }
    }

    /**
     * Repair what an [enqueue] the process died in left behind, and return the
     * audio nothing can claim. Only safe at launch, before anything can be
     * enqueueing — the same constraint, and the same call site, as
     * `RecordingFiles.adoptOrphans`.
     *
     * - `{id}.ogg` with no manifest but an intact staged one: the commit is
     *   finished, and the recording is an ordinary pending upload again.
     * - `{id}.ogg` with neither: returned, for the caller to route through
     *   the orphan adoption a recording with no manifest gets anywhere else.
     * - a staged manifest whose audio never arrived, and leftover temp
     *   files: deleted (the audio is wherever the enqueue found it).
     *
     * Never throws for one bad file.
     */
    fun recoverInterrupted(): List<File> {
        val files = directory.listFiles()?.filter { it.isFile } ?: return emptyList()
        val orphans = mutableListOf<File>()
        for (audio in files.filter { it.name.endsWith(AUDIO_SUFFIX) }) {
            val id = audio.name.removeSuffix(AUDIO_SUFFIX)
            if (manifestFile(id).isFile) continue
            val staged = stagedManifestFile(id)
            val pending = staged.takeIf { it.isFile }?.let { file ->
                runCatching {
                    CloudJson.decodeFromString(PendingUpload.serializer(), file.readText())
                }.getOrNull()
            }
            val committed = pending != null && pending.id == id &&
                runCatching { replace(staged, manifestFile(id)) }.isSuccess
            if (!committed) {
                staged.deleteQuietly()
                orphans += audio
            }
        }
        for (file in files) {
            val name = file.name
            val stale = name.endsWith(TEMP_SUFFIX) ||
                (name.endsWith(STAGED_SUFFIX) && !audioFile(name.removeSuffix(STAGED_SUFFIX)).exists())
            if (stale && file.exists()) file.deleteQuietly()
        }
        return orphans
    }

    /**
     * Everything still waiting, oldest first — uploads keep the order they were
     * recorded in. Manifests that no longer parse (a truncated write, a format
     * from a future version) are skipped rather than throwing.
     */
    fun list(): List<PendingUpload> =
        (directory.listFiles { file -> file.isFile && file.name.endsWith(MANIFEST_SUFFIX) } ?: emptyArray())
            .mapNotNull { file ->
                runCatching {
                    CloudJson.decodeFromString(PendingUpload.serializer(), file.readText())
                }.getOrNull()
            }
            .sortedBy { it.startedAtMs }

    /** How many recordings are still waiting. */
    fun count(): Int =
        directory.listFiles { file -> file.isFile && file.name.endsWith(MANIFEST_SUFFIX) }?.size ?: 0

    /**
     * Drop a recording from the queue — called only after a fully successful
     * upload, or for a manifest whose audio is already gone. Never for a
     * refusal: that parks the recording instead (see [PendingUpload.parked]).
     */
    fun remove(id: String) {
        audioFile(id).deleteQuietly()
        manifestFile(id).deleteQuietly()
    }

    /**
     * Drop everything the queue is holding, blobs included.
     *
     * Only for account deletion: once `DELETE /me` has succeeded there is no
     * account left for these to upload to, and leaving finished meeting audio on
     * disk would contradict what the confirmation dialog promised. Ordinary
     * sign-out deliberately keeps the queue — the same person usually signs back
     * in, and the recordings are still theirs.
     */
    fun clear() {
        directory.listFiles()?.forEach { file -> if (file.isFile) file.deleteQuietly() }
    }

    /** Total bytes the queue is holding on disk, for a "waiting to upload" readout. */
    fun bytesOnDisk(): Long =
        directory.listFiles()?.filter { it.isFile }?.sumOf { it.length() } ?: 0L

    companion object {
        /** Same directory name as iOS: `<app files>/PendingUploads`. */
        const val DIRECTORY_NAME = "PendingUploads"

        private const val AUDIO_SUFFIX = ".ogg"
        private const val MANIFEST_SUFFIX = ".json"
        private const val STAGED_SUFFIX = ".json.staged"
        private const val TEMP_SUFFIX = ".tmp"

        fun default(context: Context): PendingUploadQueue =
            PendingUploadQueue(File(context.applicationContext.filesDir, DIRECTORY_NAME))
    }
}
