package com.pathors.parley.kit

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

// Live suggestions (即時建議, the 教練 coach): while a meeting records, Parley
// Cloud proposes the user's next line after the other side finishes a
// sentence, or a few directions when the talk runs dry. The cloud picks — from
// the draft's playbook, the open agenda and a few generated lines — or stays
// silent; this side decides WHEN to ask, drops answers the conversation has
// already moved past, and puts away what has had its moment.
//
// A port of the desktop's pure rules (`src/lib/meeting/liveSuggest.ts`,
// `suggestMatch.ts`, `openingAgenda.ts` and `brief.ts` `meetingBriefText`), by
// way of iOS `ParleyKit/LiveSuggest.swift`. Everything here is pure;
// [LiveSuggestEngine] is the stateful adapter (the desktop's
// `liveSuggestRun.ts`). `LiveSuggestTest` holds it to the desktop's own cases.
//
// Times are milliseconds on the meeting clock (the transcript's axis), as
// `Long` where iOS uses `Double`.

/** One suggestion that was shown — the desktop's `ShownSuggestion`. A turn card shows one; a lull card up to three, all with the same [atMs]. */
data class LiveSuggestCard(
    /** The suggestion key (`q:<id>`, `b:<id>`, `t:<id>`, `g:<hash>`). */
    val id: String,
    /** question | branch | topic | generated */
    val kind: String,
    val text: String,
    val mode: LiveSuggest.Mode,
    /** Meeting clock (elapsed ms) when it was shown. */
    val atMs: Long,
)

object LiveSuggest {
    /** A turn: one line after the other side finished a sentence. A lull: up to three directions after a silence. */
    enum class Mode(val wire: String) {
        TURN("turn"),
        LULL("lull"),
    }

    /** The suggestion kinds the cloud may return. */
    val KINDS: Set<String> = setOf("question", "branch", "topic", "generated")

    /** One suggestion as the cloud returns it. */
    data class Suggestion(
        /** Stable per candidate: `q:<id>`, `b:<id>`, `t:<id>`, `g:<hash>`. */
        val key: String,
        /** question | branch | topic | generated */
        val kind: String,
        /** The line to say (or, in a lull, the direction to take). */
        val text: String,
        /** What triggered it: a branch's "when they say…", else null. */
        val source: String? = null,
        val confidence: Double = 0.0,
    )

    /** What is on screen: one line after a turn, up to three directions in a lull. */
    data class ShownCard(
        val mode: Mode,
        val items: List<Suggestion>,
        /** Meeting clock when it appeared. */
        val atMs: Long,
        /** How many final lines the transcript had then — what "the conversation moved on" is counted from. */
        val finalsAtShow: Int,
    )

    /** Who said a line, as the cloud reads it. */
    enum class Who(val wire: String) {
        ME("me"),
        THEM("them"),
    }

    /** One final transcript line, as the cloud sees it. */
    data class Turn(val who: Who, val text: String, val endMs: Long)

    /** One agenda item, as the request and the opening card read it (the desktop's `TodoItem`). */
    data class AgendaEntry(val id: String, val text: String, val done: Boolean = false)

    // ── timing ───────────────────────────────────────────────────────────────

    /** Wait this long after the other side's last word before asking: a pause inside a sentence is not the end of a turn. */
    const val TURN_SETTLE_MS = 1_200L

    /** Nobody has finished a line for this long → a lull. */
    const val LULL_MS = 8_000L

    /** At most one request this often, whatever happens… */
    const val MIN_REQUEST_GAP_MS = 8_000L

    /**
     * …except right after the cloud said the topic has run dry (`stalled`)
     * and had nothing to say: then directions come after this much quiet, and
     * this soon after that request, instead of waiting out a full lull.
     */
    const val STALLED_LULL_MS = 3_000L

    /** A card leaves after this long on screen… */
    const val CARD_TTL_MS = 45_000L

    /** …or once the transcript has this many new final lines since it appeared. */
    const val CARD_MAX_NEW_FINALS = 2

    /** How many final lines go to the cloud. */
    const val TAIL_TURNS = 16

    /** How many earlier suggestions go along for the cloud's cooldown. */
    const val SHOWN_SENT = 30

    /** How long one request may take before it is not worth showing anymore. */
    const val REQUEST_TIMEOUT_MS = 6_000L

