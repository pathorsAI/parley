package com.pathors.parley.kit

import java.io.InterruptedIOException
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/** What the recorder knows each tick. */
data class LiveSuggestInput(
    val segments: List<TranscriptSegment>,
    /** Meeting clock (elapsed ms, the transcript's axis; paused time excluded). */
    val nowMs: Long,
    /** False while paused or stopped. */
    val recording: Boolean,
    /** The draft the meeting was started from; null → no requests are made. */
    val draft: CloudMeetingDraft?,
    /** The meeting's open agenda item texts, in order. Used only when [agendaAll] is null. */
    val agendaOpen: List<String> = emptyList(),
    /**
     * The meeting's whole agenda with its ticks, in order. Preferred: the
     * request sends the open items with their ids (the cloud's `q:<id>` keys),
     * and the opening card counts a ticked item as dealt with.
     */
    val agendaAll: List<LiveSuggest.AgendaEntry>? = null,
    /** "zh-TW" or "en". */
    val language: String = "zh-TW",
) {
    /**
     * The agenda as the rules read it: [agendaAll] when given, else the open
     * texts, each with the id of the draft's checklist item of the same text (the ids the
     * cloud keys questions by), or a positional one.
     */
    val agenda: List<LiveSuggest.AgendaEntry>
        get() {
            agendaAll?.let { return it }
            val todos = draft?.todos.orEmpty()
            return agendaOpen.mapIndexed { i, text ->
                val key = text.trim()
                val id = todos.firstOrNull { it.text.trim() == key }?.id ?: "agenda-$i"
                LiveSuggest.AgendaEntry(id = id, text = text, done = false)
            }
        }
}

/**
 * The live-suggestion engine for one meeting — the desktop's
 * `liveSuggestRun.ts`, iOS `LiveSuggestEngine`. Call [tick] once a second
 * while the meeting screen is up; it reads the transcript, decides whether to
 * ask Parley Cloud ([LiveSuggest.nextTrigger]), sends the request in [scope],
 * and puts the answer on screen unless the conversation has moved past it by
 * the time it lands. Cards leave on their own ([LiveSuggest.cardExpired]).
 *
 * Mirrors the desktop: one request at a time; a 6 s timeout after which the
 * answer is dropped without backing off; after a failure, quiet for a while by
 * status ([LiveSuggest.backoffMs], wall clock); while the opening agenda is on
 * screen, no request; pausing or stopping drops the request in flight and
 * forgets the trigger's memory (the desktop tears its engine down when the
 * meeting stops recording), but keeps the card and the log.
 *
 * Not thread-safe, like iOS's `@MainActor` class: [tick], [reset] and [scope]
 * must all be on one thread (the main thread in the app).
 *
 * @param send posts one request body (`CloudClient.liveSuggest`) and returns
 *   the raw answer; an [HttpStatusFailure] it throws sets the backoff by status.
 * @param wallClock wall time in ms, for the backoff (the desktop's `Date.now()`).
 */
