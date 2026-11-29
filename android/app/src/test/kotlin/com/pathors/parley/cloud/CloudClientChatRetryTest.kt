package com.pathors.parley.cloud

import com.pathors.parley.kit.AiTask
import com.pathors.parley.kit.AnalysisLens
import com.pathors.parley.kit.CloudChat
import com.pathors.parley.kit.FilingLanguage
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The hosted chat transport: every call goes to its task's endpoint with only
 * the user message and `parley_task`; a `429 rate_limited` with `Retry-After`
 * is waited out and sent again, and the task API's own refusals are not.
 */
class CloudClientChatRetryTest {

    private val server = MockWebServer()

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun client(): CloudClient = CloudClient(
        baseUrl = server.url("/").toString(),
        tokenProvider = { "session-token" },
    )

    private val task = AiTask.filing(FilingLanguage.EN)

    @Test
    fun `a 429 carries its Retry-After`() = runBlocking {
        server.enqueue(
            MockResponse().setResponseCode(429).setHeader(RETRY_AFTER, "7")
                .setBody("""{"error":"rate_limited"}"""),
        )

        val thrown = runCatching { client().me() }.exceptionOrNull() as CloudException

        assertEquals(429, thrown.httpStatus)
        assertEquals("rate_limited", thrown.code)
        assertEquals("rate_limited", thrown.errorCode)
        assertEquals(7_000L, thrown.retryAfterMs)
    }

    @Test
    fun `a chat call posts the user message to its task endpoint, billed to the task's feature`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(200).setBody(EMPTY_CHOICES))

        client().chatCompletion(AiTask.report(AnalysisLens.DECISION, FilingLanguage.ZH_TW), "the transcript")

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/v1/ai/report/chat/completions", request.path)
        assertEquals("report", request.getHeader(CloudChat.FEATURE_HEADER))
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        val messages = body["messages"]!!.jsonArray
        assertEquals(1, messages.size)
        assertEquals("user", messages[0].jsonObject["role"]!!.jsonPrimitive.content)
        assertEquals("the transcript", messages[0].jsonObject["content"]!!.jsonPrimitive.content)
        val parleyTask = body["parley_task"]!!.jsonObject
        assertEquals(1, parleyTask["version"]!!.jsonPrimitive.content.toInt())
        assertEquals("decision", parleyTask["params"]!!.jsonObject["lens"]!!.jsonPrimitive.content)
        assertEquals("zh-TW", parleyTask["params"]!!.jsonObject["language"]!!.jsonPrimitive.content)
        assertFalse("no temperature", "temperature" in body)
        assertFalse("no max_tokens", "max_tokens" in body)
    }

    @Test
    fun `the study transport posts to the task endpoint too`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(200).setBody(EMPTY_CHOICES))

        client().studyChat.chatCompletion(AiTask.meetingKind(), "x")

        val request = server.takeRequest()
        assertEquals("/v1/ai/meeting_kind/chat/completions", request.path)
        assertEquals("meeting", request.getHeader(CloudChat.FEATURE_HEADER))
    }

    @Test
    fun `a rate-limited chat call is sent again after the wait`() = runBlocking {
        server.enqueue(
            MockResponse().setResponseCode(429).setHeader(RETRY_AFTER, "0")
                .setBody("""{"error":"rate_limited"}"""),
        )
        server.enqueue(MockResponse().setResponseCode(200).setBody(EMPTY_CHOICES))

        val body = client().chatCompletion(task, "hello")

        assertEquals(EMPTY_CHOICES, body)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `a spent daily task budget is not retried`() = runBlocking {
        server.enqueue(
            MockResponse().setResponseCode(429).setHeader(RETRY_AFTER, "0")
                .setBody("""{"error":"task_daily_limit","message":"daily limit reached"}"""),
        )

        val thrown = runCatching { client().chatCompletion(task, "hello") }.exceptionOrNull() as CloudException

        assertEquals(429, thrown.status)
        assertEquals("task_daily_limit", thrown.code)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `the task API's refusals come back as CloudExceptions with their code, unretried`() = runBlocking {
        val refusals = listOf(
            404 to "unknown_task",
            410 to "task_version_retired",
            400 to "invalid_task_params",
            413 to "payload_too_large",
        )
        for ((status, code) in refusals) {
            server.enqueue(MockResponse().setResponseCode(status).setBody("""{"error":"$code"}"""))
        }
        for ((status, code) in refusals) {
            val thrown = runCatching { client().chatCompletion(task, "hello") }.exceptionOrNull()
            assertTrue("$code is a CloudException", thrown is CloudException)
            thrown as CloudException
            assertEquals(code, status, thrown.status)
            assertEquals(code, thrown.code)
        }
        assertEquals("one request each, no retries", refusals.size, server.requestCount)
    }

    @Test
    fun `a client error is not retried`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"bad_request"}"""))

        val thrown = runCatching { client().chatCompletion(task, "hello") }.exceptionOrNull()

        assertTrue(thrown is CloudException)
        assertEquals(1, server.requestCount)
    }
}

private const val RETRY_AFTER = "Retry-After"
private const val EMPTY_CHOICES = """{"choices":[]}"""
