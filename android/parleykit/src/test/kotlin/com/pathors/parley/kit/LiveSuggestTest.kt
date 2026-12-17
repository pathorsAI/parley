package com.pathors.parley.kit

import com.pathors.parley.kit.LiveSuggest.AgendaEntry
import com.pathors.parley.kit.LiveSuggest.Mode
import com.pathors.parley.kit.LiveSuggest.Turn
import com.pathors.parley.kit.LiveSuggest.Who
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val OBJECTION = "too expensive"
private const val REPLY = "show ROI"

/**
 * The desktop's own cases (`src/lib/meeting/liveSuggest.test.ts`,
 * `openingAgenda.test.ts`), ported from iOS `LiveSuggestTests.swift`, plus the
 * playbook / draft decode and the brief text.
 */
class LiveSuggestTest {
    private val L = LiveSuggest

    private fun turn(who: Who, text: String, endMs: Long) = Turn(who, text, endMs)

    private fun facts(
        nowMs: Long = 60_000,
        turns: List<Turn>? = null,
        pending: Boolean = false,
        inFlight: Boolean = false,
        lastRequestAtMs: Long? = null,
        lastTurnEndMs: Long = 0,
        lastLullEndMs: Long = 0,
    ) = LiveSuggest.TriggerFacts(
        nowMs = nowMs,
        turns = turns ?: listOf(turn(Who.ME, "你好", 50_000), turn(Who.THEM, "我們晚上有三成電話沒人接", 58_000)),
        pending = pending,
        inFlight = inFlight,
        lastRequestAtMs = lastRequestAtMs,
        lastTurnEndMs = lastTurnEndMs,
        lastLullEndMs = lastLullEndMs,
    )

    // ── nextTrigger ──────────────────────────────────────────────────────────

    @Test
    fun `asks once the other side's line has settled`() {
        assertNull(L.nextTrigger(facts(nowMs = 58_000 + L.TURN_SETTLE_MS - 1)))
        assertEquals(Mode.TURN, L.nextTrigger(facts(nowMs = 58_000 + L.TURN_SETTLE_MS)))
    }

    @Test
    fun `asks once per line`() {
        assertNull(L.nextTrigger(facts(lastTurnEndMs = 58_000)))
    }

    @Test
    fun `does not answer the user's own line`() {
        val turns = listOf(turn(Who.THEM, "嗯", 50_000), turn(Who.ME, "我們的方案是…", 58_000))
        assertNull(L.nextTrigger(facts(turns = turns)))
    }

    @Test
    fun `waits while mid-sentence, in flight, or recently asked`() {
        assertNull(L.nextTrigger(facts(pending = true)))
        assertNull(L.nextTrigger(facts(inFlight = true)))
        assertNull(L.nextTrigger(facts(lastRequestAtMs = 60_000 - L.MIN_REQUEST_GAP_MS + 1)))
        assertEquals(Mode.TURN, L.nextTrigger(facts(lastRequestAtMs = 60_000 - L.MIN_REQUEST_GAP_MS)))
    }

    @Test
    fun `a long silence is a lull, once`() {
        val nowMs = 58_000 + L.LULL_MS
        assertEquals(Mode.LULL, L.nextTrigger(facts(nowMs = nowMs, lastTurnEndMs = 58_000)))
        assertNull(L.nextTrigger(facts(nowMs = nowMs, lastTurnEndMs = 58_000, lastLullEndMs = 58_000)))
    }

    @Test
    fun `an unasked turn past the lull mark is a lull`() {
        assertEquals(Mode.LULL, L.nextTrigger(facts(nowMs = 58_000 + L.LULL_MS)))
    }

    @Test
    fun `offers directions early after a stalled line`() {
        fun f(nowMs: Long, turns: List<Turn>? = null, lastLullEndMs: Long = 0) = facts(
            nowMs = nowMs,
            turns = turns,
            lastRequestAtMs = 59_200,
            lastTurnEndMs = 58_000,
            lastLullEndMs = lastLullEndMs,
        ).copy(stalledEndMs = 58_000)
        assertNull(L.nextTrigger(f(nowMs = 58_000 + L.STALLED_LULL_MS - 1)))
        assertEquals(Mode.LULL, L.nextTrigger(f(nowMs = 59_200 + L.STALLED_LULL_MS)))
        assertNull(L.nextTrigger(f(nowMs = 63_000, lastLullEndMs = 58_000)))
        val turns = listOf(
            turn(Who.ME, "你好", 50_000),
            turn(Who.THEM, "我們晚上有三成電話沒人接", 58_000),
            turn(Who.ME, "好", 60_000),
        )
        assertNull(L.nextTrigger(f(nowMs = 63_500, turns = turns)))
    }