class LiveSuggestEngine(
    private val send: suspend (String) -> String,
    private val scope: CoroutineScope,
    private val wallClock: () -> Long = System::currentTimeMillis,
    private val requestTimeoutMs: Long = LiveSuggest.REQUEST_TIMEOUT_MS,
) {
    private val _current = MutableStateFlow<LiveSuggestCard?>(null)

    /** The suggestion on screen now: a turn's line, or a lull's first direction (all of them are in [currentItems]). */
    val current: StateFlow<LiveSuggestCard?> = _current.asStateFlow()

    private val _currentItems = MutableStateFlow<List<LiveSuggestCard>>(emptyList())

    /** Every line of the card on screen: one after a turn, up to three in a lull. Empty when there is none. */
    val currentItems: StateFlow<List<LiveSuggestCard>> = _currentItems.asStateFlow()

    private val _log = MutableStateFlow<List<LiveSuggestCard>>(emptyList())

    /**
     * Every suggestion shown this meeting, oldest first (includes the current
     * ones): the cloud's cooldown input, and the 教練 list.
     */
    val log: StateFlow<List<LiveSuggestCard>> = _log.asStateFlow()

    private val _openingAgenda = MutableStateFlow<List<String>>(emptyList())

    /**
     * The opening agenda card's items (texts); empty once it is gone. Frozen
     * while not recording (paused: the meeting clock stands still too).
     */
    val openingAgenda: StateFlow<List<String>> = _openingAgenda.asStateFlow()

    /** The card on screen, as the expiry rule reads it. */
    private var shown: LiveSuggest.ShownCard? = null

    private class InFlight(val seq: Int, val job: Job)

    private var inFlight: InFlight? = null
    private var seq = 0
    private var lastRequestAtMs: Long? = null
    private var lastTurnEndMs = 0L
    private var lastLullEndMs = 0L
    private var stalledEndMs = 0L
    private var quietUntil = 0L

    /** Recording on the last tick: a pause/stop forgets the trigger's memory once. */
    private var active = false

    /** The last tick's input and the wall time it came, for an answer that lands between ticks. */
    private var latest: LiveSuggestInput? = null
    private var latestWall = 0L

    /** Is a request out? (For tests.) */
    val isRequestInFlight: Boolean get() = inFlight != null

    /** A new meeting: drop the request in flight, forget everything. */
    fun reset() {
        dropInFlight()
        forgetTrigger()
        active = false
        latest = null
        shown = null
        _current.value = null
        _currentItems.value = emptyList()
        _log.value = emptyList()
        _openingAgenda.value = emptyList()
    }

    /**
     * The screenshot demo's coach tab: a made-up meeting's cards, as if shown,
     * with the last [currentCount] of them on screen now. Not for real use.
     */
    fun showForDemo(log: List<LiveSuggestCard>, currentCount: Int, openingAgenda: List<String> = emptyList()) {
        reset()
        _log.value = log
        _currentItems.value = log.takeLast(currentCount)
        _current.value = _currentItems.value.firstOrNull()
        _openingAgenda.value = openingAgenda
    }

    fun tick(input: LiveSuggestInput) {
        val wall = wallClock()
        latest = input
        latestWall = wall
        if (!input.recording) {
            if (active) {
                dropInFlight()
                forgetTrigger()
                active = false
            }
            return
        }
        active = true
        val nowMs = input.nowMs
        // The finals as turns (filter, map and sort over the whole transcript)
        // are built only once a rule below actually reads them. This runs every
        // second for the length of the meeting, and most ticks end at one of the
        // cheap checks first: no card on screen, no opening agenda, no draft,
        // a back-off, a request already out, someone mid-sentence.
        val turns by lazy(LazyThreadSafetyMode.NONE) { LiveSuggest.finalTurns(input.segments) }
        shown?.let { card -> if (LiveSuggest.cardExpired(card, nowMs, turns)) clearCard() }
        // The opening comes first: while the agenda's first items are held on
        // screen, no suggestion competes with them.
        val agenda = input.agenda
        val opening = if (LiveSuggest.openingPossible(agenda, elapsedMs = nowMs, running = true)) {
            LiveSuggest.openingAgenda(agenda, turns, elapsedMs = nowMs, running = true)
        } else {
            emptyList()
        }
        val openingTexts = opening.map { it.text }
        if (openingTexts != _openingAgenda.value) _openingAgenda.value = openingTexts
        if (opening.isNotEmpty()) return
        val draft = input.draft ?: return
        if (wall < quietUntil) return
        // [LiveSuggest.nextTrigger] never fires while a request is out or
        // someone is mid-sentence; checked here too so neither case builds the
        // turns just to be told no.
        if (inFlight != null) return
        val pending = LiveSuggest.speechPending(input.segments)
        if (pending) return
        val mode = LiveSuggest.nextTrigger(
            LiveSuggest.TriggerFacts(
                nowMs = nowMs,
                turns = LiveSuggest.turnsForTrigger(turns),
                pending = pending,
                inFlight = inFlight != null,
                lastRequestAtMs = lastRequestAtMs,
                lastTurnEndMs = lastTurnEndMs,
                lastLullEndMs = lastLullEndMs,
                stalledEndMs = stalledEndMs,
            ),
        ) ?: return
        val lastEnd = turns.lastOrNull()?.endMs ?: 0L
        lastRequestAtMs = nowMs
        // Both marks move: a line answered as a turn is not then asked about
        // again as a lull, and a lull is asked about once.
        lastTurnEndMs = lastEnd
        if (mode == LiveSuggest.Mode.LULL) lastLullEndMs = lastEnd
        ask(mode, sent = turns, nowMs = nowMs, input = input, agenda = agenda, draft = draft)
    }

    // ── request ──────────────────────────────────────────────────────────────

    private fun ask(
        mode: LiveSuggest.Mode,
        sent: List<LiveSuggest.Turn>,
        nowMs: Long,
        input: LiveSuggestInput,
        agenda: List<LiveSuggest.AgendaEntry>,
        draft: CloudMeetingDraft,
    ) {
        val body = LiveSuggest.buildRequest(
            mode = mode,
            brief = LiveSuggest.RequestBrief(
                language = input.language,
                context = LiveSuggest.meetingBriefText(draft),
                agenda = agenda,
                playbook = draft.playbook,
            ),
            turns = sent,
            shown = _log.value,
            nowMs = nowMs,
        ).encoded()
        seq += 1
        val mySeq = seq
        val send = send
        val timeout = requestTimeoutMs
        // Lazy, so [inFlight] is in place before the request can land (a test
        // dispatcher, or an immediate one, could otherwise run it first).
        val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            val outcome: Result<String>? = try {
                withTimeout(timeout) { Result.success(send(body)) }
            } catch (e: TimeoutCancellationException) {
                null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                Result.failure(e)
            }
            if (outcome == null) timedOut(mySeq) else finish(mySeq, mode, sent, outcome)
        }
        inFlight = InFlight(mySeq, job)
        job.start()
    }

    /**
     * The request took too long: its answer is not worth showing. Like the
     * desktop's abort, this is not a failure — no backoff.
     */
    private fun timedOut(mySeq: Int) {
        if (inFlight?.seq != mySeq) return
        inFlight = null
    }

    private fun finish(mySeq: Int, mode: LiveSuggest.Mode, sent: List<LiveSuggest.Turn>, outcome: Result<String>) {
        // Timed out, reset, paused or stopped since: drop it.
        val flight = inFlight ?: return
        if (flight.seq != mySeq) return
        inFlight = null
        val text = outcome.getOrElse { error ->
            if (isAbort(error)) return
            quietUntil = wallClock() + LiveSuggest.backoffMs((error as? HttpStatusFailure)?.httpStatus)
            return
        }
        // The desktop's `res.json()` throwing lands in its catch: a failure
        // without a status.
        val json = LiveSuggest.json(text)
        if (json == null) {
            quietUntil = wallClock() + LiveSuggest.backoffMs(null)
            return
        }
        val items = LiveSuggest.parseSuggestions(mode, json)
        val now = latest ?: return
        if (!now.recording) return
        val turns = LiveSuggest.finalTurns(now.segments)
        if (!LiveSuggest.stillCurrent(mode, LiveSuggest.turnsForTrigger(sent), LiveSuggest.turnsForTrigger(turns))) {
            return
        }
        if (items.isEmpty()) {
            // Nothing to say, and the topic has run dry: offer directions soon.
            if (mode == LiveSuggest.Mode.TURN && LiveSuggest.parseStalled(json)) {
                stalledEndMs = sent.lastOrNull()?.endMs ?: 0L
            }
            return
        }
        // The meeting clock now: the last tick's, moved on by the wall time
        // since (an answer lands between ticks).
        val atMs = now.nowMs + maxOf(0L, wallClock() - latestWall)
        show(LiveSuggest.ShownCard(mode, items, atMs, finalsAtShow = turns.size))
    }

    /**
     * Not a failure, so no backoff: the request was cancelled, or the HTTP
     * client's own timeout ran out first (iOS: `URLError.cancelled` /
     * `.timedOut`; OkHttp: an `InterruptedIOException`, which
     * `SocketTimeoutException` is).
     */
    private fun isAbort(error: Throwable): Boolean =
        error is CancellationException || error is InterruptedIOException

    // ── state ────────────────────────────────────────────────────────────────

    private fun show(card: LiveSuggest.ShownCard) {
        shown = card
        val cards = card.items.map { LiveSuggestCard(it.key, it.kind, it.text, card.mode, card.atMs) }
        _currentItems.value = cards
        _current.value = cards.firstOrNull()
        _log.value = _log.value + cards
    }

    private fun clearCard() {
        shown = null
        _current.value = null
        _currentItems.value = emptyList()
    }

    private fun dropInFlight() {
        inFlight?.job?.cancel()
        inFlight = null
    }

    private fun forgetTrigger() {
        lastRequestAtMs = null
        lastTurnEndMs = 0L
        lastLullEndMs = 0L
        stalledEndMs = 0L
        quietUntil = 0L
    }
}
