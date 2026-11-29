package com.pathors.parley.kit

import com.pathors.parley.kit.TranscriptCoverage.Span
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream

/**
 * Cut the stretches a gap-only backfill needs out of a recording, as one
 * playable Ogg/Opus file — see [GapBackfill].
 *
 * Works on whole pages, with no decoding: the recorders on every platform write
 * whole packets per page (~1 s each), so a page is the smallest unit that can be
 * copied without touching Opus itself. The slice is therefore wider than what
 * was asked for, by up to a page at each end; the returned piece table says what
 * was actually copied, and mapping times back must use it.
 *
 * Header pages are copied verbatim. Each kept audio page gets a granule that
 * counts only kept audio, a fresh sequence number, the end-of-stream flag only
 * if it is the last one, and a new CRC.
 *
 * Returns null whenever the file is not laid out the way our recorders write it
 * (no `OpusHead`, a packet continued across pages, an unknown granule) or
 * nothing overlaps the ranges; the caller then transcribes the whole file, which
 * is always correct. Streams page by page, so an hours-long file costs one page
 * of memory.
 *
 * Pure JVM, no `android.*`, so it is unit tested here.
 */
object OggOpusSlicer {

    private const val SAMPLES_PER_MS = 48L
    private const val HEADER_BYTES = 27
    private const val CRC_OFFSET = 22
    private const val GRANULE_OFFSET = 6
    private const val SEQUENCE_OFFSET = 18
    private const val FLAG_CONTINUED = 0x01
    private const val FLAG_EOS = 0x04

    /**
     * Copy the pages of [input] that overlap [ranges] (ms, any order) into
     * [output]. The piece table, or null if the file cannot be sliced — in which
     * case whatever was written to [output] must be discarded.
     */
    fun slice(input: InputStream, ranges: List<Span>, output: OutputStream): List<GapBackfill.Piece>? {
        val wanted = TranscriptCoverage.merge(ranges)
            .map { it.startMs * SAMPLES_PER_MS to it.endMs * SAMPLES_PER_MS }
        if (wanted.isEmpty()) return null

        val preSkip = copyHeaders(input, output) ?: return null
        var sequence = 2

        // Samples counted on the source and the output clocks, excluding pre-skip.
        var prevGranule = 0L
        var keptSamples = 0L
        var held: ByteArray? = null
        val pieces = mutableListOf<LongArray>() // srcStart, outStart, duration, in samples

        while (true) {
            val page = try {
                nextAudioPage(input)
            } catch (e: NotOggException) {
                return null
            } ?: break
            val granule = page.granule

            val start = maxOf(0L, prevGranule - preSkip)
            val end = granule - preSkip
            prevGranule = granule
            if (end <= start || wanted.none { (from, to) -> start < to && from < end }) continue

            val samples = end - start
            addPiece(pieces, start, keptSamples, samples)
            keptSamples += samples

            held?.let { output.write(finishPage(it, eos = false)) }
            held = page.bytes.also {
                writeLongLE(it, GRANULE_OFFSET, preSkip + keptSamples)
                writeIntLE(it, SEQUENCE_OFFSET, sequence++)
            }
        }
        val final = held ?: return null
        output.write(finishPage(final, eos = true))

        // Milliseconds, with each piece starting exactly where the previous one ended.
        var outMs = 0L
        return pieces.map { (src, _, duration) ->
            val durationMs = duration / SAMPLES_PER_MS
            GapBackfill.Piece(src / SAMPLES_PER_MS, outMs, durationMs).also { outMs += durationMs }
        }
    }

    /**
     * Read the `OpusHead` and `OpusTags` pages and copy them to [output]
     * verbatim. The pre-skip, or null if the stream does not start that way.
     */
    private fun copyHeaders(input: InputStream, output: OutputStream): Long? {
        val (head, tags) = try {
            (readPage(input) ?: return null) to (readPage(input) ?: return null)
        } catch (e: EOFException) {
            return null
        }
        val preSkip = opusPreSkip(head) ?: return null
        if (!tags.payloadStartsWith(OPUS_TAGS) || tags.continuesPacket) return null
        output.write(head.bytes)
        output.write(tags.bytes)
        return preSkip
    }

    /**
     * The next audio page, or null where the stream ends — cleanly, or cut off
     * mid-page (a killed recorder). Throws [NotOggException] on garbage and on
     * pages not laid out the way our recorders write them.
     */
    private fun nextAudioPage(input: InputStream): Page? {
        val page = try {
            readPage(input)
        } catch (e: EOFException) {
            if (e is NotOggException) throw e
            null
        } ?: return null
        if (page.isContinued || page.continuesPacket || page.granule == -1L) throw NotOggException()
        return page
    }

    /** Extend the last piece if [start] continues it on the source clock, else open a new one. */
    private fun addPiece(pieces: MutableList<LongArray>, start: Long, outStart: Long, samples: Long) {
        val last = pieces.lastOrNull()
        if (last != null && last[0] + last[2] == start) {
            last[2] += samples
        } else {
            pieces += longArrayOf(start, outStart, samples)
        }
    }

