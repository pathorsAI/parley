package com.pathors.parley.cloud

import com.pathors.parley.kit.CloudChat
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * `POST v1/live/suggest`: the body as given, billed to `live_suggestions`
 * with the bearer token, the raw answer back; a refusal is a [CloudException]
 * with its status and is not retried (the engine backs off instead).
 */
class CloudClientLiveSuggestTest {

    private val server = MockWebServer()

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun client(): CloudClient = CloudClient(
        baseUrl = server.url("/").toString(),
        tokenProvider = { "session-token" },
    )

    @Test
    fun `posts the body to the live suggest endpoint and hands the answer back`() = runBlocking {
        val answer = """{"suggestions":[{"key":"q:1","kind":"question","text":"多少通？"}]}"""
        server.enqueue(MockResponse().setResponseCode(200).setBody(answer))

        val body = client().liveSuggest("""{"mode":"turn"}""")

        assertEquals(answer, body)
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/v1/live/suggest", request.path)
        assertEquals("live_suggestions", request.getHeader(CloudChat.FEATURE_HEADER))
        assertEquals("Bearer session-token", request.getHeader("Authorization"))
        assertEquals("""{"mode":"turn"}""", request.body.readUtf8())
    }

    @Test
    fun `a refusal carries its status and is not retried`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(429).setBody("""{"error":"rate_limited"}"""))

        val thrown = runCatching { client().liveSuggest("{}") }.exceptionOrNull() as CloudException

        assertEquals(429, thrown.status)
        assertEquals(1, server.requestCount)
    }
}