    @Test
    fun `needs a conversation before it can lull`() {
        assertNull(L.nextTrigger(facts(nowMs = 100_000, turns = listOf(turn(Who.THEM, "喂？", 50_000)))))
        assertNull(L.nextTrigger(facts(turns = emptyList())))
    }

    // ── stillCurrent ─────────────────────────────────────────────────────────

    @Test
    fun `drops a turn answer once the other side has said more`() {
        val sent = listOf(turn(Who.THEM, "預算用完了", 10_000))
        assertTrue(L.stillCurrent(Mode.TURN, sent, sent))
        assertTrue(L.stillCurrent(Mode.TURN, sent, sent + turn(Who.ME, "了解", 12_000)))
        assertFalse(L.stillCurrent(Mode.TURN, sent, sent + turn(Who.THEM, "而且老闆不在", 12_000)))
    }

    @Test
    fun `drops a lull answer once anyone speaks`() {
        val sent = listOf(turn(Who.THEM, "預算用完了", 10_000))
        assertFalse(L.stillCurrent(Mode.LULL, sent, sent + turn(Who.ME, "那我們…", 20_000)))
    }

    // ── cardExpired ──────────────────────────────────────────────────────────

    private val line = LiveSuggest.ShownCard(
        mode = Mode.TURN,
        items = listOf(LiveSuggest.Suggestion("q:1", "question", "晚上沒接到的電話一個月大概多少通？", confidence = 0.8)),
        atMs = 10_000,
        finalsAtShow = 2,
    )
    private val before = listOf(turn(Who.ME, "a", 1), turn(Who.THEM, "b", 2))

    @Test
    fun `a card goes after its time on screen`() {
        assertFalse(L.cardExpired(line, 10_000 + L.CARD_TTL_MS - 1, before))
        assertTrue(L.cardExpired(line, 10_000 + L.CARD_TTL_MS, before))
    }

    @Test
    fun `a card goes once the conversation moved two lines on`() {
        assertFalse(L.cardExpired(line, 12_000, before + turn(Who.THEM, "c", 11_000)))
        assertTrue(L.cardExpired(line, 12_000, before + turn(Who.THEM, "c", 11_000) + turn(Who.THEM, "d", 11_500)))
    }

    @Test
    fun `a card goes once the user has said it in their own words`() {
        val said = turn(Who.ME, "對，想請問一下，晚上沒接到的電話，一個月大概有多少通？", 11_000)
        assertTrue(L.cardExpired(line, 12_000, before + said))
        assertFalse(L.cardExpired(line, 12_000, before + turn(Who.ME, "好的我了解", 11_000)))
    }

    @Test
    fun `lull directions go when anyone speaks`() {
        val lull = line.copy(mode = Mode.LULL)
        assertTrue(L.cardExpired(lull, 12_000, before + turn(Who.ME, "好", 11_000)))
    }

    // ── transcript facts ─────────────────────────────────────────────────────

    private var segId = 0

    private fun seg(source: String = "them", text: String = "x", final: Boolean = true, endMs: Long = 0) =
        TranscriptSegment(
            id = "s-${segId++}",
            source = source,
            speaker = 0,
            text = text,
            isFinal = final,
            startMs = 0,
            endMs = endMs,
        )

    @Test
    fun `final turns in time order, a mixed stream counting as the other side`() {
        val turns = L.finalTurns(
            listOf(
                seg("mix", "後", endMs = 3),
                seg("me", "先", endMs = 1),
                seg("them", "  ", endMs = 2),
                seg("them", "未完", final = false, endMs = 4),
            ),
        )
        assertEquals(listOf(turn(Who.ME, "先", 1), turn(Who.THEM, "後", 3)), turns)
    }

    @Test
    fun `who said`() {
        assertEquals(Who.ME, L.whoSaid("me"))
        assertEquals(Who.THEM, L.whoSaid("mix"))
        assertEquals(Who.THEM, L.whoSaid("them"))
    }

    @Test
    fun `sees speech still being transcribed`() {
        assertTrue(L.speechPending(listOf(seg(final = false, text = "我想"))))
        assertFalse(L.speechPending(listOf(seg(final = false, text = " "), seg())))
    }

    // ── buildRequest / parseSuggestions ──────────────────────────────────────

