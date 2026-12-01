package com.pathors.parley.kit

import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Every task the phone can send is one Parley Cloud will answer.
 *
 * `shared/ai-tasks/tasks.generated.json` is the registry the cloud imports at
 * build time: which tasks exist at which version, the feature each bills to,
 * the params that pick a prompt variant, the lane each variant runs on and the
 * slots its prompt accepts. A phone request outside it is a 404
 * `unknown_task`, a 410 `task_version_retired` or a 400 `invalid_task_params`
 * — a whole analysis stage lost — so every combination the [AiTask]
 * factories can produce is checked against it here, the way the golden test
 * checks the user prompts.
 */
class AiTaskContractTest {

    private val registry: JsonObject = run {
        val file = File("../../shared/ai-tasks/tasks.generated.json")
        assertTrue("not found from ${File("").absolutePath}: $file", file.isFile)
        Json.parseToJsonElement(file.readText()).jsonObject
    }

    private val tasks: List<JsonObject> = registry["tasks"]!!.jsonArray.map { it.jsonObject }

    /** Every task the phone sends, in every shape it can take. */
    private val phoneTasks: List<AiTask> = buildList {
        val languages = FilingLanguage.entries
        add(AiTask.meetingKind())
        for (lens in AnalysisLens.entries) {
            for (language in languages) {
                add(AiTask.timeline(lens, language))
                add(AiTask.actionItems(lens, language))
                add(AiTask.report(lens, language))
            }
        }
        for (language in languages) {
            add(AiTask.delivery(language))
            add(AiTask.filing(language))
            add(AiTask.summarizeIntro(language))
        }
        add(TranscriptPolisher.task())
        add(TranscriptPolisher.task(listOf("Cerana", "派斯科技")))
        add(MicIntro.task(chinese = true))
        add(MicIntro.task(chinese = false))
    }

    /** The registry's variant key: params as `name=value`, sorted by name, joined with commas. */
    private fun variantKey(params: Map<String, String>): String =
        params.entries.sortedBy { it.key }.joinToString(",") { "${it.key}=${it.value}" }

    private fun definition(task: AiTask): JsonObject? =
        tasks.firstOrNull { it.str("id") == task.id && it["version"]!!.jsonPrimitive.int == task.version }

    @Test
    fun `the registry is the format this test reads`() {
        assertEquals(1, registry["formatVersion"]!!.jsonPrimitive.int)
        assertTrue("no tasks in the registry", tasks.isNotEmpty())
    }

    @Test
    fun `every phone task exists at its version and is not retired`() {
        for (task in phoneTasks) {
            val def = definition(task)
            assertNotNull("${task.id} v${task.version} is not in the registry", def)
            assertNotEquals("${task.id} v${task.version} is retired", true, def!!["retired"]?.jsonPrimitive?.booleanOrNull)
        }
    }

    @Test
    fun `every phone task bills to the registry's feature`() {
        for (task in phoneTasks) {
            assertEquals(task.id, definition(task)!!.str("feature"), task.feature.wire)
        }
    }

    @Test
    fun `every phone task's params name an existing variant, with values the registry allows`() {
        for (task in phoneTasks) {
            val def = definition(task)!!
            val declared = def["params"]!!.jsonObject
            assertEquals("${task.id}: every declared param is sent", declared.keys, task.params.keys)
            for ((name, value) in task.params) {
                val allowed = declared[name]!!.jsonObject["enum"]!!.jsonArray.map { it.jsonPrimitive.content }
                assertTrue("${task.id}: $name=$value is not one of $allowed", value in allowed)
            }
            val key = variantKey(task.params)
            assertTrue("${task.id}: no variant `$key`", def["variants"]!!.jsonObject.containsKey(key))
        }
    }

    @Test
    fun `every phone task names the lane its variant runs on`() {
        for (task in phoneTasks) {
            val def = definition(task)!!
            val variant = def["variants"]!!.jsonObject[variantKey(task.params)]!!.jsonObject
            val lane = variant["lane"]?.jsonPrimitive?.content ?: def.str("lane")
            assertEquals("${task.id} ${task.params}", lane, task.lane)
            assertEquals("parley-$lane", task.model)
        }
    }

    @Test
    fun `every slot the phone sends is declared, with the right type`() {
        for (task in phoneTasks) {
            val declared = definition(task)!!["slots"]!!.jsonObject
            for ((name, slot) in task.slots) {
                val def = declared[name]?.jsonObject
                assertNotNull("${task.id}: slot $name is not declared", def)
                val type = when (slot) {
                    is AiTask.Slot.Text -> "string"
                    is AiTask.Slot.Terms -> "string[]"
                }
                assertEquals("${task.id}: slot $name", def!!.str("type"), type)
            }
        }
    }

    @Test
    fun `the polish sends the terms slot, capped where the cloud caps it`() {
        val terms = definition(TranscriptPolisher.task())!!["slots"]!!.jsonObject["terms"]!!.jsonObject
        assertEquals(terms["maxItems"]!!.jsonPrimitive.int, TranscriptPolisher.MAXIMUM_PROTECTED_TERMS)
        assertEquals("、", terms.str("join"))
        assertEquals("\nPreserve these user-dictionary terms exactly as written: {{value}}", terms.str("template"))
        assertTrue(TranscriptPolisher.task(listOf("x")).slots.containsKey("terms"))
    }

    private fun JsonObject.str(key: String): String = this[key]!!.jsonPrimitive.content
}
