package com.pathors.parley.upload

import com.pathors.parley.cloud.CloudJson
import com.pathors.parley.cloud.TranscriptSegmentDto
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * The queue's crash windows. Each test lays the directory out the way a
 * process killed at one point of [PendingUploadQueue.enqueue] leaves it, then
 * checks that what the next launch does with it loses nothing.
 */
class PendingUploadQueueTest {

    @get:Rule
    val temporary = TemporaryFolder()

    private val directory: File get() = File(temporary.root, PendingUploadQueue.DIRECTORY_NAME)
    private val queue: PendingUploadQueue by lazy { PendingUploadQueue(directory) }

    private fun pending(id: String) = PendingUpload(
        id = id,
        title = "Meeting",
        startedAtMs = 1_757_000_000_000L,
        durationMs = 60_000.0,
        segments = listOf(TranscriptSegmentDto(id = "mix-0", text = "hello")),
    )

    private fun recording(name: String = "meeting-1757000000000.ogg"): File =
        File(temporary.newFolder(), name).apply { writeBytes(ByteArray(10_000) { 1 }) }

    private fun staged(id: String): File = File(directory, "$id.json.staged")

    @Test
    fun `an enqueue moves the audio in and leaves one committed manifest`() {
        val source = recording()

        queue.enqueue(pending("a"), source)

        assertFalse(source.exists())
        assertEquals(10_000L, queue.audioFile("a").length())
        assertEquals(listOf(pending("a")), queue.list())
        assertFalse(staged("a").exists())
        assertEquals(emptyList<String>(), directory.list()!!.filter { it.endsWith(".tmp") })
    }

    /** Rewriting a manifest replaces it in place, never leaving the queue without it. */
    @Test
    fun `rewriting a manifest replaces the old one`() {
        queue.enqueue(pending("a"), recording())

        queue.writeManifest(pending("a").copy(title = "Renamed"))

        assertEquals("Renamed", queue.list().single().title)
    }

    /**
     * Killed before the audio moved: the audio is still where the meeting
     * wrote it (and the recordings sweep adopts it there), so the staged
     * manifest is stale and goes, and the queue lists nothing broken.
     */
    @Test
    fun `a staged manifest whose audio never arrived is dropped`() {
        directory.mkdirs()
        staged("a").writeText(CloudJson.encodeToString(PendingUpload.serializer(), pending("a")))

        assertTrue(queue.list().isEmpty())
        val orphans = queue.recoverInterrupted()

        assertTrue(orphans.isEmpty())
        assertFalse(staged("a").exists())
        assertTrue(queue.list().isEmpty())
    }

    /** Killed between the audio landing and the commit: the commit is finished, transcript and all. */
    @Test
    fun `audio with its staged manifest is committed at launch`() {
        directory.mkdirs()
        assertTrue(recording().renameTo(queue.audioFile("a")))
        staged("a").writeText(CloudJson.encodeToString(PendingUpload.serializer(), pending("a")))
        assertTrue("an uncommitted enqueue is invisible to a drain", queue.list().isEmpty())

        val orphans = queue.recoverInterrupted()

        assertTrue(orphans.isEmpty())
        assertEquals(listOf(pending("a")), queue.list())
        assertFalse(staged("a").exists())
    }

    /** Audio with no manifest at all (the old order's crash window) is handed back for adoption. */
    @Test
    fun `audio with no manifest is returned as an orphan`() {
        directory.mkdirs()
        assertTrue(recording().renameTo(queue.audioFile("lost")))
        File(directory, "lost2.ogg").writeBytes(ByteArray(10))
        staged("lost2").writeText("{ not json")

        val orphans = queue.recoverInterrupted()

        assertEquals(setOf(queue.audioFile("lost"), queue.audioFile("lost2")), orphans.toSet())
        assertFalse("an unreadable staged manifest goes", staged("lost2").exists())
        assertTrue(queue.list().isEmpty())
    }

    @Test
    fun `committed uploads and temp files are left alone and cleaned respectively`() {
        queue.enqueue(pending("a"), recording())
        File(directory, "b.json.tmp").writeText("half")

        val orphans = queue.recoverInterrupted()

        assertTrue(orphans.isEmpty())
        assertEquals(listOf(pending("a")), queue.list())
        assertFalse(File(directory, "b.json.tmp").exists())
    }
}