    /**
     * After a failure, stay quiet this long (wall clock): no point asking a
     * service that is unavailable, over quota or throttling us every second.
     */
    fun backoffMs(status: Int?): Long = when (status) {
        503 -> 5 * 60_000L // the service is down
        402 -> 10 * 60_000L // hosted quota used up
        429 -> 30_000L
        else -> 15_000L
    }

    // ── transcript facts ─────────────────────────────────────────────────────

    /**
     * Who said a segment, for the coach. A mixed stream (one microphone in a
     * room — every phone segment is `"mix"`) cannot tell, so it counts as the
     * other side: a turn still ends.
     */
    fun whoSaid(source: String): Who = if (source == "me") Who.ME else Who.THEM

    fun whoSaid(segment: TranscriptSegment): Who = whoSaid(segment.source)

    /** The final, non-empty lines, oldest first (a stable sort by end time). */
    fun finalTurns(segments: List<TranscriptSegment>): List<Turn> =
        segments
            .filter { it.isFinal && it.text.trim().isNotEmpty() }
            .map { Turn(whoSaid(it), it.text.trim(), it.endMs) }
            .sortedBy { it.endMs }

    /**
     * The lines as the trigger should read them. When nothing has come
     * through as the other side's all meeting, every line arrives as the
     * user's and "the other side finished a line" would never happen; then
     * any finished line may be theirs — better a suggestion after the user's
     * own line than none all meeting.
     */
    fun turnsForTrigger(turns: List<Turn>): List<Turn> =
        if (turns.any { it.who == Who.THEM }) turns else turns.map { it.copy(who = Who.THEM) }

    /** Someone is mid-sentence: a segment still being transcribed. */
    fun speechPending(segments: List<TranscriptSegment>): Boolean =
        segments.any { !it.isFinal && it.text.trim().isNotEmpty() }

    // ── trigger ──────────────────────────────────────────────────────────────

    /** What the trigger needs to know, as plain values. */
    data class TriggerFacts(
        val nowMs: Long,
        val turns: List<Turn>,
        val pending: Boolean = false,
        val inFlight: Boolean = false,
        val lastRequestAtMs: Long? = null,
        /** End of the other side's line the last turn request was for. */
        val lastTurnEndMs: Long = 0,
        /** End of the last line before the lull already asked about. */
        val lastLullEndMs: Long = 0,
        /**
         * End of the line the cloud called `stalled` with nothing to suggest
         * (0 = none): a lull after it may come early ([STALLED_LULL_MS]).
         */
        val stalledEndMs: Long = 0,
    )

    /**
     * Ask now, and how? A turn once per finished line from the other side,
     * after it has settled; a lull once per silence. Never while a request is
     * out, while someone is mid-sentence, or sooner than [MIN_REQUEST_GAP_MS]
     * after the last one — a lull after a line the cloud called stalled may
     * come after [STALLED_LULL_MS] on both counts.
     */
    fun nextTrigger(f: TriggerFacts): Mode? {
        if (f.inFlight || f.pending) return null
        val last = f.turns.lastOrNull() ?: return null
        val quiet = f.nowMs - last.endMs
        val sinceRequest = f.lastRequestAtMs?.let { f.nowMs - it } ?: Long.MAX_VALUE
        val stalled = f.stalledEndMs > 0 && last.endMs == f.stalledEndMs && last.endMs > f.lastLullEndMs
        if (stalled && quiet >= STALLED_LULL_MS && sinceRequest >= STALLED_LULL_MS && f.turns.size >= 2) {
            return Mode.LULL
        }
        if (sinceRequest < MIN_REQUEST_GAP_MS) return null
        if (last.who == Who.THEM && last.endMs > f.lastTurnEndMs && quiet >= TURN_SETTLE_MS && quiet < LULL_MS) {
            return Mode.TURN
        }
        // A lull needs a conversation to have lulled: two lines at least.
        if (quiet >= LULL_MS && f.turns.size >= 2 && last.endMs > f.lastLullEndMs) return Mode.LULL
        return null
    }

    /**
     * An answer came back: is it still about now? Not if the other side has
     * finished another line since the request went out — a suggestion for the
     * previous sentence is worse than none. In a lull, any new line ends the
     * lull.
     */
    fun stillCurrent(mode: Mode, sent: List<Turn>, now: List<Turn>): Boolean {
        val newer = now.drop(minOf(sent.size, now.size))
        return if (mode == Mode.LULL) newer.isEmpty() else newer.none { it.who == Who.THEM }
    }

