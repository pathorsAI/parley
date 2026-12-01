package com.pathors.parley.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The 評分 report's transcript facts — iOS `DeliveryStatsTests`, ported from
 * the desktop's `speechStats.test.ts` and `fillerWords.test.ts`: the same
 * inputs must give the same numbers everywhere, or a meeting scores
 * differently per device.
 */
class DeliveryStatsTest {
    private var n = 0

    private fun seg(source: String, startS: Double, endS: Double, text: String, speaker: Int = 0): TranscriptSegment {
        n += 1
        return TranscriptSegment("s$n", source, speaker, text, true, (startS * 1000).toLong(), (endS * 1000).toLong())
    }

    private val micIsMe: (TranscriptSegment) -> Boolean = { it.source == "me" }
    private val isTwo: (TranscriptSegment) -> Boolean = { it.speaker == 2 }

    // ── speechUnits ──

    @Test
    fun `speech units count CJK characters and Latin words`() {
        assertEquals(8, SpeechStats.speechUnits("我們下週 launch 新版本"))
        assertEquals(2, SpeechStats.speechUnits("Hello, world!"))
        assertEquals(0, SpeechStats.speechUnits("，。"))
    }

    // ── compute ──

    @Test
    fun `reads pace from the user's own talk`() {
        // 30 characters over 15 s, twice → 120 字/分.
        val text = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十"
        val stats = SpeechStats.compute(listOf(seg("me", 0.0, 15.0, text), seg("me", 20.0, 35.0, text)), micIsMe)
        assertEquals(120, stats.textPace)
        assertEquals(listOf(SpeechStats.PacePoint(0, 120)), stats.paceTimeline)
    }

    @Test
    fun `a pause is a silence nobody else filled`() {
        val stats = SpeechStats.compute(
            listOf(
                seg("me", 0.0, 5.0, "我先講"),
                seg("me", 7.0, 10.0, "然後"),
                seg("them", 11.0, 14.0, "好的我了解"),
                seg("me", 15.0, 20.0, "接著"),
                seg("me", 80.0, 85.0, "很久以後"),
            ),
            micIsMe,
        )
        assertEquals(listOf(SpeechStats.Pause(5000, 2000)), stats.pauses)
    }

    @Test
    fun `tallies fillers and finds immediate repetitions`() {
        val stats = SpeechStats.compute(listOf(seg("me", 0.0, 10.0, "嗯我覺得我覺得然後就是這樣 the the plan")), micIsMe)
        assertTrue(stats.fillerTotal > 0)
        assertTrue(stats.fillers.any { it.word == "然後" })
        assertEquals(listOf("我覺得我覺得", "the the"), stats.repetitions.map { it.text })
    }

    @Test
    fun `leaves reduplicated words alone`() {
        assertEquals(emptyList<SpeechStats.Repetition>(), SpeechStats.compute(listOf(seg("me", 0.0, 5.0, "謝謝大家看看")), micIsMe).repetitions)
    }

    @Test
    fun `a diarized meeting reads only the chosen speaker`() {
        val stats = SpeechStats.compute(
            listOf(
                seg("mix", 0.0, 10.0, "嗯嗯嗯然後然後", speaker = 1),
                seg("mix", 10.0, 25.0, "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十", speaker = 2),
            ),
            isTwo,
        )
        assertEquals(15_000L, stats.myTalkMs)
        assertFalse(stats.fillers.any { it.word == "然後" })
    }

    @Test
    fun `a gap someone else spoke in is not a pause`() {
        val stats = SpeechStats.compute(
            listOf(
                seg("mix", 0.0, 5.0, "我先講", speaker = 2),
                seg("mix", 5.5, 7.0, "好", speaker = 1),
                seg("mix", 8.0, 10.0, "接著", speaker = 2),
            ),
            isTwo,
        )
        assertEquals(emptyList<SpeechStats.Pause>(), stats.pauses)
    }

    @Test
    fun `bucket width widens past twenty minutes`() {
        assertEquals(60_000L, SpeechStats.bucketWidth(20 * 60_000L))
        assertEquals(120_000L, SpeechStats.bucketWidth(21 * 60_000L))
        // Three hours: 180 min / 40 = 4.5 → 5-minute columns.
        assertEquals(300_000L, SpeechStats.bucketWidth(180 * 60_000L))
    }

    // ── talkShare / clock ──

