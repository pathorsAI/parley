package com.pathors.parley.kit

import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.addJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val NO_SUGGESTIONS = """{"suggestions":[]}"""

/**
 * [LiveSuggestEngine] driven tick by tick with a fake `send` and a fake wall
 * clock: the desktop's `liveSuggestRun.ts` behaviour, ported from iOS
 * `LiveSuggestEngineTests.swift`. Requests run on the test scheduler, so
 * `runCurrent()` lands an answer without moving virtual time (and so without
 * tripping the request timeout).
 */
class LiveSuggestEngineTest {

    private class HttpFailure(override val httpStatus: Int) : IOException("http $httpStatus"), HttpStatusFailure {
        override val retryAfterMs: Long? = null
    }

    /** A scripted cloud: records each body, answers with [respond], and can hold an answer until released. */
    private class FakeCloud {
        val bodies = mutableListOf<JsonObject>()
        var respond: (Int) -> String = { NO_SUGGESTIONS }
        private var gate: CompletableDeferred<Unit>? = null

        val modes: List<String> get() = bodies.map { it["mode"]!!.jsonPrimitive.content }

        fun hold() {
            gate = CompletableDeferred()
        }

        fun release() {
            gate?.complete(Unit)
            gate = null
        }

        suspend fun send(body: String): String {
            bodies += LiveSuggest.json(body) as JsonObject
            val index = bodies.size - 1
            gate?.await()
            return respond(index)
        }
    }

    private class Wall {
        var ms = 1_000_000L
    }

    private val cloud = FakeCloud()
    private val wall = Wall()

    private fun engine(scope: CoroutineScope, timeoutMs: Long = 5_000) =
        LiveSuggestEngine(send = { cloud.send(it) }, scope = scope, wallClock = { wall.ms }, requestTimeoutMs = timeoutMs)

    private val draft = CloudMeetingDraft(
        id = "d",
        title = "Demo",
        meetingContext = "Selling a voice agent",
        meetingBatna = "walk",
        playbook = MeetingPlaybook(topics = listOf(MeetingPlaybook.Topic("t1", "Night shift"))),
    )

    private fun seg(source: String, text: String, endMs: Long, final: Boolean = true) = TranscriptSegment(
        id = "$source-$endMs",
        source = source,
        speaker = 0,
        text = text,
        isFinal = final,
        startMs = if (endMs > 1000) endMs - 1000 else 0,
        endMs = endMs,
    )

    /** The desktop tests' conversation: the user greets, the other side says a line. */
    private val talk = listOf(seg("me", "你好", 50_000), seg("them", "我們晚上有三成電話沒人接", 58_000))

    private fun input(
        segments: List<TranscriptSegment>,
        at: Long,
        recording: Boolean = true,
        draft: CloudMeetingDraft? = this.draft,
        agendaAll: List<LiveSuggest.AgendaEntry>? = null,
    ) = LiveSuggestInput(
        segments = segments,
        nowMs = at,
        recording = recording,
        draft = draft,
        agendaAll = agendaAll,
        language = "zh-TW",
    )

    private fun answer(items: List<Triple<String, String, String>>, stalled: Boolean = false): String =
        buildJsonObject {
            put(
                "suggestions",
                buildJsonArray {
                    items.forEach { (key, kind, text) ->
                        addJsonObject {
                            put("key", key)
                            put("kind", kind)
                            put("text", text)
                        }
                    }
                },
            )
            if (stalled) put("stalled", true)
        }.toString()

    /** Land whatever request is out. */
    private fun TestScope.settle() = runCurrent()

    // ── cases ────────────────────────────────────────────────────────────────

    @Test
    fun `a turn fires after the line settles and shows the answer`() = runTest {
        val engine = engine(backgroundScope)
        val ans = answer(listOf(Triple("q:1", "question", "晚上沒接到的電話一個月大概多少通？")))
        cloud.respond = { ans }
        engine.tick(input(talk, at = 58_000 + LiveSuggest.TURN_SETTLE_MS - 1))
        settle()
        assertTrue(cloud.bodies.isEmpty())
        assertFalse(engine.isRequestInFlight)
        engine.tick(input(talk, at = 59_200))
        settle()
        assertEquals(listOf("turn"), cloud.modes)
        val body = cloud.bodies.first()
        assertEquals("zh-TW", body["language"]!!.jsonPrimitive.content)
        assertEquals(
            "Selling a voice agent\n\nMy negotiation setup —\nMy BATNA (best alternative if no deal): walk",
            body["context"]!!.jsonPrimitive.content,
        )
        val topics = body["playbook"]!!.jsonObject["topics"]!!.jsonArray
        assertEquals("Night shift", topics[0].jsonObject["text"]!!.jsonPrimitive.content)
        assertEquals(2, (body["transcript"] as JsonArray).size)
        assertEquals(59_200, body["nowMs"]!!.jsonPrimitive.int)

        val card = engine.current.value
        assertNotNull(card)
        assertEquals("q:1", card!!.id)
        assertEquals("question", card.kind)
        assertEquals(LiveSuggest.Mode.TURN, card.mode)
        assertEquals(59_200L, card.atMs)
        assertEquals(listOf(card), engine.currentItems.value)
        assertEquals(listOf(card), engine.log.value)

        // Asked once per line: later ticks on the same line do not ask again
        // as a turn, and the lull that comes at 66 s waits out the 8 s gap.
        engine.tick(input(talk, at = 62_000))
        engine.tick(input(talk, at = 66_000))
        settle()
        assertEquals(listOf("turn"), cloud.modes)
    }