    /**
     * Should the card on screen go away? After [CARD_TTL_MS], after the
     * conversation has moved [CARD_MAX_NEW_FINALS] lines on, or — for a single
     * line — once the user has said it.
     */
    fun cardExpired(card: ShownCard, nowMs: Long, turns: List<Turn>): Boolean {
        if (nowMs - card.atMs >= CARD_TTL_MS) return true
        val since = turns.drop(minOf(maxOf(card.finalsAtShow, 0), turns.size))
        if (since.size >= CARD_MAX_NEW_FINALS) return true
        if (card.mode == Mode.LULL) return since.isNotEmpty()
        val line = card.items.firstOrNull()?.text.orEmpty()
        return since.any { it.who == Who.ME && containment(line, it.text) >= SAID_IT_THRESHOLD }
    }

    // ── request ──────────────────────────────────────────────────────────────

    /** The request body for `POST /v1/live/suggest`. */
    data class Request(
        val mode: Mode,
        val language: String,
        val context: String,
        val agenda: List<String>,
        val playbook: RequestPlaybook,
        val transcript: List<Turn>,
        val shown: List<Shown>,
        val nowMs: Long,
    ) {
        /** The wire JSON. */
        fun encoded(): String = buildJsonObject {
            put("mode", mode.wire)
            put("language", language)
            put("context", context)
            putJsonArray("agenda") { agenda.forEach { add(JsonPrimitive(it)) } }
            putJsonObject("playbook") {
                putJsonArray("questions") {
                    playbook.questions.forEach { q ->
                        addJsonObject {
                            put("id", q.id)
                            put("text", q.text)
                        }
                    }
                }
                putJsonArray("branches") {
                    playbook.branches.forEach { b ->
                        addJsonObject {
                            put("id", b.id)
                            put("when", b.whenSaid)
                            put("then", b.then)
                        }
                    }
                }
                putJsonArray("topics") {
                    playbook.topics.forEach { t ->
                        addJsonObject {
                            put("id", t.id)
                            put("text", t.text)
                        }
                    }
                }
            }
            putJsonArray("transcript") {
                transcript.forEach { t ->
                    addJsonObject {
                        put("who", t.who.wire)
                        put("text", t.text)
                        put("endMs", t.endMs)
                    }
                }
            }
            putJsonArray("shown") {
                shown.forEach { s ->
                    addJsonObject {
                        put("key", s.key)
                        put("text", s.text)
                        put("atMs", s.atMs)
                    }
                }
            }
            put("nowMs", nowMs)
        }.toString()
    }

    data class RequestItem(val id: String, val text: String)

    /**
     * The cloud's playbook shape: its `questions` are the agenda items still
     * open (the agenda is the one list of things to ask), so a ticked item is
     * never suggested.
     */
    data class RequestPlaybook(
        val questions: List<RequestItem>,
        val branches: List<MeetingPlaybook.Branch>,
        val topics: List<MeetingPlaybook.Topic>,
    )

    data class Shown(val key: String, val text: String, val atMs: Long)

    /**
     * What the meeting itself contributes to a request: [language] is "en" or
     * anything else as "zh-TW", [context] its brief text, [agenda] its whole
     * agenda with the ticks, and [playbook] its playbook.
     */
    data class RequestBrief(
        val language: String,
        val context: String,
        val agenda: List<AgendaEntry>,
        val playbook: MeetingPlaybook,
    )

    /**
     * The request body for `POST /v1/live/suggest`. [shown] is the meeting's
     * log, oldest first.
     */
    fun buildRequest(
        mode: Mode,
        brief: RequestBrief,
        turns: List<Turn>,
        shown: List<LiveSuggestCard>,
        nowMs: Long,
    ): Request {
        val open = brief.agenda.filter { !it.done && it.text.trim().isNotEmpty() }
        return Request(
            mode = mode,
            language = if (brief.language == "en") "en" else "zh-TW",
            context = brief.context.take(6_000),
            agenda = open.take(20).map { it.text.trim() },
            playbook = RequestPlaybook(
                questions = open.take(30).map { RequestItem(it.id, it.text.trim()) },
                branches = brief.playbook.branches,
                topics = brief.playbook.topics,
            ),
            transcript = turns.takeLast(TAIL_TURNS).map { it.copy(text = it.text.take(600)) },
            shown = shown.takeLast(SHOWN_SENT).map { Shown(it.id, it.text, it.atMs) },
            nowMs = nowMs,
        )
    }

