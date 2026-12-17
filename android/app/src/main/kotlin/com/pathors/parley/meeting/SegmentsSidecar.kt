package com.pathors.parley.meeting

import com.pathors.parley.cloud.CloudJson
import com.pathors.parley.cloud.TranscriptSegmentDto
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.ListSerializer

/**
 * The live transcript's finals, kept on disk beside the audio while a meeting
 * records — `<recording base>.segments.json`, next to `<recording base>.ogg`.
 *
 * Until this existed the live transcript lived only in memory. A process that
 * died mid-meeting left an Ogg file that [RecordingFiles.adoptOrphans] rescued
 * with no transcript at all, and the backfill pass is the only thing that
 * could repair that — which for a recording past the hosted length limit is
 * nothing (#853). The sidecar is what the adoption reads instead.
 *
 * Written at most once every [minIntervalMs] while finals keep arriving (the
 * last change inside a window is written when the window closes, never
 * dropped), plus whenever the session asks for it ([flush] on pause,
 * [writeNow] on save). Each write is atomic — a temp file renamed over the
 * old one — so a kill mid-write leaves the previous version, not half a file.
 *
 * Nothing here may affect the recording: every failure goes to [onFailure]
 * and is otherwise swallowed. A meeting whose sidecar could not be written is
 * exactly a meeting from before the sidecar existed.
 *
 * Once [delete] has run nothing writes the file again, so a write that was
 * already scheduled cannot resurrect a sidecar the save path just removed.
 */
internal class SegmentsSidecar(
    private val file: File,
    /** Where the writes run; the session's IO scope in production. */
    private val scope: CoroutineScope,
    /** The finals as they stand, read when a write actually happens. */
    private val snapshot: () -> List<TranscriptSegmentDto>,
    /** A monotonic millisecond clock. */
    private val now: () -> Long = { System.nanoTime() / 1_000_000L },
    private val minIntervalMs: Long = MIN_INTERVAL_MS,
    private val onFailure: (Throwable) -> Unit = {},
) {
    /** Guards [scheduled] and [lastWriteAtMs]. */
    private val lock = Any()

    /** Held for the whole of a write and of [delete], so the two never interleave. */
    private val writeLock = Any()

    private var scheduled: Job? = null
    private var lastWriteAtMs: Long? = null

    @Volatile private var closed = false

    /** A final segment landed: write it, now or when the current window closes. */
    fun changed() {
        synchronized(lock) {
            if (closed || scheduled?.isActive == true) return
            val waitMs = lastWriteAtMs
                ?.let { it + minIntervalMs - now() }
                ?.coerceAtLeast(0L)
                ?: 0L
            scheduled = scope.launch {
                delay(waitMs)
                writeNow()
            }
        }
    }

    /** Write as soon as possible, off the caller's thread — the pause path. */
    fun flush() {
        if (closed) return
        synchronized(lock) {
            scheduled?.cancel()
            scheduled = scope.launch { writeNow() }
        }
    }

    /**
     * Write the current finals, blocking. Never throws. For a caller already
     * off the main thread that wants the file current before it goes on — the
     * save path, before it closes the container.
     */
    fun writeNow() {
        synchronized(writeLock) {
            if (closed) return
            synchronized(lock) { lastWriteAtMs = now() }
            try {
                write(file, snapshot())
            } catch (t: Throwable) {
                runCatching { onFailure(t) }
            }
        }
    }

    /**
     * Remove the sidecar for good: the recording is in the upload queue with
     * its transcript, or it was discarded. Blocking and never throws.
     */
    fun delete() {
        closed = true
        synchronized(lock) {
            scheduled?.cancel()
            scheduled = null
        }
        synchronized(writeLock) {
            runCatching { file.delete() }
            runCatching { tempFileFor(file).delete() }
        }
    }

    companion object {
        /** Roughly how stale the sidecar may be when the process dies. */
        const val MIN_INTERVAL_MS = 10_000L

        private const val TEMP_SUFFIX = ".tmp"

        private val serializer = ListSerializer(TranscriptSegmentDto.serializer())

        private fun tempFileFor(file: File): File = File(file.parentFile, file.name + TEMP_SUFFIX)

        /**
         * Write [segments] to [file] atomically, in the same JSON the
         * pending-upload manifest carries segments in ([CloudJson]).
         */
        fun write(file: File, segments: List<TranscriptSegmentDto>) {
            val temp = tempFileFor(file)
            temp.writeText(CloudJson.encodeToString(serializer, segments))
            // rename(2) replaces an existing target atomically on Android's
            // filesystems; there is no window with no file at all.
            if (!temp.renameTo(file)) {
                temp.copyTo(file, overwrite = true)
                java.nio.file.Files.deleteIfExists(temp.toPath())
            }
        }

        /**
         * The segments in [file], or empty when it is missing, unreadable or
         * not valid JSON — a sidecar is a bonus, never a reason an adoption
         * fails.
         */
        fun read(file: File): List<TranscriptSegmentDto> =
            if (!file.isFile) {
                emptyList()
            } else {
                runCatching { CloudJson.decodeFromString(serializer, file.readText()) }
                    .getOrDefault(emptyList())
            }
    }
}