    @Test
    fun `a lull after eight seconds of quiet when the user spoke last`() = runTest {
        val engine = engine(backgroundScope)
        val lull = answer(
            listOf(
                Triple("t:1", "topic", "夜班"),
                Triple("t:2", "topic", "訂房"),
                Triple("t:3", "topic", "經驗"),
                Triple("t:4", "topic", "x"),
            ),
        )
        cloud.respond = { lull }
        val segs = listOf(seg("them", "嗯", 50_000), seg("me", "我們的方案是…", 58_000))
        engine.tick(input(segs, at = 59_200))
        engine.tick(input(segs, at = 58_000 + LiveSuggest.LULL_MS - 1))
        settle()
        assertTrue(cloud.bodies.isEmpty())
        engine.tick(input(segs, at = 58_000 + LiveSuggest.LULL_MS))
        settle()
        assertEquals(listOf("lull"), cloud.modes)
        assertEquals(listOf("t:1", "t:2", "t:3"), engine.currentItems.value.map { it.id })
        assertEquals("t:1", engine.current.value?.id)
        assertEquals(3, engine.log.value.size)
        // A lull is asked about once.
        engine.tick(input(segs, at = 80_000))
        settle()
        assertEquals(listOf("lull"), cloud.modes)
    }

    @Test
    fun `throttles to one request per eight seconds`() = runTest {
        val engine = engine(backgroundScope)
        engine.tick(input(talk, at = 59_200))
        settle()
        val more = talk + seg("me", "了解", 60_000) + seg("them", "而且晚上只有一個人", 62_000)
        engine.tick(input(more, at = 63_500))
        engine.tick(input(more, at = 59_200 + LiveSuggest.MIN_REQUEST_GAP_MS - 1))
        settle()
        assertEquals(listOf("turn"), cloud.modes)
        engine.tick(input(more, at = 59_200 + LiveSuggest.MIN_REQUEST_GAP_MS))
        settle()
        assertEquals(listOf("turn", "turn"), cloud.modes)
    }

    @Test
    fun `one request at a time`() = runTest {
        val engine = engine(backgroundScope)
        cloud.hold()
        engine.tick(input(talk, at = 59_200))
        assertTrue(engine.isRequestInFlight)
        settle()
        val more = talk + seg("me", "嗯", 60_000) + seg("them", "還有", 70_000)
        engine.tick(input(more, at = 80_000))
        settle()
        assertEquals(1, cloud.bodies.size)
        cloud.release()
        settle()
        assertFalse(engine.isRequestInFlight)
    }

    @Test
    fun `backs off thirty seconds after a 429`() = runTest {
        val engine = engine(backgroundScope)
        cloud.respond = { throw HttpFailure(429) }
        engine.tick(input(talk, at = 59_200))
        settle()
        cloud.respond = { NO_SUGGESTIONS }
        val more = talk + seg("me", "了解", 60_000) + seg("them", "對", 70_000)
        wall.ms += 30_000 - 1
        engine.tick(input(more, at = 71_500))
        settle()
        assertEquals(1, cloud.bodies.size)
        wall.ms += 1
        engine.tick(input(more, at = 72_500))
        settle()
        assertEquals(2, cloud.bodies.size)
    }

    @Test
    fun `backs off five minutes after a 503, other failures fifteen seconds`() = runTest {
        val engine = engine(backgroundScope)
        cloud.respond = { throw HttpFailure(503) }
        engine.tick(input(talk, at = 59_200))
        settle()
        val more = talk + seg("me", "了解", 60_000) + seg("them", "對", 70_000)
        wall.ms += 5 * 60_000 - 1
        engine.tick(input(more, at = 71_500))
        settle()
        assertEquals(1, cloud.bodies.size)

        // Fresh engine: a non-cloud failure (no status) is 15 s.
        engine.reset()
        cloud.respond = { throw IOException("offline") }
        engine.tick(input(talk, at = 59_200))
        settle()
        assertEquals(2, cloud.bodies.size)
        wall.ms += 15_000 - 1
        engine.tick(input(more, at = 71_500))
        settle()
        assertEquals(2, cloud.bodies.size)
        wall.ms += 1
        engine.tick(input(more, at = 72_500))
        settle()
        assertEquals(3, cloud.bodies.size)
    }

