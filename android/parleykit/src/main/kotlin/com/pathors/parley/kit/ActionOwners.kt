package com.pathors.parley.kit

/**
 * 後續行動 by whose they are: one group per owner, kept in step with the
 * speaker names — the desktop's `speakers/owners.ts`, iOS
 * `RecordingMeta.actionItemsByOwner`.
 *
 * The model names an owner by the label the transcript showed it ("Speaker 2",
 * or a name the user had already typed). An owner that is a speaker is tied to
 * the speaker's key (`ownerKey`, or matched by name), so renaming the speaker
 * on 回放 renames the group too.
 *
 * Pure: the recording arrives as [Speakers] (its lines, names, aliases and
 * self mark) and the labels through [SpeakerLabel.Strings], already localized.
 */
object ActionOwners {

    /** Who an item says it belongs to, as the analysis wrote it. */
    data class Owner(val owner: String?, val ownerKey: String?)

    /** The recording's speakers, as far as owners are concerned. */
    data class Speakers(
        val segments: List<TranscriptSegment>,
        /** `speakerNames`: speaker key → the name the user gave them. */
        val names: Map<String, String>,
        /** `speakerAliases`: speaker key → names they had before, most recent last. */
        val aliases: Map<String, List<String>>,
        /** `selfSpeaker`: the speaker marked as the user, if any. */
        val selfSpeaker: String?,
        val strings: SpeakerLabel.Strings,
    ) {
        /** What the transcript calls [segment]'s speaker now. */
        fun label(segment: TranscriptSegment): String =
            SpeakerLabel.label(segment.source, segment.speaker, names, strings)

        /** What it called them before anyone named them. */
        fun unnamedLabel(segment: TranscriptSegment): String =
            SpeakerLabel.fallback(segment.source, segment.speaker, strings)
    }

    sealed interface Kind {
        /** A speaker in the transcript; [isSelf] when it is the user. */
        data class Speaker(val key: String, val isSelf: Boolean) : Kind

        /** A name the meeting used for someone who did not speak. */
        data object Named : Kind

        /** No owner the transcript made clear. */
        data object Unassigned : Kind
    }

    data class Group<T>(
        val kind: Kind,
        /** The heading: the speaker's current label, the owner as written, or null for [Kind.Unassigned]. */
        val name: String?,
        val items: List<T>,
    ) {
        val id: String
            get() = when (kind) {
                is Kind.Speaker -> "speaker:${kind.key}"
                Kind.Named -> "named:${name.orEmpty()}"
                Kind.Unassigned -> "unassigned"
            }
    }

    /**
     * The items grouped by owner: the user first, then the other speakers in
     * the order they first spoke, then owners who never spoke in the order
     * their items come, then the items nobody owns. Items keep the analysis's
     * order (importance) inside each group.
     */
    fun <T> group(items: List<T>, ownerOf: (T) -> Owner, speakers: Speakers): List<Group<T>> {
        if (items.isEmpty()) return emptyList()
        val lines = firstLines(speakers.segments)
        val spoken = speakers.segments.filter { it.text.isNotBlank() }
        val me = DeliverySpeakers.resolveSelf(spoken, speakers.selfSpeaker)

        val bySpeaker = LinkedHashMap<String, MutableList<T>>()
        val named = mutableListOf<Pair<String, MutableList<T>>>()
        val unassigned = mutableListOf<T>()
        for (item in items) {
            val owner = ownerOf(item)
            val key = ownerSpeakerKey(owner, lines, speakers)
            when {
                key != null -> bySpeaker.getOrPut(key) { mutableListOf() } += item
                owner.owner != null -> {
                    val at = named.indexOfFirst { norm(it.first) == norm(owner.owner) }
                    if (at >= 0) named[at].second += item else named += owner.owner to mutableListOf(item)
                }
                else -> unassigned += item
            }
        }

        fun isSelf(key: String): Boolean {
            val line = lines[key] ?: return false
            return me?.isSelf(line) == true
        }
        val owning = lines.keys.filter { it in bySpeaker }
        val ordered = owning.filter(::isSelf) + owning.filterNot(::isSelf)
        val groups = mutableListOf<Group<T>>()
        ordered.forEach { key ->
            groups += Group(Kind.Speaker(key, isSelf(key)), speakers.label(lines.getValue(key)), bySpeaker.getValue(key))
        }
        named.forEach { (name, owned) -> groups += Group(Kind.Named, name, owned) }
        if (unassigned.isNotEmpty()) groups += Group(Kind.Unassigned, null, unassigned)
        return groups
    }

