package com.pathors.parley.kit

import java.util.Locale
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/**
 * Speech facts for the post-meeting 評分 report, computed from the saved
 * transcript alone: segment text and timing, no audio and no model. A port of
 * the desktop's `src/lib/analysis/speechStats.ts` (and iOS `SpeechStats`) —
 * same thresholds, same buckets, same regexes — so a meeting scores the same
 * on every device.
 *
 * Every fact is about one speaker's lines, which ones the caller's `isSelf`
 * says. Segment-level timing only: a pause inside one segment is invisible, so
 * pause counts are a floor, not an exact tally.
 */
data class SpeechStats(
    val durationMs: Long,
    /** The speaker's own talk time and how much they said. */
    val myTalkMs: Long,
    val myUnits: Int,
    /** 字/分 over the talk time; null with under 20 s of talk. */
    val textPace: Int?,
    /** Pace across the meeting, one point per bucket with enough talk. */
    val paceTimeline: List<PacePoint>,
    val bucketMs: Long,
    val pauses: List<Pause>,
    /** The eight most frequent fillers. */
    val fillers: List<FillerCount>,
    val fillerTotal: Int,
    val repetitions: List<Repetition>,
) {
    /** One bucket of the pace line: its start, and 字/分 over the speaker's own talk in it. */
    data class PacePoint(val atMs: Long, val perMin: Int)

    data class Pause(val atMs: Long, val ms: Long)

    data class Repetition(val atMs: Long, val text: String)

    /** The speaker's share of the talk against everyone else's. */
    data class TalkShare(val me: Double, val them: Double)

    companion object {
        /**
         * A silence between two of the speaker's own segments at least this
         * long, with nobody else talking, counts as a pause.
         */
        const val PAUSE_MIN_MS = 1_000L

        /** Longer than this and the speaker had simply stopped talking for a while. */
        const val PAUSE_MAX_MS = 30_000L

        private const val MINUTE_MS = 60_000L
        private const val MAX_COLUMNS = 40.0
        private const val MIN_BUCKET_TALK_MS = 10_000L
        private const val MIN_PACE_TALK_MS = 20_000L
        private const val TOP_FILLERS = 8

        private val CJK = Regex("[\\x{3400}-\\x{9FFF}\\x{F900}-\\x{FAFF}]")
        private val LATIN_WORD = Regex("[a-z0-9']+", RegexOption.IGNORE_CASE)

        /**
         * Immediately repeated words: 我覺得我覺得, "the the". Single CJK
         * characters are left out — 謝謝, 看看 and 常常 are words, not stumbles.
         */
        private val CJK_REPEAT = Regex("([\\x{3400}-\\x{9FFF}]{2,4})[\\s,，、]*\\1")
        private val LATIN_REPEAT = Regex(
            "${FillerWords.WORD_BOUNDARY}([a-z']+)\\s+\\1${FillerWords.WORD_BOUNDARY}",
            RegexOption.IGNORE_CASE,
        )

        /** How much was said: CJK characters plus Latin words — the 字 of 字/分. */
        fun speechUnits(text: String): Int {
            val cjk = CJK.findAll(text).count()
            val rest = CJK.replace(text, " ")
            return cjk + LATIN_WORD.findAll(rest).count()
        }

        /**
         * Bucket width: 1 min for meetings up to 20 min, else 2 min, else wider
         * so the charts never get more than 40 columns.
         */
        fun bucketWidth(durationMs: Long): Long {
            if (durationMs <= 20 * MINUTE_MS) return MINUTE_MS
            val perColumn = ceil(durationMs.toDouble() / MAX_COLUMNS / MINUTE_MS).toLong()
            return max(2 * MINUTE_MS, perColumn * MINUTE_MS)
        }

        /** Final segments with words and a positive length, in time order (stable). */
        fun spoken(segments: List<TranscriptSegment>): List<TranscriptSegment> =
            segments.withIndex()
                .filter { (_, s) -> s.isFinal && s.text.isNotBlank() && s.endMs > s.startMs }
                .sortedWith(
                    compareBy<IndexedValue<TranscriptSegment>> { it.value.startMs }
                        .thenBy { it.value.endMs }
                        .thenBy { it.index },
                )
                .map { it.value }

        /** JavaScript's `Math.round` for the non-negative values used here. */
        private fun round(x: Double): Int = floor(x + 0.5).toInt()

        private fun findRepetitions(seg: TranscriptSegment, into: MutableList<Repetition>) {
            for (regex in listOf(CJK_REPEAT, LATIN_REPEAT)) {
                regex.findAll(seg.text).forEach { into += Repetition(seg.startMs, it.value) }
            }
        }

        /**
         * Every fact the 評分 report shows that the transcript alone can
         * answer, over the lines [isSelf] says are the speaker's.
         */
        fun compute(segments: List<TranscriptSegment>, isSelf: (TranscriptSegment) -> Boolean): SpeechStats {
            val spoken = spoken(segments)
            val durationMs = spoken.fold(0L) { acc, s -> max(acc, s.endMs) }
            val bucketMs = bucketWidth(durationMs)
            val buckets = max(1, ceil(durationMs.toDouble() / bucketMs).toInt())
            val own = spoken.filter(isSelf)

            val paceUnits = IntArray(buckets)
            val paceMs = LongArray(buckets)
            var myTalkMs = 0L
            var myUnits = 0
            val fillerCounts = HashMap<String, Int>()
            val repetitions = mutableListOf<Repetition>()

            for (s in own) {
                val i = min(buckets - 1, (s.startMs / bucketMs).toInt())
                val ms = s.endMs - s.startMs
                val units = speechUnits(s.text)
                myTalkMs += ms
                myUnits += units
                paceUnits[i] += units
                paceMs[i] += ms
                FillerWords.countByWord(s.text, fillerCounts)
                findRepetitions(s, repetitions)
            }

            // Under 10 s of talk in a bucket is too little to call a pace.
            val paceTimeline = (0 until buckets)
                .filter { paceMs[it] >= MIN_BUCKET_TALK_MS }
                .map { i -> PacePoint(i * bucketMs, round(paceUnits[i] / (paceMs[i].toDouble() / MINUTE_MS))) }

            // Pauses: the gap between two consecutive own segments that nobody
            // else spoke in.
            val pauses = mutableListOf<Pause>()
            for (k in 1 until own.size) {
                val a = own[k - 1]
                val b = own[k]
                val gap = b.startMs - a.endMs
                if (gap < PAUSE_MIN_MS || gap > PAUSE_MAX_MS) continue
                val filled = spoken.any { o -> !isSelf(o) && o.startMs < b.startMs && o.endMs > a.endMs }
                if (!filled) pauses += Pause(a.endMs, gap)
            }

            return SpeechStats(
                durationMs = durationMs,
                myTalkMs = myTalkMs,
                myUnits = myUnits,
                textPace = if (myTalkMs >= MIN_PACE_TALK_MS) round(myUnits / (myTalkMs.toDouble() / MINUTE_MS)) else null,
                paceTimeline = paceTimeline,
                bucketMs = bucketMs,
                pauses = pauses,
                fillers = FillerWords.top(fillerCounts, limit = TOP_FILLERS),
                fillerTotal = fillerCounts.values.sum(),
                repetitions = repetitions,
            )
        }

        /**
         * The speaker's share of everyone's talk time, or null when only one
         * side spoke (a share of a monologue says nothing).
         */
        fun talkShare(segments: List<TranscriptSegment>, isSelf: (TranscriptSegment) -> Boolean): TalkShare? {
            var me = 0L
            var them = 0L
            for (s in spoken(segments)) {
                if (isSelf(s)) me += s.endMs - s.startMs else them += s.endMs - s.startMs
            }
            if (me <= 0L || them <= 0L) return null
            val total = (me + them).toDouble()
            return TalkShare(me / total, them / total)
        }

        /** m:ss (or h:mm:ss) for a position in the recording. */
        fun clock(ms: Long): String {
            val total = max(0, round(ms / 1000.0))
            val h = total / 3600
            val m = (total % 3600) / 60
            val s = total % 60
            val mm = if (h > 0) String.format(Locale.ROOT, "%02d", m) else m.toString()
            return (if (h > 0) "$h:" else "") + mm + ":" + String.format(Locale.ROOT, "%02d", s)
        }
    }
}
