package com.pathors.parley.meeting

import com.pathors.parley.cloud.TranscriptSegmentDto
import java.io.File
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * The live transcript's on-disk copy (#853): what makes a meeting the process
 * died in come back with the words it had, instead of an empty transcript that
 * only the backfill pass — and never for a recording past the hosted limit —
 * could repair.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class SegmentsSidecarTest {

    @get:Rule
    val temporary = TemporaryFolder()

    private val finals = mutableListOf<TranscriptSegmentDto>()
    private var writes = 0

    private fun segment(index: Int) =
        TranscriptSegmentDto(id = "mix-$index", text = "line $index", startMs = index * 1_000L, endMs = index * 1_000L + 900)

    private fun TestScope.sidecar(file: File) = SegmentsSidecar(
        file = file,
        scope = backgroundScope,
        snapshot = { writes++; finals.toList() },
        now = { testScheduler.currentTime },
        minIntervalMs = 10_000L,
    )

    private fun audio(): File = temporary.newFile("meeting-1757000000000.ogg")

    @Test
    fun `the sidecar sits beside the audio under the same base name`() {
        val audio = File(temporary.root, "meeting-1757000000000.ogg")
        assertEquals(
            File(temporary.root, "meeting-1757000000000.segments.json"),
            RecordingFiles.segmentsSidecarFor(audio),
        )
    }

    @Test
    fun `the first final is written straight away and read back intact`() = runTest {
        val file = RecordingFiles.segmentsSidecarFor(audio())
        val sidecar = sidecar(file)
        finals += segment(0)

        sidecar.changed()
        runCurrent()

        assertEquals(listOf(segment(0)), SegmentsSidecar.read(file))
        assertFalse("no temp file is left behind", File(file.path + ".tmp").exists())
    }

    /**
     * At most one write per window while finals stream in, and the last change
     * inside a window still lands when it closes — throttled, never dropped.
     */
    @Test
    fun `finals inside a window are batched into one write at its end`() = runTest {
        val file = RecordingFiles.segmentsSidecarFor(audio())
        val sidecar = sidecar(file)
        finals += segment(0)
        sidecar.changed()
        runCurrent()
        assertEquals(1, writes)

        advanceTimeBy(2_000)
        finals += segment(1)
        sidecar.changed()
        advanceTimeBy(3_000)
        finals += segment(2)
        sidecar.changed()
        runCurrent()
        assertEquals("still inside the first window", 1, writes)

        advanceTimeBy(5_001)
        runCurrent()
        assertEquals(2, writes)
        assertEquals(listOf(segment(0), segment(1), segment(2)), SegmentsSidecar.read(file))
    }

    @Test
    fun `flush writes now without waiting for the window`() = runTest {
        val file = RecordingFiles.segmentsSidecarFor(audio())
        val sidecar = sidecar(file)
        finals += segment(0)
        sidecar.changed()
        runCurrent()
        finals += segment(1)
        sidecar.changed()

        sidecar.flush()
        runCurrent()

        assertEquals(listOf(segment(0), segment(1)), SegmentsSidecar.read(file))
    }

    /** A write already scheduled must not bring back a sidecar the save path removed. */
    @Test
    fun `nothing is written after delete`() = runTest {
        val file = RecordingFiles.segmentsSidecarFor(audio())
        val sidecar = sidecar(file)
        finals += segment(0)
        sidecar.changed()
        runCurrent()
        finals += segment(1)
        sidecar.changed() // scheduled for the end of the window

        sidecar.delete()
        advanceTimeBy(20_000)
        runCurrent()
        sidecar.changed()
        sidecar.flush()
        sidecar.writeNow()
        runCurrent()

        assertFalse(file.exists())
    }

    /** Never the reason an adoption fails: missing and corrupt both read as no transcript. */
    @Test
    fun `a missing or corrupt sidecar reads as no segments`() {
        assertTrue(SegmentsSidecar.read(File(temporary.root, "absent.segments.json")).isEmpty())

        val corrupt = temporary.newFile("corrupt.segments.json")
        corrupt.writeText("[{\"id\":\"mix-0\",\"text\":\"cut off mid-wr")
        assertTrue(SegmentsSidecar.read(corrupt).isEmpty())
    }

    /** A write that fails is reported and swallowed — the meeting goes on. */
    @Test
    fun `a failed write is reported, not thrown`() = runTest {
        val blocker = temporary.newFile("not-a-directory")
        val failures = mutableListOf<Throwable>()
        val sidecar = SegmentsSidecar(
            file = File(blocker, "meeting.segments.json"),
            scope = backgroundScope,
            snapshot = { listOf(segment(0)) },
            now = { testScheduler.currentTime },
            onFailure = { failures += it },
        )

        sidecar.writeNow()

        assertEquals(1, failures.size)
    }
}
