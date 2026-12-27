package com.pathors.parley.audio

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Cutting a finished recording short: where, and what is left behind. */
class OggTrimTest {

    @get:Rule
    val tmp = TemporaryFolder()

    /** Config 23, one frame: CELT wideband, 20 ms — 960 granule units. */
    private val toc = 0xB8.toByte()

    private fun packet(index: Int) = ByteArray(60) { if (it == 0) toc else (index + it).toByte() }

    /** A recording of [seconds], fifty 20 ms packets to the page, as the app writes it. */
    private fun recording(seconds: Int): File {
        val file = tmp.newFile("meeting-$seconds.ogg")
        file.outputStream().use { out ->
            val writer = OggStreamWriter(sink = out::write, serial = 7)
            repeat(seconds * 50) { writer.append(packet(it)) }
            writer.finish()
        }
        return file
    }

    private class Page(val bytes: ByteArray) {
        val flags: Int get() = bytes[5].toInt() and 0xFF
        val granule: Long get() = ByteBuffer.wrap(bytes, 6, 8).order(ByteOrder.LITTLE_ENDIAN).long
        val crcIsRight: Boolean
            get() {
                val copy = bytes.copyOf()
                val stored = ByteBuffer.wrap(bytes, 22, 4).order(ByteOrder.LITTLE_ENDIAN).int
                for (i in 22 until 26) copy[i] = 0
                return OggStreamWriter.oggCrc(copy) == stored
            }
    }

    private fun pages(file: File): List<Page> {
        val all = file.readBytes()
        val out = ArrayList<Page>()
        var at = 0
        while (at < all.size) {
            assertEquals("OggS", String(all, at, 4, Charsets.US_ASCII))
            val segments = all[at + 26].toInt() and 0xFF
            val payload = (0 until segments).sumOf { all[at + 27 + it].toInt() and 0xFF }
            val length = 27 + segments + payload
            out.add(Page(all.copyOfRange(at, at + length)))
            at += length
        }
        return out
    }

    @Test
    fun cutsOnThePageAtOrBeforeTheRequestedTime() {
        val file = recording(seconds = 120)
        val before = file.readBytes()

        assertEquals(45_000L, OggTrim.truncate(file, keepMs = 45_500))

        val after = pages(file)
        // Two header pages and forty-five one-second pages.
        assertEquals(47, after.size)
        assertEquals(OggStreamWriter.OPUS_PRE_SKIP + 45 * 48_000L, after.last().granule)
        assertTrue(file.length() < before.size)
    }

    @Test
    fun theLastPageLeftIsMarkedAsTheEndAndStillChecksOut() {
        val file = recording(seconds = 60)
        OggTrim.truncate(file, keepMs = 30_000)

        val after = pages(file)
        assertEquals(0x04, after.last().flags and 0x04)
        assertTrue(after.all { it.crcIsRight })
        // Only the last one says so.
        assertTrue(after.dropLast(1).none { it.flags and 0x04 != 0 })
    }

    @Test
    fun theAudioThatStaysIsUntouched() {
        val file = recording(seconds = 60)
        val before = pages(file)
        OggTrim.truncate(file, keepMs = 30_000)
        val after = pages(file)

        after.dropLast(1).forEachIndexed { i, page -> assertArrayEquals(before[i].bytes, page.bytes) }
        // The last page differs only in its flag and checksum.
        val last = after.last().bytes
        val original = before[after.size - 1].bytes
        assertArrayEquals(original.copyOfRange(27, original.size), last.copyOfRange(27, last.size))
    }

    @Test
    fun aRecordingAlreadyThatShortIsLeftAlone() {
        val file = recording(seconds = 30)
        val before = file.readBytes()
        assertNull(OggTrim.truncate(file, keepMs = 30_000))
        assertNull(OggTrim.truncate(file, keepMs = 90_000))
        assertArrayEquals(before, file.readBytes())
    }

    @Test
    fun aCutThatWouldLeaveNoAudioIsNotMade() {
        val file = recording(seconds = 30)
        val before = file.readBytes()
        assertNull(OggTrim.truncate(file, keepMs = 500))
        assertNull(OggTrim.truncate(file, keepMs = 0))
        assertArrayEquals(before, file.readBytes())
    }

    @Test
    fun aFileThatIsNotOneOfOursIsLeftAlone() {
        val file = tmp.newFile("not.ogg")
        file.writeBytes(ByteArray(4_096) { it.toByte() })
        val before = file.readBytes()
        assertNull(OggTrim.truncate(file, keepMs = 1_000))
        assertArrayEquals(before, file.readBytes())
    }

    @Test
    fun aRecordingCutOffMidPageIsLeftAlone() {
        val file = recording(seconds = 60)
        val damaged = file.readBytes().let { it.copyOf(it.size - 10) }
        file.writeBytes(damaged)
        // The cut point comes before the damage, so the cut is still safe…
        assertEquals(20_000L, OggTrim.truncate(file, keepMs = 20_000))
        // …but one that has to read past it is not attempted.
        val again = recording(seconds = 61)
        val short = again.readBytes().let { it.copyOf(it.size - 10) }
        again.writeBytes(short)
        assertNull(OggTrim.truncate(again, keepMs = 90_000))
        assertArrayEquals(short, again.readBytes())
    }
}