    @Test
    fun `the request sends the tail, the open agenda and recent suggestions`() {
        val turns = (0 until 20).map { i -> turn(if (i % 2 == 1) Who.THEM else Who.ME, "line $i", i * 1000L) }
        val req = L.buildRequest(
            mode = Mode.TURN,
            brief = LiveSuggest.RequestBrief(
                language = "zh-TW",
                context = "c".repeat(7000),
                agenda = listOf(AgendaEntry("a1", "預算"), AgendaEntry("a2", "時程", done = true)),
                playbook = MeetingPlaybook(),
            ),
            turns = turns,
            shown = listOf(LiveSuggestCard("q:1", "question", "t", Mode.TURN, 5)),
            nowMs = 20_000,
        )
        assertEquals(16, req.transcript.size)
        assertEquals("line 4", req.transcript[0].text)
        assertEquals(listOf("預算"), req.agenda)
        assertEquals(listOf(LiveSuggest.RequestItem("a1", "預算")), req.playbook.questions)
        assertEquals(6000, req.context.length)
        assertEquals(listOf(LiveSuggest.Shown("q:1", "t", 5)), req.shown)
        assertEquals(20_000L, req.nowMs)
        assertEquals("zh-TW", req.language)
        assertEquals(
            "en",
            L.buildRequest(Mode.LULL, LiveSuggest.RequestBrief("en", "", emptyList(), MeetingPlaybook()), emptyList(), emptyList(), 0).language,
        )

        // The wire shape.
        val json = L.json(req.encoded()) as JsonObject
        assertEquals("turn", json["mode"]!!.jsonPrimitive.content)
        val first = (json["transcript"] as JsonArray)[0] as JsonObject
        assertEquals("me", first["who"]!!.jsonPrimitive.content)
        assertEquals(4000L, first["endMs"]!!.jsonPrimitive.long)
        val pb = json["playbook"] as JsonObject
        assertNotNull(pb["questions"])
        assertNotNull(pb["branches"])
        assertNotNull(pb["topics"])
    }

    @Test
    fun `a branch goes out under the wire's when`() {
        val playbook = MeetingPlaybook(branches = listOf(MeetingPlaybook.Branch("b1", OBJECTION, REPLY)))
        val req = L.buildRequest(Mode.TURN, LiveSuggest.RequestBrief("en", "", emptyList(), playbook), emptyList(), emptyList(), 0)
        val pb = (L.json(req.encoded()) as JsonObject)["playbook"] as JsonObject
        val branch = (pb["branches"] as JsonArray)[0] as JsonObject
        assertEquals(OBJECTION, branch["when"]!!.jsonPrimitive.content)
        assertEquals(REPLY, branch["then"]!!.jsonPrimitive.content)
    }

    @Test
    fun `keeps well-formed suggestions, one for a turn, three for a lull`() {
        val body = L.json(
            """
            {"suggestions":[
              {"key":"t:1","kind":"topic","text":" 訂房系統 ","source":null,"confidence":0.4},
              {"key":"t:2","kind":"topic","text":"夜班","confidence":0.3},
              {"key":"x","kind":"weird","text":"drop"},
              {"key":"t:3","kind":"topic","text":""},
              {"key":"t:4","kind":"topic","text":"經驗","source":"  "},
              {"key":"t:5","kind":"topic","text":"第四個"}
            ]}
            """.trimIndent(),
        )
        assertEquals(listOf("訂房系統", "夜班", "經驗"), L.parseSuggestions(Mode.LULL, body).map { it.text })
        assertEquals(listOf(null, null, null), L.parseSuggestions(Mode.LULL, body).map { it.source })
        assertEquals(0.4, L.parseSuggestions(Mode.LULL, body).first().confidence, 0.0)
        assertEquals(1, L.parseSuggestions(Mode.TURN, body).size)
        assertEquals(emptyList<LiveSuggest.Suggestion>(), L.parseSuggestions(Mode.TURN, L.json("""{"suggestions":[],"abstained":"none"}""")))
        assertEquals(emptyList<LiveSuggest.Suggestion>(), L.parseSuggestions(Mode.TURN, null))
        assertEquals(emptyList<LiveSuggest.Suggestion>(), L.parseSuggestions(Mode.TURN, L.json("null")))
        assertTrue(L.parseStalled(L.json("""{"suggestions":[],"stalled":true}""")))
        assertFalse(L.parseStalled(L.json("""{"suggestions":[]}""")))
        assertFalse(L.parseStalled(L.json("""{"stalled":1}""")))
        assertNull(L.json("not json"))
    }

    // ── containment ──────────────────────────────────────────────────────────

