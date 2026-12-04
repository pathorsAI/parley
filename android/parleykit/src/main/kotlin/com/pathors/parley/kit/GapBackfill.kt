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
 * instead of replacing it. Silence inside the holes is measured and left out
 * first ([refine]), so long silences are never sent.
 *
 * The constants and rules are shared with iOS and the desktop; keep them
 * identical so the three agree about what a recording is missing
 * (shared/gap-backfill/cases.json). Why these numbers: the doc comments in the
 * desktop's src/lib/meeting/coverageBackfill.ts and
 * logs/pr782-round2/THRESHOLD.md.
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

    /** A gap line at least this share under live speech may be a repeat… */
    const val MERGE_TIME_COVER = 0.4

    /** …unless it has at least this many tokens the live lines around it lack… */
    const val MERGE_NOVEL_MIN_TOKENS = 4

    /** …making up at least this share of its tokens. */
    const val MERGE_NOVEL_MIN_RATIO = 0.25

    /** Live lines this close to a gap line count as "around it". */
    const val MERGE_TEXT_WINDOW_MS = 1_000L

    /** One level per this many ms of audio, from the start of its range. */
    const val ENERGY_FRAME_MS = 20L

    /** Silent runs shorter than this are pauses inside talk and are kept. */
    const val SILENCE_MIN_MS = GAP_MIN_MS

    /** What digital silence (and anything quieter) reads as. */
    const val ENERGY_FLOOR_DBFS = -100.0

    /** The noise floor is this percentile of every measured frame. */
    const val NOISE_FLOOR_PERCENTILE = 10

    /** Speech is at least this far above the noise floor. */
    const val SPEECH_MARGIN_DB = 10.0

    /** Lower bound on the speech threshold, whatever the floor. */
    const val SPEECH_THRESHOLD_MIN_DBFS = -55.0

    /** Upper bound on the speech threshold, whatever the floor. */
    const val SPEECH_THRESHOLD_MAX_DBFS = -35.0

    /**
     * Sound at a gap's edge shorter than this, cut off by a long silence, is the
     * live line's own tail (decay, reverb, codec delay), not new speech — at most
     * ~2 CJK characters, which [merge] would drop as a repeat anyway.
     */
    const val SPEECH_EDGE_MIN_MS = 500L

    /**
     * One contiguous stretch of source audio copied into the slice: it starts at
     * [srcStartMs] in the recording and at [outStartMs] in the slice.
     */
    data class Piece(val srcStartMs: Long, val outStartMs: Long, val durationMs: Long)

    /** The fields [merge] reads off a segment, whatever type the caller holds it as. */
    data class Timing(
        val id: String,
        val isFinal: Boolean,
        val startMs: Long,
        val endMs: Long,
        val text: String,
    )

    /**
     * The ordered, disjoint spans of [report] worth sending to STT. Empty means
     * there is nothing to transcribe at all.
     */
    fun plan(report: TranscriptCoverage.Report): List<Span> {
        if (report.totalMs <= 0L) return emptyList()
        return padAndJoin(report.gaps.filter { it.durationMs >= GAP_MIN_MS }, report.totalMs)
    }

    /** [spans] widened by [GAP_PAD_MS], clamped to the recording, joined when closer than [GAP_JOIN_MS]. */
    private fun padAndJoin(spans: List<Span>, totalMs: Long): List<Span> {
        val padded = spans
            .map {
                Span(
                    (it.startMs - GAP_PAD_MS).coerceAtLeast(0L),
                    (it.endMs + GAP_PAD_MS).coerceAtMost(totalMs),
                )
            }
            .filter { it.endMs > it.startMs }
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
     * A mapped segment is dropped as a repeat — the re-transcribed padding, said
     * twice — only when at least [MERGE_TIME_COVER] of it lies under live speech
     * AND it brings fewer than [MERGE_NOVEL_MIN_TOKENS] tokens (or less than
     * [MERGE_NOVEL_MIN_RATIO] of its tokens) that the live lines around it
     * (overlapping it, widened by [MERGE_TEXT_WINDOW_MS]) do not have. Tokens are
     * [GapText.tokens]: one per CJK character, one per Latin word.
     *
     * Null when no mapped segment survives: nothing new, nothing to push.
     */
    fun <T> merge(
        live: List<T>,
        mapped: List<T>,
        totalMs: Long,
        timing: (T) -> Timing,
    ): List<T>? {
        val counted = live.map(timing).filter { it.isFinal && !it.id.endsWith(TranscriptCoverage.TAIL_SUFFIX) }
        val covered = TranscriptCoverage.merge(
            counted.mapNotNull { TranscriptCoverage.coverageSpan(it.id, it.isFinal, it.startMs, it.endMs, totalMs) }
        )
        val kept = mapped.filter { !isRepeat(timing(it), counted, covered) }
        if (kept.isEmpty()) return null
        return (live + kept).sortedBy { timing(it).startMs }
    }

    /** Whether [line] only repeats the [live] lines that count ([covered]: their merged spans). */
    private fun isRepeat(line: Timing, live: List<Timing>, covered: List<Span>): Boolean {
        val duration = line.endMs - line.startMs
        if (duration <= 0L) return true
        if (overlapMs(line.startMs, line.endMs, covered) < duration * MERGE_TIME_COVER) return false
        val from = line.startMs - MERGE_TEXT_WINDOW_MS
        val to = line.endMs + MERGE_TEXT_WINDOW_MS
        val pool = live.filter { it.endMs > from && it.startMs < to }.flatMap { GapText.tokens(it.text) }
        val tokens = GapText.tokens(line.text)
        val novel = GapText.novelCount(tokens, pool)
        return novel < MERGE_NOVEL_MIN_TOKENS || novel < tokens.size * MERGE_NOVEL_MIN_RATIO
    }

    private fun overlapMs(start: Long, end: Long, covered: List<Span>): Long =
        covered.sumOf { maxOf(0L, minOf(end, it.endMs) - maxOf(start, it.startMs)) }

    // ── silence ──────────────────────────────────────────────────────────────

    private fun finiteLevel(db: Double): Double =
        if (db.isFinite()) maxOf(ENERGY_FLOOR_DBFS, db) else ENERGY_FLOOR_DBFS

    /**
     * The level below which a frame is silence: the [NOISE_FLOOR_PERCENTILE]th
     * percentile of every frame in [levels] plus [SPEECH_MARGIN_DB], clamped to
     * [SPEECH_THRESHOLD_MIN_DBFS]..[SPEECH_THRESHOLD_MAX_DBFS]. Null when nothing
     * was measured.
     */
    fun speechThresholdDbfs(levels: List<DoubleArray>): Double? {
        val all = levels.flatMap { it.asList() }.map(::finiteLevel).sorted()
        if (all.isEmpty()) return null
        val floor = all[(all.size - 1) * NOISE_FLOOR_PERCENTILE / 100]
        return (floor + SPEECH_MARGIN_DB).coerceIn(SPEECH_THRESHOLD_MIN_DBFS, SPEECH_THRESHOLD_MAX_DBFS)
    }

    /**
     * Runs of at least [SILENCE_MIN_MS] in [range] whose frames are all below
     * [threshold]. Audio past the last frame is not known to be silent.
     */
    private fun longSilences(range: Span, levels: DoubleArray, threshold: Double): List<Span> {
        val out = mutableListOf<Span>()
        var runStart = -1L
        fun close(end: Long) {
            if (runStart >= 0L && end - runStart >= SILENCE_MIN_MS) out += Span(runStart, end)
            runStart = -1L
        }
        for (i in levels.indices) {
            val frameStart = range.startMs + i * ENERGY_FRAME_MS
            if (frameStart >= range.endMs) break
            if (finiteLevel(levels[i]) >= threshold) {
                close(frameStart)
            } else if (runStart < 0L) {
                runStart = frameStart
            }
        }
        close(minOf(range.endMs, range.startMs + levels.size * ENERGY_FRAME_MS))
        return out
    }

    /** [span] less every one of the ordered, disjoint [cuts]. */
    private fun subtract(span: Span, cuts: List<Span>): List<Span> {
        val out = mutableListOf<Span>()
        var cursor = span.startMs
        for (cut in cuts) {
            if (cut.endMs <= cursor || cut.startMs >= span.endMs) continue
            if (cut.startMs > cursor) out += Span(cursor, cut.startMs)
            cursor = maxOf(cursor, cut.endMs)
        }
        if (cursor < span.endMs) out += Span(cursor, span.endMs)
        return out
    }

    /** The speech in [gap] once [silences] are out, less a short tail at either edge. */
    private fun speechIn(gap: Span, silences: List<Span>): List<Span> =
        subtract(gap, silences).filter {
            val atEdge = it.startMs == gap.startMs || it.endMs == gap.endMs
            !(atEdge && it.durationMs < SPEECH_EDGE_MIN_MS)
        }

    /**
     * [plan] with its silence taken out, so long silences are never sent to STT.
     *
     * [levels] holds one array of dBFS per planned range, one value per
     * [ENERGY_FRAME_MS] frame from the range's start (16 kHz mono RMS). Each gap
     * of at least [GAP_MIN_MS] loses every run of at least [SILENCE_MIN_MS] below
     * [speechThresholdDbfs] and any sliver under [SPEECH_EDGE_MIN_MS] left at its
     * edges; what is left is padded and joined like [plan]. Speech only in the
     * padding — which the live transcript already has — does not keep a range.
     * Empty means the gaps were silent: send nothing. [plan] unchanged when the
     * levels do not line up with it or are empty.
     *
     * Identical to the desktop's `refineGapRanges` and iOS's `GapBackfill.refine`
     * (shared/gap-backfill/cases.json, `silences`).
     */
    fun refine(report: TranscriptCoverage.Report, plan: List<Span>, levels: List<DoubleArray>): List<Span> {
        if (levels.size != plan.size) return plan
        val threshold = speechThresholdDbfs(levels) ?: return plan
        val silences = TranscriptCoverage.merge(
            plan.zip(levels).flatMap { (range, frames) -> longSilences(range, frames, threshold) }
        )
        val speech = report.gaps
            .filter { it.durationMs >= GAP_MIN_MS }
            .flatMap { speechIn(it, silences) }
        return padAndJoin(speech, report.totalMs)
    }
}
