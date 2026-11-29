package com.pathors.parley.kit

import com.pathors.parley.kit.TranscriptCoverage.Span

/**
 * Gap-only backfill: which stretches of a recording an automatic re-run sends to
 * hosted STT, and how the words that come back are put into the live transcript.
 *
 * Re-transcribing the whole file billed every recording that tripped the
 * coverage trigger a second time in full, even at ~99 % live coverage
 * (pathorsAI/parley-internal#109). Only the holes are sent now, concatenated into
 * one file and one batch job, and the result is merged into the live transcript
 * instead of replacing it.
 *
 * The constants and rules are shared with iOS and the desktop; keep them
 * identical so the three agree about what a recording is missing.
 */
object GapBackfill {

    /** Gaps shorter than this are normal pauses between utterances, not holes. */
    const val GAP_MIN_MS = 5_000L

    /** Each kept gap is widened by this on both sides, so a word cut at its edge is heard whole. */
    const val GAP_PAD_MS = 1_500L

    /** Padded spans closer than this are joined: one splice is cheaper than two. */
    const val GAP_JOIN_MS = 2_000L

    /** The id prefix of a segment a gap run added. */
    const val ID_PREFIX = "gapfill-"

    /**
     * One contiguous stretch of source audio copied into the slice: it starts at
     * [srcStartMs] in the recording and at [outStartMs] in the slice.
     */
    data class Piece(val srcStartMs: Long, val outStartMs: Long, val durationMs: Long)

    /** The four fields [merge] reads off a segment, whatever type the caller holds it as. */
    data class Timing(val id: String, val isFinal: Boolean, val startMs: Long, val endMs: Long)

    /**
     * The ordered, disjoint spans of [report] worth sending to STT. Empty means
     * there is nothing to transcribe at all.
     */
    fun plan(report: TranscriptCoverage.Report): List<Span> {
        val total = report.totalMs
        if (total <= 0L) return emptyList()
        val padded = report.gaps
            .filter { it.durationMs >= GAP_MIN_MS }
            .map {
                Span(
                    (it.startMs - GAP_PAD_MS).coerceAtLeast(0L),
                    (it.endMs + GAP_PAD_MS).coerceAtMost(total),
                )
            }
            .sortedBy { it.startMs }
        val joined = mutableListOf<Span>()
        for (span in padded) {
            val last = joined.lastOrNull()
            if (last != null && span.startMs - last.endMs < GAP_JOIN_MS) {
                joined[joined.size - 1] = Span(last.startMs, maxOf(last.endMs, span.endMs))
            } else {
                joined += span
            }
        }
        return joined
    }

    /**
     * Whether [plan] is the whole recording — no live transcript to merge with,
     * so the whole-file path (transcribe, replace) is the right one.
     */
    fun isWholeFile(plan: List<Span>, totalMs: Long): Boolean =
        plan.size == 1 && plan[0].startMs <= 0L && plan[0].endMs >= totalMs

    /**
     * Put segments transcribed from a slice back on the recording's clock.
     *
     * Speakers are reset to 0: the batch job's diarization numbers voices
     * afresh, and its "speaker 1" is not the live transcript's — a name on the
     * wrong voice is worse than no name.
     */
    fun mapToRecording(
        segments: List<TranscriptSegment>,
        pieces: List<Piece>,
        totalMs: Long,
    ): List<TranscriptSegment> {
        if (pieces.isEmpty()) return emptyList()
        val mapped = mutableListOf<TranscriptSegment>()
        var index = 0
        for (segment in segments) {
            if (!segment.isFinal || segment.text.isBlank()) continue
            val piece = pieceAt(pieces, segment.startMs)
            val offset = segment.startMs - piece.outStartMs
            val start = (piece.srcStartMs + offset).coerceIn(0L, maxOf(totalMs, 0L))
            val end = (piece.srcStartMs + minOf(segment.endMs - piece.outStartMs, piece.durationMs))
                .coerceIn(0L, maxOf(totalMs, 0L))
            if (end <= start) continue
            mapped += segment.copy(
                id = "$ID_PREFIX$start-$index",
                speaker = 0,
                startMs = start,
                endMs = end,
            )
            index++
        }
        return mapped
    }

    /** The piece whose output range holds [outMs]; past the end is the last, before 0 the first. */
    private fun pieceAt(pieces: List<Piece>, outMs: Long): Piece {
        if (outMs < 0L) return pieces.first()
        return pieces.firstOrNull { outMs >= it.outStartMs && outMs < it.outStartMs + it.durationMs }
            ?: if (outMs < pieces.first().outStartMs) pieces.first() else pieces.last()
    }

    /**
     * [live] with the [mapped] segments it does not already speak for, sorted
     * by start. Live segments are kept as they are, in their original objects.
     *
     * A mapped segment at least half of which the live transcript already
     * covers is dropped — that is the re-transcribed padding, said twice.
     *
     * Null when no mapped segment survives: nothing new, nothing to push.
     */
    fun <T> merge(
        live: List<T>,
        mapped: List<T>,
        totalMs: Long,
        timing: (T) -> Timing,
    ): List<T>? {
        val covered = TranscriptCoverage.merge(
            live.mapNotNull {
                val t = timing(it)
                TranscriptCoverage.coverageSpan(t.id, t.isFinal, t.startMs, t.endMs, totalMs)
            }
        )
        val kept = mapped.filter {
            val t = timing(it)
            val duration = t.endMs - t.startMs
            duration > 0 && overlapMs(t.startMs, t.endMs, covered) * 2 < duration
        }
        if (kept.isEmpty()) return null
        return (live + kept).sortedBy { timing(it).startMs }
    }

    private fun overlapMs(start: Long, end: Long, covered: List<Span>): Long =
        covered.sumOf { maxOf(0L, minOf(end, it.endMs) - maxOf(start, it.startMs)) }
}