    @Test
    fun containment() {
        assertTrue(L.containment("預算可以先從小規模 POC 開始", "那預算的話我們可以先從小規模的 POC 開始做") > 0.6)
        assertTrue(L.containment("預算可以先從小規模 POC 開始", "今天天氣不錯") < 0.1)
        assertEquals(1.0, L.containment("What does your night shift look like?", "so what does your night shift look like"), 0.0)
        assertEquals(0.0, L.containment("", "anything"), 0.0)
    }

    // ── turnsForTrigger ──────────────────────────────────────────────────────

    @Test
    fun `leaves a meeting where the other side is heard as it is`() {
        val turns = listOf(turn(Who.ME, "a", 1), turn(Who.THEM, "b", 2))
        assertEquals(turns, L.turnsForTrigger(turns))
    }

    @Test
    fun `reads every line as theirs when only the user's track has spoken`() {
        val turns = listOf(turn(Who.ME, "喂？聽得到嗎", 1_000), turn(Who.ME, "我是慎康黃心慧", 5_000))
        val read = L.turnsForTrigger(turns)
        assertEquals(listOf(Who.THEM, Who.THEM), read.map { it.who })
        assertEquals(Mode.TURN, L.nextTrigger(facts(nowMs = 5_000 + L.TURN_SETTLE_MS, turns = read)))
    }

    // ── shownGroups ──────────────────────────────────────────────────────────

    @Test
    fun `rebuilds the cards from the log, oldest first`() {
        fun at(key: String, atMs: Long, mode: Mode) = LiveSuggestCard(key, "question", key, mode, atMs)
        val groups = L.shownGroups(
            listOf(at("a", 1000, Mode.TURN), at("b", 5000, Mode.LULL), at("c", 5000, Mode.LULL), at("d", 9000, Mode.TURN)),
        )
        assertEquals(listOf(Mode.TURN, Mode.LULL, Mode.TURN), groups.map { it.mode })
        assertEquals(listOf(1000L, 5000L, 9000L), groups.map { it.atMs })
        assertEquals(listOf(listOf("a"), listOf("b", "c"), listOf("d")), groups.map { g -> g.items.map { it.id } })
        assertEquals(emptyList<LiveSuggest.ShownGroup>(), L.shownGroups(emptyList()))
    }

    // ── openingAgenda ────────────────────────────────────────────────────────

    private val smallTalk = "上次說要去北海道，後來去了嗎？"
    private val openingLine = "謝謝今天撥空，我們大概三十分鐘，想先聊導入進度再看報價，這樣可以嗎？"
    private val agenda = listOf(
        AgendaEntry("a", smallTalk),
        AgendaEntry("b", openingLine),
        AgendaEntry("c", "確認導入進度"),
        AgendaEntry("d", "看報價"),
    )

    private fun shown(
        todos: List<AgendaEntry> = agenda,
        turns: List<Turn> = emptyList(),
        elapsedMs: Long = 0,
        running: Boolean = true,
    ): List<String> = L.openingAgenda(todos, turns, elapsedMs, running).map { it.id }

    private fun me(text: String) = turn(Who.ME, text, 1000)

    @Test
    fun `the opening holds the first two items from the start`() {
        assertEquals(listOf("a", "b"), shown())
    }

    @Test
    fun `the opening moves the next item up when one is said or ticked`() {
        assertEquals(listOf("b", "c"), shown(turns = listOf(me("欸你上次說要去北海道，後來有去嗎"))))
        assertEquals(listOf("b", "c"), shown(todos = listOf(AgendaEntry("a", smallTalk, done = true)) + agenda.drop(1)))
    }

    @Test
    fun `the opening is over once two items are dealt with, or five minutes in`() {
        assertEquals(emptyList<String>(), shown(turns = listOf(me(smallTalk), me(openingLine))))
        assertEquals(emptyList<String>(), shown(elapsedMs = L.OPENING_MAX_MS))
    }

    @Test
    fun `only the user's lines count, unless nobody is marked as the user`() {
        assertEquals(listOf("a", "b"), shown(turns = listOf(me("你好"), turn(Who.THEM, smallTalk, 2000))))
        assertEquals(listOf("b", "c"), shown(turns = listOf(turn(Who.THEM, smallTalk, 2000))))
    }

    @Test
    fun `the opening shows nothing without an agenda or when not running`() {
        assertEquals(emptyList<String>(), shown(todos = emptyList()))
        assertEquals(emptyList<String>(), shown(todos = listOf(AgendaEntry("x", "  "))))
        assertEquals(emptyList<String>(), shown(running = false))
    }