    /**
     * One line per speaker, keyed by speaker, in the order they first speak —
     * the line each speaker's label and self mark are read from.
     */
    fun firstLines(segments: List<TranscriptSegment>): Map<String, TranscriptSegment> {
        val lines = LinkedHashMap<String, TranscriptSegment>()
        for (seg in segments.sortedBy { it.startMs }) {
            if (seg.text.isBlank()) continue
            lines.getOrPut(DeliverySpeakers.speakerKey(seg)) { seg }
        }
        return lines
    }

    /**
     * The speaker an item's owner is: its `ownerKey` when that speaker is in
     * the transcript, else the one speaker whose current name, an earlier
     * name, or one of whose default labels the owner is. Null when it names no
     * speaker, or more than one could be meant.
     */
    fun ownerSpeakerKey(owner: Owner, lines: Map<String, TranscriptSegment>, speakers: Speakers): String? {
        owner.ownerKey?.let { if (it in lines) return it }
        val written = owner.owner ?: return null
        val want = norm(written)
        if (want.isEmpty()) return null
        val micSpeakers = lines.values.filter { it.source == "me" && it.speaker > 0 }.map { it.speaker }.toSet().size
        val hits = lines.filter { (key, line) ->
            when {
                speakers.names[key]?.let { norm(it) == want } == true -> true
                // A name this speaker had before a rename (on any device).
                speakers.aliases[key]?.any { norm(it) == want } == true -> true
                // The label they had before anyone named them, in this language.
                norm(speakers.unnamedLabel(line)) == want -> true
                // The label on screen now — a name the user saw and the model may have been given.
                norm(speakers.label(line)) == want -> true
                knownDefaultLabels(line, micSpeakers).any { norm(it) == want } -> true
                // A default label this speaker was shown under before #809.
                else -> formerScreenLabels(line).any { norm(it) == want }
            }
        }
        return if (hits.size == 1) hits.keys.first() else null
    }

    /** Every English label the desktop may have given this speaker in a prompt (`knownDefaultLabels`, speakers/labels.ts). */
    fun knownDefaultLabels(segment: TranscriptSegment, micSpeakers: Int): List<String> {
        val n = if (segment.speaker > 0) segment.speaker else 1
        val out = when (segment.source) {
            "mix" -> listOf("Speaker $n")
            "me" -> {
                val several = micSpeakers > 1 || segment.speaker > 1
                listOf(
                    if (several) "Me $n" else "Me",
                    if (segment.speaker > 1) "Me $n" else "Me",
                    if (segment.speaker > 1) "Speaker ${segment.speaker}" else "You",
                )
            }
            else -> listOf(if (segment.speaker > 0) "Remote ${segment.speaker}" else "Them")
        }
        return out.distinct()
    }

    /**
     * The default labels a speaker was shown under before #809 unified them as
     * 說話者 N — what an owner written back then may still say: a phone
     * speaker's letter (講者 A / Speaker A), the other side's 對方 N (and
     * 對方 / Them for its first voice), and the desktop's 遠端 N. iOS
     * `RecordingMeta.formerScreenLabels`.
     */
    fun formerScreenLabels(segment: TranscriptSegment): List<String> = when (segment.source) {
        "me" -> emptyList()
        "them" -> when {
            segment.speaker <= 0 -> emptyList()
            segment.speaker == 1 -> listOf("對方 1", "遠端 1", "對方", "Them")
            else -> listOf("對方 ${segment.speaker}", "遠端 ${segment.speaker}")
        }
        else -> {
            val letter = SpeakerLabel.letter(segment.speaker)
            if (letter.isEmpty()) emptyList() else listOf("講者 $letter", "Speaker $letter")
        }
    }

    fun norm(s: String): String = s.trim().lowercase()
}

/**
 * Renaming a speaker, the desktop's `setSpeakerName` (`store/speakers.ts`): a
 * name is trimmed, an empty one goes back to the default label, and the name it
 * replaces is kept as an alias so text the models wrote under the old name can
 * still be relabelled — `nextSpeakerAliases` in `speakers/relabel.ts`, iOS
 * `RecordingMeta.setSpeakerName`.
 */
object SpeakerNames {
    /** Most recent stale names kept per speaker. */
    const val MAX_ALIASES = 20

    /**
     * The desktop's `nextSpeakerAliases`, line for line: add the old name,
     * then keep only names that are not the new one, not a prefix of it, and
     * not a prefix of another kept alias (typing residue on the desktop, where
     * names save on every keystroke).
     */
    fun nextAliases(aliases: List<String>?, previous: String?, next: String): List<String> {
        val now = next.trim()
        val list = aliases.orEmpty().toMutableList()
        val old = previous?.trim().orEmpty()
        if (old.isNotEmpty() && old != now && old !in list) list += old
        val kept = list.filter { a ->
            a.isNotEmpty() && a != now && !now.startsWith(a) && list.none { b -> b != a && b.startsWith(a) }
        }
        return kept.takeLast(MAX_ALIASES)
    }
}
