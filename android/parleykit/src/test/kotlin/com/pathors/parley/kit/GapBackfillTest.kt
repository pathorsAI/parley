package com.pathors.parley.kit

import com.pathors.parley.kit.TranscriptCoverage.Span
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Gap planning, mapping and merging. The constants are shared with iOS and the
 * desktop, so these pin the exact arithmetic rather than its spirit.
 */
class GapBackfillTest {

    private fun report(totalMs: Long, vararg covered: Pair<Long, Long>) =
        TranscriptCoverage.reportOfSpans(covered.map { Span(it.first, it.second) }, totalMs)

    private fun seg(
        start: Long,
        end: Long,
        text: String = "x",
        id: String = "mix-$start",
        isFinal: Boolean = true,
        speaker: Int = 2,
    ) = TranscriptSegment(id, "mix", speaker, text, isFinal, start, end)

    private fun timing(s: TranscriptSegment) = GapBackfill.Timing(s.id, s.isFinal, s.startMs, s.endMs, s.text)

    // ── planning ─────────────────────────────────────────────────────────────

    @Test
    fun `gaps shorter than the minimum are normal pauses and are not planned`() {
        // 4.999 s and 5 s holes: only the second is kept.
        val r = report(100_000, 0L to 10_000L, 14_999L to 50_000L, 55_000L to 100_000L)
        assertEquals(listOf(Span(48_500, 56_500)), GapBackfill.plan(r))
    }

    @Test
    fun `nothing worth sending plans nothing`() {
        val r = report(60_000, 0L to 20_000L, 23_000L to 60_000L)
        assertTrue(GapBackfill.plan(r).isEmpty())
        assertTrue(GapBackfill.plan(report(0)).isEmpty())
    }

    @Test
    fun `padding is clamped to the recording`() {
        val r = report(100_000, 10_000L to 90_000L)
        assertEquals(listOf(Span(0, 11_500), Span(88_500, 100_000)), GapBackfill.plan(r))
    }

    @Test
    fun `padded spans closer than the join distance become one`() {
        // Gaps 20–30 s and 34–44 s: padded 18.5–31.5 and 32.5–45.5, 1 s apart → joined.
        val joined = report(100_000, 0L to 20_000L, 30_000L to 34_000L, 44_000L to 100_000L)
        assertEquals(listOf(Span(18_500, 45_500)), GapBackfill.plan(joined))

        // Gaps 20–30 s and 35–45 s: padded 18.5–31.5 and 33.5–46.5, exactly 2 s apart → kept apart.
        val apart = report(100_000, 0L to 20_000L, 30_000L to 35_000L, 45_000L to 100_000L)
        assertEquals(listOf(Span(18_500, 31_500), Span(33_500, 46_500)), GapBackfill.plan(apart))
    }

    @Test
    fun `no live transcript at all is the whole file`() {
        val r = report(100_000)
        val plan = GapBackfill.plan(r)
        assertEquals(listOf(Span(0, 100_000)), plan)
        assertTrue(GapBackfill.isWholeFile(plan, 100_000))
        assertFalse(GapBackfill.isWholeFile(listOf(Span(0, 99_000)), 100_000))
        assertFalse(GapBackfill.isWholeFile(listOf(Span(0, 10), Span(20, 100_000)), 100_000))
    }

    // ── mapping ──────────────────────────────────────────────────────────────

    private val pieces = listOf(
        GapBackfill.Piece(srcStartMs = 10_000, outStartMs = 0, durationMs = 5_000),
        GapBackfill.Piece(srcStartMs = 60_000, outStartMs = 5_000, durationMs = 3_000),
    )

    @Test
    fun `a segment is offset by the piece it starts in`() {
        val mapped = GapBackfill.mapToRecording(
            listOf(seg(1_000, 2_000, "a"), seg(6_000, 7_000, "b")),
            pieces,
            100_000,
        )
        assertEquals(listOf(11_000L to 12_000L, 61_000L to 62_000L), mapped.map { it.startMs to it.endMs })
        assertEquals(listOf("gapfill-11000-0", "gapfill-61000-1"), mapped.map { it.id })
        assertTrue("speakers are reset", mapped.all { it.speaker == 0 })
        assertEquals("mix", mapped[0].source)
    }

    @Test
    fun `an utterance across a splice is clamped to its own piece`() {
        val mapped = GapBackfill.mapToRecording(listOf(seg(4_000, 6_500)), pieces, 100_000)
        assertEquals(14_000L to 15_000L, mapped.single().startMs to mapped.single().endMs)
    }