    @Test
    fun `a one-item agenda shows that item until it is dealt with`() {
        assertEquals(listOf("a"), shown(todos = listOf(AgendaEntry("a", smallTalk))))
        assertEquals(emptyList<String>(), shown(todos = listOf(AgendaEntry("a", smallTalk, done = true))))
    }

    /**
     * The engine asks [LiveSuggest.openingPossible] before building the turns;
     * wherever it says no, the opening must indeed be empty whatever was said.
     */
    @Test
    fun `the opening is impossible exactly where it is always empty`() {
        val said = listOf(me("你好"))
        for (todos in listOf(agenda, emptyList(), listOf(AgendaEntry("x", "  ")))) {
            for (elapsed in listOf(0L, L.OPENING_MAX_MS - 1, L.OPENING_MAX_MS)) {
                for (running in listOf(true, false)) {
                    if (!L.openingPossible(todos, elapsed, running)) {
                        assertEquals(emptyList<String>(), shown(todos, said, elapsed, running))
                    }
                }
            }
        }
        assertEquals(true, L.openingPossible(agenda, 0, running = true))
        assertEquals(false, L.openingPossible(emptyList(), 0, running = true))
        assertEquals(false, L.openingPossible(agenda, L.OPENING_MAX_MS, running = true))
        assertEquals(false, L.openingPossible(agenda, 0, running = false))
    }

    // ── brief text ───────────────────────────────────────────────────────────

    @Test
    fun `meeting brief text`() {
        assertEquals("", L.meetingBriefText("  ", null, " ", null))
        assertEquals("ctx", L.meetingBriefText(" ctx ", null, null, null))
        assertEquals(
            "ctx\n\nMy negotiation setup —\nMy BATNA (best alternative if no deal): walk\nMy bottom line / walk-away point: 90k",
            L.meetingBriefText("ctx", "walk", null, "90k"),
        )
        assertEquals(
            "My negotiation setup —\nMy target (what I'm aiming for): 100k",
            L.meetingBriefText("", null, "100k", null),
        )
    }

    // ── draft decode ─────────────────────────────────────────────────────────

    @Test
    fun `a draft reads the playbook and the negotiation fields tolerantly`() {
        val json = """
            {"drafts":[
              {"id":"d1","title":"t","meetingBatna":"walk","meetingTarget":"100k","meetingFloor":7,
               "playbook":{"topics":[{"id":"t1","text":"  Budget  "},{"text":""},{"text":"Hiring"},"junk"],
                           "branches":[{"id":"b1","when":"too expensive","then":"show ROI"},{"when":"x"}],
                           "questions":[{"id":"q","text":"legacy"}]}},
              {"id":"d2","playbook":"nope"},
              {"id":"d3","playbook":{"branches":"x"}}
            ]}
        """.trimIndent()
        val drafts = MeetingDraftJson.parseList(json)!!
        assertEquals(listOf("d1", "d2", "d3"), drafts.map { it.id })
        val d1 = drafts[0]
        assertEquals("walk", d1.meetingBatna)
        assertEquals("100k", d1.meetingTarget)
        assertNull(d1.meetingFloor)
        assertEquals(listOf("Budget", "Hiring"), d1.playbook.topics.map { it.text })
        assertEquals("t1", d1.playbook.topics.first().id)
        assertTrue(d1.playbook.topics[1].id.isNotEmpty())
        assertEquals(listOf(MeetingPlaybook.Branch("b1", OBJECTION, REPLY)), d1.playbook.branches)
        assertFalse(d1.playbook.isEmpty)
        assertTrue(drafts[1].playbook.isEmpty)
        assertNull(drafts[1].meetingBatna)
        assertTrue(drafts[2].playbook.isEmpty)
    }

    @Test
    fun `the playbook caps its items and text`() {
        val topics = (0 until 40).joinToString(",") { """{"id":"t$it","text":"${"a".repeat(400)}"}""" }
        val pb = MeetingPlaybook.parse(L.json("""{"topics":[$topics]}"""))
        assertEquals(MeetingPlaybook.MAX_ITEMS, pb.topics.size)
        assertEquals(MeetingPlaybook.MAX_TEXT, pb.topics[0].text.length)
        assertTrue(pb.branches.isEmpty())
    }

    @Test
    fun `backoff by status`() {
        assertEquals(300_000L, L.backoffMs(503))
        assertEquals(600_000L, L.backoffMs(402))
        assertEquals(30_000L, L.backoffMs(429))
        assertEquals(15_000L, L.backoffMs(500))
        assertEquals(15_000L, L.backoffMs(null))
    }
}
