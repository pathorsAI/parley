package com.pathors.parley.kit

import com.pathors.parley.kit.TranscriptCoverage.Span
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

/** The frame arithmetic behind a gap backfill's silence check (the desktop's `FrameLevels`, iOS's `FrameLevelMeter`). */
class FrameLevelMeterTest {

    @Test
    fun `frames count from each range's own start, chunks split anywhere`() {
        // 0..1000 ms: digital silence; 1000..2000 ms: a full-scale square wave.
        val loud = Short.MAX_VALUE
        val pcm = ShortArray(32_000) { i ->
            when {
                i < 16_000 -> 0.toShort()
                i % 2 == 0 -> loud
                else -> (-loud).toShort()
            }
        }
        val meter = FrameLevelMeter(listOf(Span(990, 1_030), Span(0, 10), Span(1_500, 3_000)))
        var at = 0
        while (at < pcm.size) {
            val end = minOf(pcm.size, at + 777)
            meter.feed(at.toLong(), pcm.copyOfRange(at, end))
            at = end
        }
        val out = meter.finish()
        assertArrayEquals(doubleArrayOf(-3.0, 0.0), out[0], 0.0)
        assertArrayEquals(doubleArrayOf(-100.0), out[1], 0.0)
        // Only 500 ms of the last range was decoded: 25 frames, the rest unknown.
        assertArrayEquals(DoubleArray(25), out[2], 0.0)
    }

    @Test
    fun `little-endian bytes read as the samples they hold`() {
        val meter = FrameLevelMeter(listOf(Span(0, 20)))
        // 320 samples of 0x7FFF, as LE bytes FF 7F.
        meter.feedPcm16le(0, ByteArray(640) { if (it % 2 == 0) 0xFF.toByte() else 0x7F.toByte() })
        assertArrayEquals(doubleArrayOf(0.0), meter.finish()[0], 0.0)
    }

    @Test
    fun `dbfs floors digital silence and rounds to a tenth`() {
        assertEquals(-100.0, FrameLevelMeter.dbfs(0.0), 0.0)
        assertEquals(-100.0, FrameLevelMeter.dbfs(1e-30), 0.0)
        assertEquals(-63.0, FrameLevelMeter.dbfs(0.5e-6), 0.0)
    }
}