    /** [slice] over bytes in memory. */
    fun slice(bytes: ByteArray, ranges: List<Span>): Pair<ByteArray, List<GapBackfill.Piece>>? {
        val out = ByteArrayOutputStream()
        val pieces = slice(ByteArrayInputStream(bytes), ranges, out) ?: return null
        return out.toByteArray() to pieces
    }

    /** Bytes where a page should start that are not one: garbage, not a truncation. */
    private class NotOggException : EOFException("not an Ogg page")

    private fun finishPage(bytes: ByteArray, eos: Boolean): ByteArray {
        val flags = bytes[5].toInt() and 0xFF
        bytes[5] = (if (eos) flags or FLAG_EOS else flags and FLAG_EOS.inv()).toByte()
        writeIntLE(bytes, CRC_OFFSET, 0)
        writeIntLE(bytes, CRC_OFFSET, oggCrc(bytes))
        return bytes
    }

    private class Page(val bytes: ByteArray, private val segmentCount: Int) {
        val flags: Int get() = bytes[5].toInt() and 0xFF
        val granule: Long get() = readLongLE(bytes, GRANULE_OFFSET)
        val isContinued: Boolean get() = (flags and FLAG_CONTINUED) != 0

        /** The last lacing value is 255: its final packet runs on into the next page. */
        val continuesPacket: Boolean
            get() = segmentCount > 0 && (bytes[HEADER_BYTES + segmentCount - 1].toInt() and 0xFF) == 255

        val payloadOffset: Int get() = HEADER_BYTES + segmentCount

        fun payloadStartsWith(magic: ByteArray): Boolean =
            bytes.size - payloadOffset >= magic.size &&
                magic.indices.all { bytes[payloadOffset + it] == magic[it] }
    }

    /** The next page, or null at a clean end of stream. Throws [EOFException] mid-page. */
    private fun readPage(input: InputStream): Page? {
        val header = ByteArray(HEADER_BYTES)
        val first = readFully(input, header, 0, HEADER_BYTES)
        if (first == 0) return null
        if (first < HEADER_BYTES) throw EOFException("truncated page header")
        if (!CAPTURE.indices.all { header[it] == CAPTURE[it] } || header[4].toInt() != 0) {
            throw NotOggException()
        }
        val segments = header[26].toInt() and 0xFF
        val lacing = ByteArray(segments)
        if (readFully(input, lacing, 0, segments) < segments) throw EOFException("truncated lacing")
        val payload = lacing.sumOf { it.toInt() and 0xFF }
        val page = ByteArray(HEADER_BYTES + segments + payload)
        header.copyInto(page)
        lacing.copyInto(page, HEADER_BYTES)
        if (readFully(input, page, HEADER_BYTES + segments, payload) < payload) {
            throw EOFException("truncated payload")
        }
        return Page(page, segments)
    }

    private fun opusPreSkip(page: Page): Long? {
        if (!page.payloadStartsWith(OPUS_HEAD) || page.continuesPacket) return null
        val at = page.payloadOffset + 10
        if (page.bytes.size < at + 2) return null
        return ((page.bytes[at].toInt() and 0xFF) or ((page.bytes[at + 1].toInt() and 0xFF) shl 8)).toLong()
    }

    private fun readFully(input: InputStream, into: ByteArray, offset: Int, length: Int): Int {
        var read = 0
        while (read < length) {
            val n = input.read(into, offset + read, length - read)
            if (n < 0) break
            read += n
        }
        return read
    }

    private fun readLongLE(bytes: ByteArray, at: Int): Long {
        var value = 0L
        for (i in 7 downTo 0) value = (value shl 8) or (bytes[at + i].toLong() and 0xFF)
        return value
    }

    private fun writeLongLE(bytes: ByteArray, at: Int, value: Long) {
        for (i in 0 until 8) bytes[at + i] = (value ushr (8 * i)).toByte()
    }

    private fun writeIntLE(bytes: ByteArray, at: Int, value: Int) {
        for (i in 0 until 4) bytes[at + i] = (value ushr (8 * i)).toByte()
    }

    /** Ogg's CRC-32: polynomial 0x04C11DB7, unreflected, initial 0, no final xor. */
    fun oggCrc(bytes: ByteArray): Int {
        var crc = 0
        for (b in bytes) {
            crc = (crc shl 8) xor CRC_TABLE[((crc ushr 24) xor (b.toInt() and 0xFF)) and 0xFF]
        }
        return crc
    }

    private val CRC_TABLE = IntArray(256) { index ->
        var r = index shl 24
        repeat(8) { r = if ((r and 0x80000000.toInt()) != 0) (r shl 1) xor 0x04C11DB7 else r shl 1 }
        r
    }

    private val CAPTURE = "OggS".toByteArray(Charsets.US_ASCII)
    private val OPUS_HEAD = "OpusHead".toByteArray(Charsets.US_ASCII)
    private val OPUS_TAGS = "OpusTags".toByteArray(Charsets.US_ASCII)
}