    @Test
    fun `talk share splits talk time`() {
        val share = SpeechStats.talkShare(listOf(seg("mix", 0.0, 30.0, "嗨"), seg("me", 30.0, 40.0, "你好")), micIsMe)
        assertNotNull(share)
        assertEquals(0.25, share!!.me, 0.0001)
    }

    @Test
    fun `talk share is null for a monologue`() {
        assertNull(SpeechStats.talkShare(listOf(seg("me", 0.0, 30.0, "嗨")), micIsMe))
    }

    @Test
    fun clock() {
        assertEquals("1:05", SpeechStats.clock(65_000))
        assertEquals("1:02:05", SpeechStats.clock(3_725_000))
    }

    // ── fillers ──

    @Test
    fun `counts lexical crutch words per word`() {
        assertEquals(mapOf("然後" to 3), FillerWords.countByWord("然後我們然後再看，然後就好"))
    }

    @Test
    fun `prefers the longest entry`() {
        assertEquals(mapOf("就是說" to 1, "就是" to 1), FillerWords.countByWord("就是說這樣就是"))
    }

    @Test
    fun `folds hesitation sound variants`() {
        assertEquals(mapOf("um" to 2, "嗯" to 2, "啊啊" to 1), FillerWords.countByWord("ummm so um, 嗯嗯 嗯 啊啊"))
    }

    /** JavaScript's `\b` is ASCII-only: "um" straight after 嗯 is still a word. */
    @Test
    fun `latin hesitation right after CJK`() {
        assertEquals(mapOf("嗯" to 1, "um" to 1), FillerWords.countByWord("嗯um"))
    }

    @Test
    fun `counts agreement runs of three or more`() {
        assertEquals(mapOf("對對對" to 1), FillerWords.countByWord("對對對，好"))
        assertEquals(mapOf("對對對" to 1), FillerWords.countByWord("對，對，對，對"))
        assertEquals(emptyMap<String, Int>(), FillerWords.countByWord("對對"))
    }

    @Test
    fun `anchors English entries to whole words, case-insensitively`() {
        assertEquals(mapOf("like" to 2, "you know" to 1), FillerWords.countByWord("Like, it was likely, you know, LIKE that"))
    }

    @Test
    fun `accumulates into a shared map`() {
        val m = HashMap<String, Int>()
        FillerWords.countByWord("然後", m)
        FillerWords.countByWord("然後 um", m)
        assertEquals(mapOf("然後" to 2, "um" to 1), m)
    }

    @Test
    fun `top orders by count and caps`() {
        val m = mapOf("um" to 2, "然後" to 6, "對對對" to 3, "其實" to 1, "那個" to 1, "就是" to 1)
        assertEquals(
            listOf(FillerCount("然後", 6), FillerCount("對對對", 3), FillerCount("um", 2)),
            FillerWords.top(m, limit = 3),
        )
    }

    // ── who the user is ──

    @Test
    fun `a mark wins over the mic track`() {
        val segments = listOf(seg("me", 0.0, 5.0, "我"), seg("mix", 5.0, 9.0, "你", speaker = 2))
        val me = DeliverySpeakers.resolveSelf(segments, marked = "mix-2")
        assertEquals(DeliverySpeakers.Origin.MARKED, me?.origin)
        assertEquals("mix-2", me?.key)
    }

    @Test
    fun `a mark on a vanished speaker falls back`() {
        val segments = listOf(seg("me", 0.0, 5.0, "我"), seg("them", 5.0, 9.0, "你"))
        assertEquals(DeliverySpeakers.Origin.MIC_TRACK, DeliverySpeakers.resolveSelf(segments, marked = "mix-7")?.origin)
        assertNull(DeliverySpeakers.resolveSelf(listOf(seg("mix", 0.0, 5.0, "我", speaker = 1)), marked = null))
    }

    @Test
    fun `the roster puts the user first, then by talk`() {
        val segments = listOf(
            seg("mix", 0.0, 5.0, "一", speaker = 1),
            seg("mix", 5.0, 30.0, "二", speaker = 3),
            seg("mix", 30.0, 32.0, "三", speaker = 2),
        )
        val me = DeliverySpeakers.resolveSelf(segments, marked = "mix-2")
        assertEquals(listOf("mix-2", "mix-3", "mix-1"), DeliverySpeakers.roster(segments, me).map { it.key })
        assertEquals(listOf("mix-3", "mix-1", "mix-2"), DeliverySpeakers.roster(segments, null).map { it.key })
    }
}