    // ── answer ───────────────────────────────────────────────────────────────

    /** The cloud judged the conversation to have run dry on that line (a JSON `true`, not a 1). */
    fun parseStalled(body: JsonElement?): Boolean {
        val obj = body as? JsonObject ?: return false
        val value = obj["stalled"] as? JsonPrimitive ?: return false
        return !value.isString && value.booleanOrNull == true
    }

    /**
     * The cloud's answer, checked: whatever is malformed is dropped. A turn
     * shows one line, a lull at most three.
     */
    fun parseSuggestions(mode: Mode, body: JsonElement?): List<Suggestion> {
        val obj = body as? JsonObject ?: return emptyList()
        val raw = obj["suggestions"] as? JsonArray ?: return emptyList()
        val out = raw.mapNotNull { element ->
            val s = element as? JsonObject ?: return@mapNotNull null
            val key = s.string("key") ?: return@mapNotNull null
            val text = s.string("text")?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            val kind = s.string("kind")?.takeIf { it in KINDS } ?: return@mapNotNull null
            Suggestion(
                key = key,
                kind = kind,
                text = text,
                source = s.string("source")?.trim()?.takeIf { it.isNotEmpty() },
                confidence = s.number("confidence") ?: 0.0,
            )
        }
        return out.take(if (mode == Mode.TURN) 1 else 3)
    }

    private val lenient = Json { ignoreUnknownKeys = true }

    /** A response body as JSON, for [parseSuggestions] / [parseStalled]; text that is not JSON reads as null. */
    fun json(text: String): JsonElement? = runCatching { lenient.parseToJsonElement(text) }.getOrNull()

    private fun JsonObject.string(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** A JSON number — not a boolean, not a string. */
    private fun JsonObject.number(key: String): Double? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString && it.booleanOrNull == null }?.doubleOrNull

    /** One card as it was shown: its moment and the lines it offered. */
    data class ShownGroup(val mode: Mode, val atMs: Long, val items: List<LiveSuggestCard>)

    /** The meeting's shown suggestions as the cards they appeared in, oldest first: the 教練 tab's running list. */
    fun shownGroups(log: List<LiveSuggestCard>): List<ShownGroup> {
        val out = mutableListOf<ShownGroup>()
        for (s in log) {
            val last = out.lastOrNull()
            if (last != null && last.atMs == s.atMs && last.mode == s.mode) {
                out[out.size - 1] = last.copy(items = last.items + s)
            } else {
                out += ShownGroup(s.mode, s.atMs, listOf(s))
            }
        }
        return out
    }

    // ── context ──────────────────────────────────────────────────────────────

    /**
     * The per-meeting context handed to the cloud — the desktop's
     * `meetingBriefText`: the free-text context plus the negotiation setup
     * (BATNA / target / bottom line), each labelled. Empty when nothing has
     * been entered.
     */
    fun meetingBriefText(context: String, batna: String?, target: String?, floor: String?): String {
        val parts = mutableListOf<String>()
        val ctx = context.trim()
        if (ctx.isNotEmpty()) parts += ctx
        val setup = mutableListOf<String>()
        val b = batna.orEmpty().trim()
        val t = target.orEmpty().trim()
        val f = floor.orEmpty().trim()
        if (b.isNotEmpty()) setup += "My BATNA (best alternative if no deal): $b"
        if (t.isNotEmpty()) setup += "My target (what I'm aiming for): $t"
        if (f.isNotEmpty()) setup += "My bottom line / walk-away point: $f"
        if (setup.isNotEmpty()) parts += "My negotiation setup —\n" + setup.joinToString("\n")
        return parts.joinToString("\n\n")
    }

    fun meetingBriefText(draft: CloudMeetingDraft): String =
        meetingBriefText(draft.meetingContext, draft.meetingBatna, draft.meetingTarget, draft.meetingFloor)

    // ── opening agenda ───────────────────────────────────────────────────────

    /** Agenda items held on screen at a time. */
    const val OPENING_SHOWN = 2

    /** The opening is over once this many agenda items are ticked or said… */
    const val OPENING_ITEMS = 2

    /** …or this long into the meeting, whichever comes first. */
    const val OPENING_MAX_MS = 5 * 60_000L

