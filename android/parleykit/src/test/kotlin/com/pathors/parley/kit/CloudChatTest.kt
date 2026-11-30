package com.pathors.parley.kit

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The task endpoint's request and response shapes, and the ways a response can come back useless. */
class CloudChatTest {

    @Test
    fun `reads the first choice's content`() {
        assertEquals(
            "hello",
            CloudChat.content("""{"id":"x","choices":[{"message":{"role":"assistant","content":"hello"}},{"message":{"content":"no"}}]}"""),
        )
    }

    @Test
    fun `a choiceless or unparsable response is null`() {
        assertNull(CloudChat.content("""{"choices":[]}"""))
        assertNull(CloudChat.content("""{"choices":[{"message":{}}]}"""))
        assertNull(CloudChat.content("not json"))
    }

    @Test
    fun `a task request is one user message and parley_task, nothing else`() {
        val body = Json.parseToJsonElement(
            CloudChat.requestBody(AiTask.timeline(AnalysisLens.OPPORTUNITY, FilingLanguage.EN), "the transcript"),
        ).jsonObject
        assertEquals(setOf("model", "messages", "parley_task"), body.keys)
        assertEquals("parley-smart", body["model"]!!.jsonPrimitive.content)
        val messages = body["messages"]!!.jsonArray
        assertEquals(1, messages.size)
        assertEquals("user", messages[0].jsonObject["role"]!!.jsonPrimitive.content)
        assertEquals("the transcript", messages[0].jsonObject["content"]!!.jsonPrimitive.content)
        val task = body["parley_task"]!!.jsonObject
        assertEquals(1, task["version"]!!.jsonPrimitive.int)
        assertEquals(
            mapOf("lens" to "opportunity", "mode" to "replay", "language" to "en"),
            task["params"]!!.jsonObject.mapValues { it.value.jsonPrimitive.content },
        )
        assertEquals(JsonObject(emptyMap()), task["slots"])
    }

    @Test
    fun `term slots go out as a string array`() {
        val body = Json.parseToJsonElement(CloudChat.requestBody(AiTask.polish(listOf("Cerana", "派斯")), "x")).jsonObject
        val terms = body["parley_task"]!!.jsonObject["slots"]!!.jsonObject["terms"]!!.jsonArray
        assertEquals(listOf("Cerana", "派斯"), terms.map { it.jsonPrimitive.content })
    }

    @Test
    fun `the endpoint is the task's`() {
        assertEquals("v1/ai/summarize_intro/chat/completions", AiTask.summarizeIntro(FilingLanguage.EN).path)
    }

    @Test
    fun `detects simplified drift characters only`() {
        assertEquals(true, SimplifiedChinese.contains("我们说"))
        assertEquals(false, SimplifiedChinese.contains("我們說 hello 別份氣"))
    }
}
