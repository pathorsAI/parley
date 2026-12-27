package com.pathors.parley.audio

import java.io.File
import java.io.RandomAccessFile

/**
 * Cut a finished Ogg/Opus recording short, in place.
 *
 * The silence guard ends a meeting a quarter of an hour after the last words
 * (`meeting/SilenceGuard`), and those minutes of empty room are not worth
 * uploading. Ogg makes the cut cheap: every page stands on its own, so the
 * file is truncated on a page boundary and the page that is now last is marked
 * end-of-stream. Nothing is re-encoded, and the audio that stays is
 * byte-for-byte what was recorded.
 *
 * Pure JVM, like [OggStreamWriter], whose pages these are. Anything it does
 * not recognise — a foreign stream, a damaged page, a page with no granule —
 * leaves the file exactly as it was: a recording too long is a nuisance, one
 * cut in the wrong place is a loss.
 */
object OggTrim {
    private const val HEADER_BYTES = 27
    private const val FLAGS_OFFSET = 5
    private const val GRANULE_OFFSET = 6
    private const val CRC_OFFSET = 22
    private const val SEGMENTS_OFFSET = 26
    private const val FLAG_EOS = 0x04

    /** The two header pages (OpusHead, OpusTags) every stream starts with. */
    private const val HEADER_PAGES = 2
    private const val PRE_SKIP_OFFSET = 10
    private const val GRANULES_PER_MS = 48L

    private class Page(val offset: Long, val length: Int, val granule: Long)

    /**
     * Keep the first [keepMs] of [file] (rounded down to a page, about a
     * second) and drop the rest.
     *
     * @return the duration kept, in milliseconds; null when the file was left
     *   alone — it is already that short, or it is not a stream this can cut.
     */
    fun truncate(file: File, keepMs: Long): Long? {
        if (keepMs <= 0) return null
        RandomAccessFile(file, "rw").use { raf ->
            val preSkip = readPreSkip(raf) ?: return null
            val keepGranule = preSkip + keepMs * GRANULES_PER_MS

            var index = 0
            var offset = 0L
            var last: Page? = null
            while (offset < raf.length()) {
                val page = readPage(raf, offset) ?: return null
                if (index >= HEADER_PAGES) {
                    if (page.granule < 0) return null
                    if (page.granule > keepGranule) {
                        // Nothing audible would be left: not a cut worth making.
                        val kept = last ?: return null
                        markLast(raf, kept)
                        raf.setLength(page.offset)
                        runCatching { raf.fd.sync() }
                        return (kept.granule - preSkip) / GRANULES_PER_MS
                    }
                    last = page
                }
                offset += page.length
                index++
            }
            return null
        }
    }

    /** The pre-skip the first page's `OpusHead` declares, or null when it is not one. */
    private fun readPreSkip(raf: RandomAccessFile): Int? {
        val first = readPage(raf, 0L) ?: return null
        val bytes = ByteArray(first.length)
        raf.seek(0L)
        raf.readFully(bytes)
        val payload = HEADER_BYTES + (bytes[SEGMENTS_OFFSET].toInt() and 0xFF)
        if (bytes.size < payload + PRE_SKIP_OFFSET + 2) return null
        val magic = String(bytes, payload, 8, Charsets.US_ASCII)
        if (magic != "OpusHead") return null
        val lo = bytes[payload + PRE_SKIP_OFFSET].toInt() and 0xFF
        val hi = bytes[payload + PRE_SKIP_OFFSET + 1].toInt() and 0xFF
        return (hi shl 8) or lo
    }

    /** The page at [offset], or null when there is no whole page there. */
    private fun readPage(raf: RandomAccessFile, offset: Long): Page? {
        if (offset + HEADER_BYTES > raf.length()) return null
        val header = ByteArray(HEADER_BYTES)
        raf.seek(offset)
        raf.readFully(header)
        if (header[0] != 'O'.code.toByte() || header[1] != 'g'.code.toByte() ||
            header[2] != 'g'.code.toByte() || header[3] != 'S'.code.toByte()
        ) {
            return null
        }
        val segments = header[SEGMENTS_OFFSET].toInt() and 0xFF
        if (offset + HEADER_BYTES + segments > raf.length()) return null
        val lacing = ByteArray(segments)
        raf.readFully(lacing)
        val length = HEADER_BYTES + segments + lacing.sumOf { it.toInt() and 0xFF }
        if (offset + length > raf.length()) return null
        var granule = 0L
        for (i in 7 downTo 0) granule = (granule shl 8) or (header[GRANULE_OFFSET + i].toLong() and 0xFF)
        return Page(offset, length, granule)
    }

    /** Flag [page] as the end of the stream and re-checksum it. */
    private fun markLast(raf: RandomAccessFile, page: Page) {
        val bytes = ByteArray(page.length)
        raf.seek(page.offset)
        raf.readFully(bytes)
        bytes[FLAGS_OFFSET] = (bytes[FLAGS_OFFSET].toInt() or FLAG_EOS).toByte()
        for (i in 0 until 4) bytes[CRC_OFFSET + i] = 0
        val crc = OggStreamWriter.oggCrc(bytes)
        for (i in 0 until 4) bytes[CRC_OFFSET + i] = (crc ushr (8 * i)).toByte()
        raf.seek(page.offset)
        raf.write(bytes)
    }
}
