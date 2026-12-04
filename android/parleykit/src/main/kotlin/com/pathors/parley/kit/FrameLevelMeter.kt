package com.pathors.parley.kit

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.log10

/**
 * Per-frame levels of 16 kHz mono PCM over some ranges, fed a decoded chunk at
 * a time: what [GapBackfill.refine] reads to leave silence out of a gap
 * backfill. Pure, so the frame arithmetic is tested on the JVM; the decoding is
 * the app's (`GapAudioLevels`). The same arithmetic as the desktop's
 * `FrameLevels` (`replay_audio.rs`) and iOS's `FrameLevelMeter`.
 *
 * @param rangesMs `[startMs, endMs)` on the clock the fed samples use.
 */
class FrameLevelMeter(rangesMs: List<TranscriptCoverage.Span>) {

    private val ranges: List<LongRange> = rangesMs.map {
        (it.startMs * SAMPLES_PER_MS) until (maxOf(it.startMs, it.endMs) * SAMPLES_PER_MS)
    }
    private val sums: List<DoubleArray>
    private val counts: List<IntArray>

    init {
        val frames = ranges.map { ((it.last - it.first + FRAME_SAMPLES) / FRAME_SAMPLES).toInt() }
        sums = frames.map { DoubleArray(it) }
        counts = frames.map { IntArray(it) }
    }

    /** Account for [count] samples of [samples], the first of which is absolute sample [at]. */
    fun feed(at: Long, samples: ShortArray, count: Int = samples.size) {
        val end = at + count
        for ((r, range) in ranges.withIndex()) {
            val from = maxOf(range.first, at)
            val to = minOf(range.last + 1, end)
            for (sample in from until to) {
                val v = samples[(sample - at).toInt()] / FULL_SCALE
                val frame = ((sample - range.first) / FRAME_SAMPLES).toInt()
                sums[r][frame] += v * v
                counts[r][frame]++
            }
        }
    }

    /** As [feed], from little-endian 16-bit PCM bytes. */
    fun feedPcm16le(at: Long, bytes: ByteArray) {
        val samples = ShortArray(bytes.size / 2) {
            ((bytes[2 * it].toInt() and 0xFF) or (bytes[2 * it + 1].toInt() shl 8)).toShort()
        }
        feed(at, samples)
    }

    /**
     * Each range's frame levels in dBFS, to 0.1 dB, floored at
     * [GapBackfill.ENERGY_FLOOR_DBFS]; frames the decode never reached are left
     * off (unknown is not silence).
     */
    fun finish(): List<DoubleArray> = sums.indices.map { r ->
        val reached = counts[r].takeWhile { it > 0 }.size
        DoubleArray(reached) { dbfs(sums[r][it] / counts[r][it]) }
    }

    companion object {
        private const val SAMPLES_PER_MS = 16L
        private val FRAME_SAMPLES = GapBackfill.ENERGY_FRAME_MS * SAMPLES_PER_MS
        private const val FULL_SCALE = 32_768.0

        /** A mean square (full scale = 1) as dBFS, to 0.1 dB (half away from zero), floored. */
        fun dbfs(meanSquare: Double): Double {
            if (meanSquare <= 0.0) return GapBackfill.ENERGY_FLOOR_DBFS
            val db = maxOf(GapBackfill.ENERGY_FLOOR_DBFS, 10 * log10(meanSquare))
            val tenths = floor(abs(db) * 10 + 0.5) / 10
            return if (db < 0) -tenths else tenths
        }
    }
}