    @Test
    fun `a start past the last piece belongs to the last piece, and the result is clamped`() {
        val mapped = GapBackfill.mapToRecording(listOf(seg(7_500, 9_000)), pieces, 62_800)
        // 60 000 + 2 500 = 62 500 → end min(4 000, 3 000) = 63 000, clamped to 62 800.
        assertEquals(62_500L to 62_800L, mapped.single().startMs to mapped.single().endMs)

        val beyond = GapBackfill.mapToRecording(listOf(seg(9_000, 9_500)), pieces, 100_000)
        assertTrue("starts past the piece's end, so nothing is left", beyond.isEmpty())
    }

    @Test
    fun `only committed segments with words are mapped`() {
        val mapped = GapBackfill.mapToRecording(
            listOf(seg(0, 100, "  "), seg(200, 300, isFinal = false), seg(400, 500, "ok")),
            pieces,
            100_000,
        )
        assertEquals(listOf("ok"), mapped.map { it.text })
        assertEquals("gapfill-10400-0", mapped.single().id)
    }

    // ── merging ──────────────────────────────────────────────────────────────

    @Test
    fun `mapped segments mostly covered live are dropped, the rest merged in order`() {
        val live = listOf(seg(0, 10_000, "live-a"), seg(20_000, 30_000, "live-b"))
        val padding = seg(9_000, 10_500, "padding", id = "gapfill-9000-0") // 1 000 of 1 500 covered
        val half = seg(19_000, 21_000, "half", id = "gapfill-19000-1") // exactly 50 %
        val fresh = seg(12_000, 18_000, "fresh", id = "gapfill-12000-2")
        val edge = seg(29_500, 32_000, "edge", id = "gapfill-29500-3") // 20 % covered

        val merged = GapBackfill.merge(live, listOf(padding, half, fresh, edge), 40_000, ::timing)!!

        assertEquals(listOf("live-a", "fresh", "live-b", "edge"), merged.map { it.text })
        assertSame("live segments are the original objects", live[0], merged[0])
        assertSame(live[1], merged[2])
    }

    @Test
    fun `a tail or tentative live segment does not count as coverage`() {
        val live = listOf(seg(0, 10_000, "tail", id = "mix-tail"), seg(0, 10_000, "p", isFinal = false))
        val merged = GapBackfill.merge(live, listOf(seg(1_000, 2_000, "new")), 40_000, ::timing)!!
        assertEquals(3, merged.size)
        assertEquals("new", merged.last().text)
    }

    @Test
    fun `a mostly covered line with enough words live missed is kept`() {
        val live = listOf(seg(0, 10_000, "我們下週三開會討論報價"))
        val repeat = seg(8_600, 10_000, "開會討論報價", id = "gapfill-8600-0")
        val more = seg(8_800, 11_000, "討論報價，跟合約細節", id = "gapfill-8800-1")
        val merged = GapBackfill.merge(live, listOf(repeat, more), 40_000, ::timing)!!
        assertEquals(listOf("我們下週三開會討論報價", "討論報價，跟合約細節"), merged.map { it.text })
    }

    @Test
    fun `text tokens are one per CJK character and one per folded Latin word`() {
        assertEquals(listOf("我", "們", "下", "週", "三", "開", "會", "ok"), GapText.tokens("我們下週三開會，OK？"))
        assertEquals(
            listOf("let", "s", "send", "the", "q4", "quote", "abc123"),
            GapText.tokens("Let's send the Q4 quote — ＡＢＣ１２３!"),
        )
        assertEquals(listOf("café", "école", "naïve"), GapText.tokens("Café ÉCOLE naïve"))
        assertEquals(listOf("こ", "ん", "に", "ち", "は", "안", "녕", "𠀋"), GapText.tokens("こんにちは 안녕 𠀋"))
        assertTrue(GapText.tokens(" …, ！ ").isEmpty())
        assertEquals(2, GapText.novelCount(listOf("a", "a", "b"), listOf("a")))
    }

    @Test
    fun `nothing surviving the dedup means nothing to push`() {
        val live = listOf(seg(0, 10_000))
        assertNull(GapBackfill.merge(live, listOf(seg(1_000, 2_000)), 10_000, ::timing))
        assertNull(GapBackfill.merge(live, emptyList(), 10_000, ::timing))
    }
}