    /**
     * The agenda items to hold on screen now (the desktop's `openingAgenda`):
     * the first [OPENING_SHOWN] that are neither ticked nor said, the next one
     * moving up as each is dealt with. Empty once the opening is over
     * ([OPENING_ITEMS] dealt with, or [OPENING_MAX_MS] in), when the meeting is
     * not running, and for a meeting with no agenda. While it is non-empty no
     * suggestion competes with it.
     */
    fun openingAgenda(todos: List<AgendaEntry>, turns: List<Turn>, elapsedMs: Long, running: Boolean): List<AgendaEntry> {
        if (!openingPossible(todos, elapsedMs, running)) return emptyList()
        val items = todos.filter { it.text.trim().isNotEmpty() }
        val open = items.filter { !it.done && !said(it, turns) }
        if (items.size - open.size >= OPENING_ITEMS) return emptyList()
        return open.take(OPENING_SHOWN)
    }

    /**
     * Whether [openingAgenda] can return anything at all, decided without the
     * transcript: false (and so an empty opening) when the meeting is not
     * running, is past [OPENING_MAX_MS], or has no agenda. Lets a caller skip
     * building the turns for the commonest case — no agenda, or long past the
     * first five minutes.
     */
    fun openingPossible(todos: List<AgendaEntry>, elapsedMs: Long, running: Boolean): Boolean =
        running && elapsedMs < OPENING_MAX_MS && todos.any { it.text.trim().isNotEmpty() }

    /**
     * Did the user say this agenda item? One of their own lines carries enough
     * of its wording. When no line is marked as the user's — one microphone in
     * a room — any line counts.
     */
    private fun said(item: AgendaEntry, turns: List<Turn>): Boolean {
        val mine = if (turns.any { it.who == Who.ME }) turns.filter { it.who == Who.ME } else turns
        return mine.any { containment(item.text, it.text) >= SAID_IT_THRESHOLD }
    }

    // ── matching (suggestMatch.ts) ───────────────────────────────────────────

    /** At or above this, the user said the suggestion (in their own words, near enough). */
    const val SAID_IT_THRESHOLD = 0.35

    private val LETTER_OR_NUMBER: Set<Int> = setOf(
        Character.UPPERCASE_LETTER,
        Character.LOWERCASE_LETTER,
        Character.TITLECASE_LETTER,
        Character.MODIFIER_LETTER,
        Character.OTHER_LETTER,
        Character.DECIMAL_DIGIT_NUMBER,
        Character.LETTER_NUMBER,
        Character.OTHER_NUMBER,
    ).map { it.toInt() }.toSet()

    /**
     * Lowercased letters and digits only (any script), as code points:
     * punctuation and spaces do not make two lines different. JS
     * `/[^\p{L}\p{N}]+/gu`.
     */
    fun normalizeForMatch(text: String): IntArray {
        val lower = text.lowercase()
        val out = ArrayList<Int>(lower.length)
        var i = 0
        while (i < lower.length) {
            val cp = lower.codePointAt(i)
            if (Character.getType(cp) in LETTER_OR_NUMBER) out += cp
            i += Character.charCount(cp)
        }
        return out.toIntArray()
    }

    private fun bigrams(text: String): Map<String, Int> {
        val s = normalizeForMatch(text)
        val out = mutableMapOf<String, Int>()
        if (s.size == 1) out[StringBuilder().appendCodePoint(s[0]).toString()] = 1
        if (s.size >= 2) {
            for (i in 0 until s.size - 1) {
                val g = StringBuilder().appendCodePoint(s[i]).appendCodePoint(s[i + 1]).toString()
                out[g] = (out[g] ?: 0) + 1
            }
        }
        return out
    }

    /**
     * How much of [suggestion] shows up in [spoken]: the share of the
     * suggestion's bigrams the spoken line also has, in [0, 1]. Containment,
     * not Jaccard, because a suggestion said inside a longer sentence is still
     * the suggestion said.
     */
    fun containment(suggestion: String, spoken: String): Double {
        val a = bigrams(suggestion)
        if (a.isEmpty()) return 0.0
        val b = bigrams(spoken)
        var total = 0
        var shared = 0
        for ((g, n) in a) {
            total += n
            shared += minOf(n, b[g] ?: 0)
        }
        return if (total > 0) shared.toDouble() / total else 0.0
    }
}