    @Test
    fun `drops an answer the conversation moved past`() = runTest {
        val engine = engine(backgroundScope)
        val ans = answer(listOf(Triple("q:1", "question", "多少通？")))
        cloud.respond = { ans }
        cloud.hold()
        engine.tick(input(talk, at = 59_200))
        settle()
        // The other side says another line while the request is out.
        engine.tick(input(talk + seg("them", "而且老闆不在", 60_000), at = 60_200))
        cloud.release()
        settle()
        assertNull(engine.current.value)
        assertTrue(engine.log.value.isEmpty())
    }

    @Test
    fun `keeps an answer when only the user spoke since`() = runTest {
        val engine = engine(backgroundScope)
        val ans = answer(listOf(Triple("q:1", "question", "多少通？")))
        cloud.respond = { ans }
        cloud.hold()
        engine.tick(input(talk, at = 59_200))
        settle()
        engine.tick(input(talk + seg("me", "了解", 60_000), at = 60_200))
        cloud.release()
        settle()
        assertEquals("q:1", engine.current.value?.id)
    }

    @Test
    fun `a card expires after its time but stays in the log`() = runTest {
        val engine = engine(backgroundScope)
        val ans = answer(listOf(Triple("q:1", "question", "多少通？")))
        cloud.respond = { ans }
        engine.tick(input(talk, at = 59_200))
        settle()
        assertNotNull(engine.current.value)
        cloud.respond = { NO_SUGGESTIONS }
        engine.tick(input(talk, at = 59_200 + LiveSuggest.CARD_TTL_MS - 1))
        assertNotNull(engine.current.value)
        engine.tick(input(talk, at = 59_200 + LiveSuggest.CARD_TTL_MS))
        assertNull(engine.current.value)
        assertTrue(engine.currentItems.value.isEmpty())
        assertEquals(listOf("q:1"), engine.log.value.map { it.id })
        settle()
    }

    @Test
    fun `a card expires once the user says it`() = runTest {
        val engine = engine(backgroundScope)
        val ans = answer(listOf(Triple("q:1", "question", "晚上沒接到的電話一個月大概多少通？")))
        cloud.respond = { ans }
        engine.tick(input(talk, at = 59_200))
        settle()
        val said = talk + seg("me", "想請問一下，晚上沒接到的電話，一個月大概有多少通？", 62_000)
        engine.tick(input(said, at = 62_500))
        assertNull(engine.current.value)
    }

    @Test
    fun `no draft, no request`() = runTest {
        val engine = engine(backgroundScope)
        engine.tick(input(talk, at = 59_200, draft = null))
        engine.tick(input(talk, at = 70_000, draft = null))
        settle()
        assertTrue(cloud.bodies.isEmpty())
        assertNull(engine.current.value)
    }

    @Test
    fun `a stalled turn brings directions early`() = runTest {
        val engine = engine(backgroundScope)
        val stalled = answer(emptyList(), stalled = true)
        cloud.respond = { stalled }
        engine.tick(input(talk, at = 59_200))
        settle()
        engine.tick(input(talk, at = 59_200 + LiveSuggest.STALLED_LULL_MS - 1))
        settle()
        assertEquals(listOf("turn"), cloud.modes)
        engine.tick(input(talk, at = 59_200 + LiveSuggest.STALLED_LULL_MS))
        settle()
        assertEquals(listOf("turn", "lull"), cloud.modes)
    }

    @Test
    fun `the opening agenda holds suggestions back`() = runTest {
        val engine = engine(backgroundScope)
        val agenda = listOf(
            LiveSuggest.AgendaEntry("a", "上次說要去北海道，後來去了嗎？"),
            LiveSuggest.AgendaEntry("b", "今天想先聊導入進度"),
            LiveSuggest.AgendaEntry("c", "看報價"),
        )
        engine.tick(input(talk, at = 59_200, agendaAll = agenda))
        settle()
        assertEquals(listOf("上次說要去北海道，後來去了嗎？", "今天想先聊導入進度"), engine.openingAgenda.value)
        assertTrue(cloud.bodies.isEmpty())

        // Both opening items ticked: the opening is over, suggestions resume,
        // and only the open item goes along as a question.
        val ticked = listOf(agenda[0].copy(done = true), agenda[1].copy(done = true), agenda[2])
        engine.tick(input(talk, at = 60_000, agendaAll = ticked))
        assertEquals(emptyList<String>(), engine.openingAgenda.value)
        settle()
        assertEquals(listOf("turn"), cloud.modes)
        val questions = cloud.bodies[0]["playbook"]!!.jsonObject["questions"]!!.jsonArray
        assertEquals(listOf("c"), questions.map { it.jsonObject["id"]!!.jsonPrimitive.content })
        assertEquals(listOf("看報價"), cloud.bodies[0]["agenda"]!!.jsonArray.map { it.jsonPrimitive.content })
    }

