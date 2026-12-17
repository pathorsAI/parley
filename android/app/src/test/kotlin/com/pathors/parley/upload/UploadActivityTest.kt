package com.pathors.parley.upload

import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.cloud.CloudException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * What the library learns about upload passes it did not start — above all the
 * one a finished meeting leaves running in the background, which no longer
 * reports to the meeting screen — and the guard that lets that pass and the
 * system job's drain overlap without pushing one recording twice.
 */
class UploadActivityTest {

    @get:Rule
    val temporary = TemporaryFolder()

    private val server = MockWebServer()

    @After
    fun tearDown() {
        server.shutdown()
    }

    // ── the pure part ────────────────────────────────────────────────────────

    @Test
    fun `an ended pass stops the spinner, counts, and keeps its result`() {
        val result = DrainResult(uploaded = 1, remaining = 0)
        val ended = UploadActivity(running = true, passes = 4).ended(result)
        assertFalse(ended.running)
        assertEquals(5L, ended.passes)
        assertSame(result, ended.last)
    }

    @Test
    fun `a pass that threw still counts, and forgets the last outcome`() {
        val quota = DrainResult(uploaded = 0, remaining = 1, failure = CloudException(402, "quota"))
        val ended = UploadActivity(running = true, passes = 1, last = quota).ended(null)
        assertFalse(ended.running)
        assertEquals(2L, ended.passes)
        assertNull(ended.last)
        assertFalse("a 402 from an earlier pass is not this one's", ended.waitingForQuota)
    }

    @Test
    fun `a 402 is what the library says the queue waits for`() {
        val quota = DrainResult(uploaded = 0, remaining = 1, failure = CloudException(402, "quota"))
        assertTrue(UploadActivity(last = quota).waitingForQuota)
        val offline = DrainResult(uploaded = 0, remaining = 1, failure = java.io.IOException("offline"))
        assertFalse(UploadActivity(last = offline).waitingForQuota)
        assertFalse(UploadActivity().waitingForQuota)
    }

    @Test
    fun `only an upload that landed or a lost session reloads the cloud library`() {
        assertTrue(UploadActivity(last = DrainResult(uploaded = 1, remaining = 0)).changedLibrary)
        assertTrue(
            UploadActivity(
                last = DrainResult(uploaded = 0, remaining = 1, failure = CloudException(401, "expired")),
            ).changedLibrary,
        )
        assertFalse(
            "a refusal parks it: the queue changed, the library did not",
            UploadActivity(
                last = DrainResult(uploaded = 0, remaining = 1, refused = mapOf("a" to CloudException(413, "x"))),
            ).changedLibrary,
        )
        assertFalse(UploadActivity(last = DrainResult(uploaded = 0, remaining = 1)).changedLibrary)
        assertFalse(UploadActivity().changedLibrary)
    }

    // ── what the uploader reports ────────────────────────────────────────────

    private fun queueWith(id: String): PendingUploadQueue {
        val queue = PendingUploadQueue(temporary.newFolder("PendingUploads"))
        val source = temporary.newFile("$id.ogg").apply { writeBytes(ByteArray(256) { 1 }) }
        queue.enqueue(
            PendingUpload(id = id, title = id, startedAtMs = 1_700_000_000_000, durationMs = 60_000.0),
            source,
        )
        return queue
    }

    private fun uploader(queue: PendingUploadQueue) = MeetingUploader(
        cloud = CloudClient(baseUrl = server.url("/").toString(), tokenProvider = { "token" }),
        queue = queue,
        retryDelay = {},
    )

    private fun respondUploaded(headersDelayMs: Long = 0) {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody("{}")
                .setHeadersDelay(headersDelayMs, TimeUnit.MILLISECONDS),
        ) // PUT audio
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"updatedAt":1}""")) // POST summary + meta
    }

    @Test
    fun `every pass is reported, whoever ran it`() = runBlocking {
        val queue = queueWith(MEETING)
        val uploader = uploader(queue)
        assertEquals(UploadActivity(), uploader.activity.value)
        respondUploaded()

        val result = uploader.drain()

        val activity = uploader.activity.value
        assertFalse(activity.running)
        assertEquals(1L, activity.passes)
        assertEquals(result, activity.last)
        assertTrue(activity.changedLibrary)
    }

    @Test
    fun `a pass under way shows as running`() = runBlocking {
        val uploader = uploader(queueWith(MEETING))
        respondUploaded(headersDelayMs = 500)

        val pass = async(Dispatchers.IO) { uploader.drain() }
        withTimeout(5_000) { while (!uploader.activity.value.running) delay(10) }
        assertEquals(0L, uploader.activity.value.passes)
        pass.await()
        assertFalse(uploader.activity.value.running)
    }

    @Test
    fun `the meeting's pass and the system job's never push one recording twice`() = runBlocking {
        val queue = queueWith(MEETING)
        val uploader = uploader(queue)
        // Slow enough that the second drain arrives while the first is mid-PUT.
        respondUploaded(headersDelayMs = 300)

        val meeting = async(Dispatchers.IO) { uploader.drain() }
        val job = async(Dispatchers.IO) { uploader.drain() }
        val results = listOf(meeting.await(), job.await())

        assertEquals("one PUT and one POST in all", 2, server.requestCount)
        assertEquals(setOf(MEETING), results.flatMap { it.uploadedIds }.toSet())
        assertEquals("exactly one of the two passes uploaded it", 1, results.sumOf { it.uploaded })
        assertEquals(0, queue.count())
        assertEquals(2L, uploader.activity.value.passes)
    }

    private companion object {
        const val MEETING = "meeting"
    }
}
