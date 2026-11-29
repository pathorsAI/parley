package com.pathors.parley.kit

import com.pathors.parley.kit.TranscriptCoverage.Span
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Page-level slicing of a recording laid out the way our recorders write it:
 * `OpusHead` (BOS), `OpusTags`, then ~1 s audio pages of whole packets, then a
 * bare end-of-stream page.
 */
class OggOpusSlicerTest {

    private class ParsedPage(
        val flags: Int,
        val granule: Long,
        val sequence: Int,
        val crc: Int,
        val bytes: ByteArray,
        val payload: ByteArray,
    )

    // ── a synthetic recording ────────────────────────────────────────────────

    private fun page(payloads: List<ByteArray>, granule: Long, sequence: Int, flags: Int): ByteArray {
        val lacing = ByteArrayOutputStream()
        for (p in payloads) {
            var n = p.size
            while (n >= 255) { lacing.write(255); n -= 255 }
            lacing.write(n)
        }
        val table = lacing.toByteArray()
        val buffer = ByteBuffer.allocate(27 + table.size + payloads.sumOf { it.size })
            .order(ByteOrder.LITTLE_ENDIAN)
        buffer.put("OggS".toByteArray()).put(0).put(flags.toByte()).putLong(granule)
            .putInt(SERIAL).putInt(sequence).putInt(0).put(table.size.toByte()).put(table)
        payloads.forEach { buffer.put(it) }
        val bytes = buffer.array()
        val crc = referenceCrc(bytes)
        ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).putInt(22, crc)
        return bytes
    }

    private fun opusHead(): ByteArray = ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN)
        .put("OpusHead".toByteArray()).put(1).put(1).putShort(PRE_SKIP.toShort()).putInt(16_000)
        .putShort(0).put(0).array()

    private fun opusTags(): ByteArray = ByteBuffer.allocate(8 + 4 + 4 + 4).order(ByteOrder.LITTLE_ENDIAN)
        .put("OpusTags".toByteArray()).putInt(4).put("test".toByteArray()).putInt(0).array()

    /** Header pages, [seconds] one-second audio pages, then a bare EOS page. */
    private fun recording(
        seconds: Int,
        audioFlags: (Int) -> Int = { 0 },
        granuleOf: (Int) -> Long = { PRE_SKIP + 48_000L * (it + 1) },
        head: ByteArray = opusHead(),
    ): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(page(listOf(head), 0, 0, 0x02))
        out.write(page(listOf(opusTags()), 0, 1, 0))
        for (k in 0 until seconds) {
            // 50 packets of 20 ms; byte 1 tags the source second so tests can tell pages apart.
            val packets = List(50) { byteArrayOf(0xFC.toByte(), k.toByte(), it.toByte()) }
            out.write(page(packets, granuleOf(k), k + 2, audioFlags(k)))
        }
        out.write(page(emptyList(), granuleOf(seconds - 1), seconds + 2, 0x04))
        return out.toByteArray()
    }

    private fun parse(bytes: ByteArray): List<ParsedPage> {
        val pages = mutableListOf<ParsedPage>()
        var at = 0
        while (at < bytes.size) {
            val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            val segments = bytes[at + 26].toInt() and 0xFF
            val size = (0 until segments).sumOf { bytes[at + 27 + it].toInt() and 0xFF }
            val total = 27 + segments + size
            val page = bytes.copyOfRange(at, at + total)
            pages += ParsedPage(
                flags = bytes[at + 5].toInt() and 0xFF,
                granule = b.getLong(at + 6),
                sequence = b.getInt(at + 18),
                crc = b.getInt(at + 22),
                bytes = page,
                payload = page.copyOfRange(27 + segments, total),
            )
            at += total
        }
        return pages
    }

    /** Bit-by-bit Ogg CRC, independent of the table the slicer uses. */
    private fun referenceCrc(bytes: ByteArray): Int {
        var crc = 0
        for (byte in bytes) {
            crc = crc xor ((byte.toInt() and 0xFF) shl 24)
            repeat(8) { crc = if (crc < 0) (crc shl 1) xor 0x04C11DB7 else crc shl 1 }
        }
        return crc
    }

    private fun crcOk(page: ParsedPage): Boolean {
        val zeroed = page.bytes.copyOf()
        for (i in 22 until 26) zeroed[i] = 0
        return referenceCrc(zeroed) == page.crc
    }

    // ── selection and rewriting ──────────────────────────────────────────────

    @Test
    fun `keeps the overlapping pages and rewrites granule, sequence, EOS and CRC`() {
        val source = recording(10)
        val (out, pieces) = OggOpusSlicer.slice(
            source,
            listOf(Span(7_100, 7_900), Span(2_500, 3_200)),
        )!!

        val pages = parse(out)
        val sourcePages = parse(source)
        assertEquals(5, pages.size)
        assertArrayEquals("OpusHead verbatim", sourcePages[0].bytes, pages[0].bytes)
        assertArrayEquals("OpusTags verbatim", sourcePages[1].bytes, pages[1].bytes)

        val audio = pages.drop(2)
        assertEquals("seconds 2, 3 and 7", listOf(2, 3, 7), audio.map { it.payload[1].toInt() })
        assertEquals(
            listOf(PRE_SKIP + 48_000L, PRE_SKIP + 96_000L, PRE_SKIP + 144_000L),
            audio.map { it.granule },
        )
        assertEquals(listOf(2, 3, 4), audio.map { it.sequence })
        assertEquals("EOS only on the final page", listOf(0, 0, 0x04), audio.map { it.flags and 0x04 })
        pages.forEach { assertEquals(true, crcOk(it)) }

        assertEquals(
            listOf(
                GapBackfill.Piece(srcStartMs = 2_000, outStartMs = 0, durationMs = 2_000),
                GapBackfill.Piece(srcStartMs = 7_000, outStartMs = 2_000, durationMs = 1_000),
            ),
            pieces,
        )
    }

    @Test
    fun `the first audio page's span starts at zero, not minus the pre-skip`() {
        val (out, pieces) = OggOpusSlicer.slice(recording(3), listOf(Span(0, 500)))!!
        assertEquals(listOf(GapBackfill.Piece(0, 0, 1_000)), pieces)
        val audio = parse(out).drop(2).single()
        assertEquals(PRE_SKIP + 48_000L, audio.granule)
        assertEquals(0x04, audio.flags and 0x04)
    }

    @Test
    fun `an EOS flag on a source page that is not last in the slice is cleared`() {
        val source = recording(4, audioFlags = { if (it == 1) 0x04 else 0 })
        val (out, _) = OggOpusSlicer.slice(source, listOf(Span(1_000, 3_000)))!!
        assertEquals(listOf(0, 0x04), parse(out).drop(2).map { it.flags and 0x04 })
    }

    @Test
    fun `a file cut off mid-page ends where the last whole page did`() {
        val source = recording(5)
        val truncated = source.copyOf(source.size - 60)
        val (_, pieces) = OggOpusSlicer.slice(truncated, listOf(Span(3_000, 10_000)))!!
        // 60 bytes take the bare EOS page and part of second 4: only second 3 is whole.
        assertEquals(listOf(GapBackfill.Piece(3_000, 0, 1_000)), pieces)
    }

    // ── what it refuses ──────────────────────────────────────────────────────

    @Test
    fun `refuses what our recorders never write`() {
        val wanted = listOf(Span(0, 5_000))
        assertNull("continued packet", OggOpusSlicer.slice(recording(3, audioFlags = { 0x01 }), wanted))
        assertNull("granule -1", OggOpusSlicer.slice(recording(3, granuleOf = { -1L }), wanted))
        assertNull("no OpusHead", OggOpusSlicer.slice(recording(3, head = "NotOpus!xxxxxxxxxxx".toByteArray()), wanted))
        assertNull("not Ogg at all", OggOpusSlicer.slice(ByteArray(512) { it.toByte() }, wanted))
        assertNull("empty", OggOpusSlicer.slice(ByteArray(0), wanted))
    }

    @Test
    fun `nothing selected is a refusal, not an empty file`() {
        assertNull(OggOpusSlicer.slice(recording(3), listOf(Span(10_000, 20_000))))
        assertNull(OggOpusSlicer.slice(recording(3), emptyList()))
        assertNotNull(OggOpusSlicer.slice(recording(3), listOf(Span(2_999, 3_000))))
    }

    @Test
    fun `the table CRC agrees with the bitwise one`() {
        val bytes = "OggS and some bytes".toByteArray()
        assertEquals(referenceCrc(bytes), OggOpusSlicer.oggCrc(bytes))
    }

    private companion object {
        const val PRE_SKIP = 312
        const val SERIAL = 0x1234_5678
    }
}
