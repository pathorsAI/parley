package com.pathors.parley.kit

import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `shared/gap-backfill/cases.json`: the gap-only backfill cases the desktop
 * (`src/lib/meeting/gapBackfillShared.test.ts`) and iOS
 * (`GapBackfillSharedCasesTests`) replay too, so the three platforms send the
 * same audio and merge the same lines for the same transcript
 * (pathorsAI/parley-internal#109).
 */
class GapBackfillSharedCasesTest {

    private val cases: JsonObject = run {
        val file = File("../../shared/gap-backfill/cases.json")
        assertTrue("not found from ${File("").absolutePath}: $file", file.isFile)
        Json.parseToJsonElement(file.readText()).jsonObject
    }

    private fun JsonObject.long(key: String): Long = this[key]!!.jsonPrimitive.long
    private fun JsonObject.str(key: String): String = this[key]!!.jsonPrimitive.content
    private fun JsonObject.isFinal(): Boolean = this["isFinal"]?.jsonPrimitive?.booleanOrNull ?: true

    private fun liveOf(c: JsonObject): List<TranscriptSegment> = c["live"]!!.jsonArray.map {
        val o = it.jsonObject
        TranscriptSegment(o.str("id"), "mix", 1, o.str("id"), o.isFinal(), o.long("startMs"), o.long("endMs"))
    }

    private fun timing(s: TranscriptSegment) = GapBackfill.Timing(s.id, s.isFinal, s.startMs, s.endMs)

    @Test
    fun `the constants are the shared ones`() {
        val c = cases["constants"]!!.jsonObject
        assertEquals(c.long("gapMinMs"), GapBackfill.GAP_MIN_MS)
        assertEquals(c.long("gapPadMs"), GapBackfill.GAP_PAD_MS)
        assertEquals(c.long("gapJoinMs"), GapBackfill.GAP_JOIN_MS)
    }

    @Test
    fun `every shared case plans the same ranges`() {
        val plans = cases["plans"]!!.jsonArray.map { it.jsonObject }
        assertTrue(plans.isNotEmpty())
        for (c in plans) {
            val name = c.str("name")
            val total = c.long("totalMs")
            val report = TranscriptCoverage.report(liveOf(c), total)
            assertEquals(name, c["needsBackfill"]!!.jsonPrimitive.boolean, report.needsBackfill())
            val want = c["ranges"]!!.jsonArray.map { r ->
                r.jsonArray.let { listOf(it[0].jsonPrimitive.long, it[1].jsonPrimitive.long) }
            }
            val plan = GapBackfill.plan(report)
            assertEquals(name, want, plan.map { listOf(it.startMs, it.endMs) })
            assertEquals(name, c["wholeFile"]!!.jsonPrimitive.boolean, GapBackfill.isWholeFile(plan, total))
        }
    }

    @Test
    fun `every shared case maps and merges the same lines`() {
        val merges = cases["merges"]!!.jsonArray.map { it.jsonObject }
        assertTrue(merges.isNotEmpty())
        for (c in merges) {
            val name = c.str("name")
            val total = c.long("totalMs")
            val live = liveOf(c)
            val slice = c["slice"]!!.jsonArray.mapIndexed { i, element ->
                val o = element.jsonObject
                TranscriptSegment(
                    "batch-$i", "mix", 3, o.str("text"), o.isFinal(), o.long("startMs"), o.long("endMs"),
                )
            }
            val pieces = c["pieces"]!!.jsonArray.map {
                val o = it.jsonObject
                GapBackfill.Piece(o.long("srcStartMs"), o.long("outStartMs"), o.long("durationMs"))
            }

            val mapped = GapBackfill.mapToRecording(slice, pieces, total)
            val wantMapped = c["mapped"]!!.jsonArray.map {
                val o = it.jsonObject
                Triple(o.str("text"), o.long("startMs"), o.long("endMs"))
            }
            assertEquals(name, wantMapped, mapped.map { Triple(it.text, it.startMs, it.endMs) })
            assertTrue(name, mapped.all { it.speaker == 0 && it.isFinal })
            assertEquals(name, mapped.size, mapped.map { it.id }.toSet().size)

            val merged = GapBackfill.merge(live, mapped, total, ::timing) ?: live
            val wantMerged = c["merged"]!!.jsonArray.map { it.jsonPrimitive.content }
            assertEquals(name, wantMerged, merged.map { it.text })
            assertEquals(name, c["added"]!!.jsonPrimitive.int, merged.size - live.size)
            for (l in live) assertTrue("$name: live ${l.id} changed", merged.contains(l))
        }
    }
}
