package com.pathors.parley.kit

/**
 * Which speaker in a recording is the user — the person the 評分 report scores
 * — and the speakers its switch lists. The phone's half of the desktop's
 * `src/lib/speakers/self.ts`; iOS `DeliverySpeakers`.
 *
 * Two ways to know, tried in order:
 *  1. `marked`: someone picked 標記為我 on one speaker (on any device; the
 *     mark rides in the meta as `selfSpeaker`).
 *  2. the mic track: the meeting was transcribed as two streams on the
 *     desktop, so every `me` line came from that computer's own mic.
 *
 * The desktop's other two (the voiceprint and the live mic timeline) need data
 * the phone never has. Neither → unknown, and the report asks.
 */
object DeliverySpeakers {

    enum class Origin { MARKED, MIC_TRACK }

    /** Who the user is: one speaker key when [origin] is [Origin.MARKED]; every `me` line otherwise. */
    data class SelfSpeaker(val origin: Origin, val key: String?) {
        fun isSelf(segment: TranscriptSegment): Boolean = when (origin) {
            Origin.MARKED -> speakerKey(segment) == key
            Origin.MIC_TRACK -> segment.source == SOURCE_ME
        }
    }

    /** One speaker of the recording, as the switch lists them. */
    data class RosterEntry(
        val key: String,
        val source: String,
        val speaker: Int,
        /** Ms of final, spoken lines. */
        val talkMs: Long,
        val isSelf: Boolean,
    )

    /** The desktop's `speakerKey`: `"mix-2"`, `"me-0"`. */
    fun speakerKey(segment: TranscriptSegment): String = "${segment.source}-${segment.speaker}"

    /** Lines by one speaker key. */
    fun matching(key: String): (TranscriptSegment) -> Boolean = { speakerKey(it) == key }

    private fun hasLine(segments: List<TranscriptSegment>, match: (TranscriptSegment) -> Boolean): Boolean =
        segments.any { it.isFinal && it.text.isNotBlank() && match(it) }

    /** Who the user is in this recording, or null when nothing says. */
    fun resolveSelf(segments: List<TranscriptSegment>, marked: String?): SelfSpeaker? {
        // A mark on a speaker the transcript no longer has (re-diarized since)
        // says nothing.
        if (!marked.isNullOrEmpty() && hasLine(segments, matching(marked))) {
            return SelfSpeaker(Origin.MARKED, marked)
        }
        if (hasLine(segments) { it.source == SOURCE_ME }) return SelfSpeaker(Origin.MIC_TRACK, null)
        return null
    }

    /**
     * Every speaker with a spoken line, the user first, then by how much each
     * talked (first heard first on a tie).
     */
    fun roster(segments: List<TranscriptSegment>, user: SelfSpeaker?): List<RosterEntry> {
        val entries = mutableListOf<RosterEntry>()
        val index = HashMap<String, Int>()
        for (s in segments) {
            if (!s.isFinal || s.text.isBlank()) continue
            val key = speakerKey(s)
            val ms = if (s.endMs > s.startMs) s.endMs - s.startMs else 0L
            val at = index[key]
            if (at != null) {
                entries[at] = entries[at].copy(talkMs = entries[at].talkMs + ms)
            } else {
                index[key] = entries.size
                entries += RosterEntry(key, s.source, s.speaker, ms, user?.isSelf(s) ?: false)
            }
        }
        return entries.withIndex()
            .sortedWith(
                compareByDescending<IndexedValue<RosterEntry>> { it.value.isSelf }
                    .thenByDescending { it.value.talkMs }
                    .thenBy { it.index },
            )
            .map { it.value }
    }

    private const val SOURCE_ME = "me"
}