    @Test
    fun `the opening is over five minutes in`() = runTest {
        val engine = engine(backgroundScope)
        val agenda = listOf(LiveSuggest.AgendaEntry("a", "寒暄"))
        engine.tick(input(emptyList(), at = 1_000, agendaAll = agenda))
        assertEquals(listOf("寒暄"), engine.openingAgenda.value)
        engine.tick(input(emptyList(), at = LiveSuggest.OPENING_MAX_MS, agendaAll = agenda))
        assertEquals(emptyList<String>(), engine.openingAgenda.value)
    }

    @Test
    fun `open agenda texts fall back to the draft todo ids`() = runTest {
        val engine = engine(backgroundScope)
        val draft = CloudMeetingDraft(
            id = "d",
            title = "t",
            todos = listOf(CloudDraftTodo("x1", "寒暄", done = true), CloudDraftTodo("x2", "預算")),
        )
        // The opening (one item, "預算", not yet said) holds requests back
        // until five minutes in.
        val segs = listOf(seg("me", "你好", 299_000), seg("them", "我們晚上有三成電話沒人接", 300_000))
        engine.tick(
            LiveSuggestInput(segments = segs, nowMs = 301_200, recording = true, draft = draft, agendaOpen = listOf("預算")),
        )
        settle()
        assertEquals(listOf("turn"), cloud.modes)
        val questions = cloud.bodies[0]["playbook"]!!.jsonObject["questions"]!!.jsonArray
        assertEquals(listOf("x2"), questions.map { it.jsonObject["id"]!!.jsonPrimitive.content })
    }

    @Test
    fun `a timed-out request is dropped without backing off`() = runTest {
        val engine = engine(backgroundScope, timeoutMs = 30)
        cloud.hold()
        engine.tick(input(talk, at = 59_200))
        assertTrue(engine.isRequestInFlight)
        advanceTimeBy(31)
        runCurrent()
        assertFalse(engine.isRequestInFlight)
        // The late answer is ignored…
        cloud.respond = { answer(listOf(Triple("q:1", "question", "late"))) }
        cloud.release()
        settle()
        assertNull(engine.current.value)
        // …and the next request is not held back by a backoff.
        val more = talk + seg("me", "嗯", 60_000) + seg("them", "對", 66_000)
        engine.tick(input(more, at = 67_200))
        assertTrue(engine.isRequestInFlight)
        settle()
        assertEquals(2, cloud.bodies.size)
    }

    @Test
    fun `pausing drops the request in flight but keeps the log`() = runTest {
        val engine = engine(backgroundScope)
        val ans = answer(listOf(Triple("q:1", "question", "多少通？")))
        cloud.respond = { ans }
        engine.tick(input(talk, at = 59_200))
        settle()
        cloud.hold()
        val more = talk + seg("me", "嗯", 60_000) + seg("them", "對", 66_000)
        engine.tick(input(more, at = 67_200))
        assertTrue(engine.isRequestInFlight)
        engine.tick(input(more, at = 67_200, recording = false))
        assertFalse(engine.isRequestInFlight)
        cloud.release()
        settle()
        assertEquals(listOf("q:1"), engine.log.value.map { it.id })
    }

    @Test
    fun `reset forgets the meeting`() = runTest {
        val engine = engine(backgroundScope)
        val ans = answer(listOf(Triple("q:1", "question", "多少通？")))
        cloud.respond = { ans }
        engine.tick(input(talk, at = 59_200))
        settle()
        engine.reset()
        assertNull(engine.current.value)
        assertTrue(engine.log.value.isEmpty())
        assertTrue(engine.openingAgenda.value.isEmpty())
        // The same line can be asked about again in a new meeting.
        engine.tick(input(talk, at = 59_200))
        settle()
        assertEquals(listOf("turn", "turn"), cloud.modes)
    }

    @Test
    fun `the demo seeds the log with the newest card on screen`() = runTest {
        val engine = engine(backgroundScope)
        val cards = listOf(
            LiveSuggestCard("a", "generated", "a", LiveSuggest.Mode.TURN, 1_000),
            LiveSuggestCard("b", "topic", "b", LiveSuggest.Mode.TURN, 2_000),
        )
        engine.showForDemo(cards, currentCount = 1)
        assertEquals(cards, engine.log.value)
        assertEquals("b", engine.current.value?.id)
    }
}
