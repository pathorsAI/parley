package com.pathors.parley.upload

import com.pathors.parley.cloud.CloudClient
import com.pathors.parley.cloud.CloudException
import com.pathors.parley.cloud.CloudJson
import com.pathors.parley.cloud.RecordingMeta
import com.pathors.parley.cloud.RecordingSummary
import com.pathors.parley.cloud.TranscriptSegmentDto
import com.pathors.parley.audio.OggStreamWriter
import com.pathors.parley.kit.BatchJobStatus
import com.pathors.parley.kit.BatchToken
import com.pathors.parley.kit.BatchTranscriber
import com.pathors.parley.kit.PersistedBatchJob
import com.pathors.parley.kit.FileBatchJobStore
import com.pathors.parley.kit.BatchTranscriptResponse
import com.pathors.parley.kit.BatchTranscriptionService
import com.pathors.parley.kit.TranscriptCoverage
import com.pathors.parley.playback.LocalAudioStore
import java.io.File
import java.io.IOException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * A backfill run end to end: transcribe the whole file, push the metadata, and
 * decide what the audio and the retry ledger owe afterwards.
 *
 * The rule that costs real money if it breaks is the accounting one — a
 * hand-triggered run is charged only when a transcription actually completed. A
 * run that dies on a flat network has cost nobody anything and must stay queued
 * for free.
 */
class TranscriptBackfillerTest {

    @get:Rule
    val temporary = TemporaryFolder()

    private val server = MockWebServer()

    /**
     * What the cloud holds for each recording right now — what the automatic
     * path re-reads before it pushes. A recording with no entry here is served
     * as the upload that queued the run would have left it.
     */
    private val cloudMeta = mutableMapOf<String, JsonObject>()

    /** Recordings whose re-read fails, as it would on a flat network or a 5xx. */
    private val unreadable = mutableSetOf<String>()

    /** Recordings the cloud no longer has (deleted while the job ran). */
    private val missing = mutableSetOf<String>()

    @Volatile
    private var posts = 0

    @Before
    fun serveCloud() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val parts = request.path.orEmpty().trim('/').split('/')
                val id = parts.getOrNull(1).orEmpty()
                return when {
                    request.method == "GET" && id in unreadable -> MockResponse().setResponseCode(503)
                    request.method == "GET" && id in missing -> MockResponse().setResponseCode(404)
                    request.method == "GET" && parts.lastOrNull() == "meta" -> MockResponse()
                        .setResponseCode(200)
                        .setBody(cloudMeta.getOrPut(id) { MeetingUploader.buildMeta(pending(id)).raw }.toString())
                    request.method == "POST" -> {
                        posts++
                        MockResponse().setResponseCode(200).setBody("""{"updatedAt":2}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun cloud(): CloudClient = CloudClient(
        baseUrl = server.url("/").toString(),
        tokenProvider = { "session-token" },
    )

    private fun backfiller(
        queue: PendingBackfillQueue,
        ledger: ManualRetryLedger,
        service: BatchTranscriptionService,
        store: LocalAudioStore? = null,
        keep: Boolean = false,
        terms: List<String> = emptyList(),
        levels: suspend (File, List<TranscriptCoverage.Span>) -> List<DoubleArray>? = { _, _ -> null },
    ) = TranscriptBackfiller(
        cloud = cloud(),
        queue = queue,
        ledger = ledger,
        transcriber = BatchTranscriber(service, pollIntervalMs = 1, maxPolls = 5),
        localAudio = store,
        keepsAudioOnPhone = { keep },
        recognitionTerms = { terms },
        gapLevels = levels,
    )

    private fun queue(name: String) = PendingBackfillQueue(temporary.newFolder(name))

    private fun ledger(name: String) = ManualRetryLedger(File(temporary.newFolder(name), "m.json"))

    private fun audio(name: String) =
        temporary.newFile(name).apply { writeBytes(ByteArray(512) { it.toByte() }) }

    private fun pending(id: String) = PendingUpload(
        id = id,
        title = TITLE,
        startedAtMs = 1_700_000_000_000,
        durationMs = 2_953_000.0,
        segments = listOf(
            TranscriptSegmentDto(id = "mix-0", text = "thin", startMs = 0, endMs = 60_000),
        ),
    )

    /** The full transcript the job comes back with. */
    private fun fullTranscript() = BatchTranscriptResponse(
        listOf(
            BatchToken(FIRST_LINE, 0, 1_400_000, 1),
            BatchToken(SECOND_LINE, 1_400_000, 2_953_000, 2),
        )
    )

    /** The `{ summary, meta }` body of the push the run made, past any re-read before it. */
    private fun pushedBody(): JsonObject {
        var request = server.takeRequest()
        while (request.method != "POST") request = server.takeRequest()
        return CloudJson.parseToJsonElement(request.body.readUtf8()) as JsonObject
    }

    // ── the automatic path ───────────────────────────────────────────────────

    @Test
    fun `an automatic run puts the new transcript into the entry`() = runBlocking {
        val queue = queue("auto")
        val ledger = ledger("auto-ledger")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))

        val result = backfiller(queue, ledger, FakeBatch(fullTranscript())).drain()

        assertEquals(1, result.repaired)
        assertNull(result.failure)
        assertEquals("the queue entry is spent", 0, queue.count())

        val body = pushedBody()
        val meta = RecordingMeta(body["meta"] as JsonObject)
        assertEquals(listOf(FIRST_LINE, SECOND_LINE), meta.segments.map { it.text })
        assertEquals(2_953_000.0, meta.durationMs, 0.0)
        assertEquals(TITLE, meta.title)
    }

    /**
     * The batch job is biased toward the personal dictionary, as the live relay
     * was — iOS `MeetingUploader` passes `LexiconStore.recognitionTerms()`.
     */
    @Test
    fun `a run sends the personal dictionary as the batch job's terms`() = runBlocking {
        val queue = queue("terms")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))
        val service = FakeBatch(fullTranscript())

        backfiller(queue, ledger("terms-l"), service, terms = listOf("Parley", "Cerana")).drain()

        assertEquals(listOf("Parley", "Cerana"), service.startedWithTerms)
    }

    /**
     * The run happens minutes or a launch after the upload queued it, and in
     * between the recording may have been renamed from the filing card, moved,
     * and marked as filed. Rebuilding the entry from the queued request put the
     * clock name back over the one the user typed.
     */
    @Test
    fun `an automatic run keeps a rename, a move and the filing flag made since it was queued`() =
        runBlocking {
            val queue = queue("renamed")
            queue.enqueueMoving(BackfillRequest(pending = pending(RECORDING)), audio("a.ogg"))
            cloudMeta[RECORDING] = MeetingUploader.buildMeta(pending(RECORDING))
                .withTitle(RENAMED)
                .withFolderId(MOVED_TO)
                .withFilingSuggested()
                .raw

            val result = backfiller(queue, ledger("renamed-l"), FakeBatch(fullTranscript())).drain()

            assertEquals(1, result.repaired)
            val body = pushedBody()
            val meta = RecordingMeta(body["meta"] as JsonObject)
            val summary = CloudJson.decodeFromJsonElement(RecordingSummary.serializer(), body["summary"]!!)
            assertEquals(listOf(FIRST_LINE, SECOND_LINE), meta.segments.map { it.text })
            assertEquals(RENAMED, meta.title)
            assertEquals(MOVED_TO, meta.folderId)
            assertTrue(meta.filingSuggested)
            assertEquals("the library row says the same", RENAMED, summary.title)
            assertEquals(MOVED_TO, summary.folderId)
            assertEquals(2, summary.speakerCount)
            assertTrue(summary.hasAudio)
        }

    /**
     * What an open recording screen watches to re-read a transcript that
     * landed while it was up (iOS `backfillRevision`).
     */
    @Test
    fun `a landed run is announced, and a failed one is not`() = runBlocking {
        val queue = queue("landed")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))
        val backfiller = backfiller(queue, ledger("landed-l"), FakeBatch(fullTranscript()))
        assertEquals(0, backfiller.landed.value)

        backfiller.drain()
        assertEquals(1, backfiller.landed.value)

        val stuck = queue("landed-stuck")
        stuck.enqueueMoving(BackfillRequest(pending = pending(RECORDING)), audio("b.ogg"))
        unreadable += RECORDING
        val failing = backfiller(stuck, ledger("landed-stuck-l"), FakeBatch(fullTranscript()))
        failing.drain()
        assertEquals(0, failing.landed.value)
    }

    /** Pushing the stale copy is the thing the re-read exists to stop. */
    @Test
    fun `an automatic run that cannot re-read the recording stays queued and pushes nothing`() =
        runBlocking {
            val queue = queue("unread")
            queue.enqueueMoving(BackfillRequest(pending = pending(RECORDING)), audio("a.ogg"))
            unreadable += RECORDING

            val result = backfiller(queue, ledger("unread-l"), FakeBatch(fullTranscript())).drain()

            assertEquals(0, result.repaired)
            assertTrue("${result.failure}", result.failure is CloudException)
            assertEquals(1, queue.count())
            assertEquals("the re-read, and no push", 1, server.requestCount)
        }

    @Test
    fun `a finished run retires the audio on the same terms as an upload`() = runBlocking {
        val queue = queue("retire")
        val store = LocalAudioStore(temporary.newFolder("Audio-retire"))
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))

        backfiller(queue, ledger("retire-l"), FakeBatch(fullTranscript()), store, keep = true)
            .drain()

        assertTrue("the phone keeps its audio, so this is now playable", store.has("rec-1"))
        assertFalse(queue.audioFile("rec-1").exists())
    }

    @Test
    fun `a phone that does not keep audio deletes it once the run is over`() = runBlocking {
        val queue = queue("drop")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))

        backfiller(queue, ledger("drop-l"), FakeBatch(fullTranscript())).drain()

        assertEquals(0L, queue.bytesOnDisk())
    }

    @Test
    fun `a job that came back empty keeps the thin transcript rather than blanking it`() =
        runBlocking {
            // An empty result is not an improvement, and the audio has now been
            // paid for — so the entry leaves the queue without a push.
            val queue = queue("empty")
            queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))

            val result = backfiller(queue, ledger("empty-l"), FakeBatch(BatchTranscriptResponse()))
                .drain()

            assertEquals(1, result.repaired)
            assertEquals(0, queue.count())
            assertEquals("nothing was pushed over the transcript", 0, server.requestCount)
        }

    // ── a recording that has a life of its own ───────────────────────────────

    @Test
    fun `a manual run edits the transcript inside what is already there`() = runBlocking {
        // Speaker names somebody typed, a desktop analysis, a field the phone
        // has never heard of. Rebuilding the entry would be right about the
        // words and would silently throw all of that away.
        val queue = queue("loved")
        val ledger = ledger("loved-l")
        val captured = buildJsonObject {
            put("id", "rec-1")
            put("title", "Pricing call")
            put("source", "live")
            put("createdAt", 1_700_000_000_000)
            put("durationMs", 2_953_000)
            put("folderId", "folder-9")
            put("analyzed", true)
            putJsonObject("speakerNames") { put("mix-0", "Jack") }
            putJsonArray("findings") { repeat(4) { addJsonObject { put("id", "f$it") } } }
            put("brief", "only the desktop writes this")
        }
        val summary = RecordingSummary(
            id = "rec-1",
            title = "Pricing call",
            source = "live",
            createdAt = 1_700_000_000_000.0,
            durationMs = 2_953_000.0,
            findingsCount = 4,
            actionItemsCount = 2,
            hasAudio = true,
            folderId = "folder-9",
        )
        queue.enqueueCopying(
            BackfillRequest(
                pending = pending("rec-1"),
                folderId = "folder-9",
                manualRetries = 1,
                existingMeta = captured,
                existingSummary = summary,
            ),
            audio("a.ogg"),
        )
        // While the job ran: renamed, moved, and offered a filing suggestion.
        cloudMeta["rec-1"] = buildJsonObject {
            captured.forEach { (key, value) -> if (key != "title" && key != "folderId") put(key, value) }
            put("title", FINAL_TITLE)
            put("folderId", ACME_FOLDER)
            put("filingSuggested", true)
            putJsonObject("filingSuggestion") {
                put("title", "Acme pricing")
                putJsonArray("folders") {}
            }
        }

        backfiller(queue, ledger, FakeBatch(fullTranscript())).drain()

        val body = pushedBody()
        val meta = RecordingMeta(body["meta"] as JsonObject)
        val pushedSummary = CloudJson.decodeFromJsonElement(
            RecordingSummary.serializer(),
            body["summary"]!!,
        )

        assertEquals(listOf(FIRST_LINE, SECOND_LINE), meta.segments.map { it.text })
        assertEquals(mapOf("mix-0" to "Jack"), meta.speakerNames)
        assertEquals(4, meta.findingsCount)
        assertTrue(meta.analyzed)
        assertEquals("only the desktop writes this", meta.raw["brief"]?.toString()?.trim('"'))
        // The recording as it is NOW, not as it was when the run was asked for.
        assertEquals(FINAL_TITLE, meta.title)
        assertEquals(ACME_FOLDER, meta.folderId)
        assertTrue(meta.filingSuggested)
        assertEquals("Acme pricing", meta.filingSuggestion?.title)
        assertEquals(FINAL_TITLE, pushedSummary.title)
        assertEquals(ACME_FOLDER, pushedSummary.folderId)
        // The analysis counts belong to the recording, not to the transcript.
        assertEquals(4, pushedSummary.findingsCount)
        assertEquals(2, pushedSummary.speakerCount)
    }

    @Test
    fun `a run for a recording deleted meanwhile pushes nothing and finishes`() = runBlocking {
        val queue = queue("gone")
        val ledger = ledger("gone-l")
        queue.enqueueCopying(
            BackfillRequest(pending = pending(GONE), manualRetries = 1, existingMeta = buildJsonObject { put("id", GONE) }),
            audio("a.ogg"),
        )
        missing += GONE

        val result = backfiller(queue, ledger, FakeBatch(fullTranscript())).drain()

        assertNull(result.failure)
        assertEquals("not resurrected", 0, posts)
        assertEquals(0, queue.count())
    }

    // ── the ledger ───────────────────────────────────────────────────────────

    @Test
    fun `a completed manual run is charged, and only then`() = runBlocking {
        val queue = queue("charge")
        val ledger = ledger("charge-l")
        queue.enqueueCopying(
            BackfillRequest(pending = pending("rec-1"), manualRetries = 1),
            audio("a.ogg"),
        )

        backfiller(queue, ledger, FakeBatch(fullTranscript())).drain()

        assertEquals(1, ledger.read().spentCount("rec-1"))
        assertEquals(2, ledger.read().remaining("rec-1"))
    }

    @Test
    fun `a run that died on a flat network costs nothing and stays queued`() = runBlocking {
        // The cap exists to bound cost and to stop somebody re-rolling the same
        // audio hoping for a different answer — not to punish bad reception.
        val queue = queue("flat")
        val ledger = ledger("flat-l")
        queue.enqueueCopying(
            BackfillRequest(pending = pending("rec-1"), manualRetries = 1),
            audio("a.ogg"),
        )

        val result = backfiller(queue, ledger, FakeBatch(fullTranscript(), failStart = true))
            .drain()

        assertEquals(0, result.repaired)
        assertTrue("${result.failure}", result.failure is IOException)
        assertEquals("nothing spent", 0, ledger.read().spentCount("rec-1"))
        assertEquals("and still queued, with its audio", 1, queue.count())
        assertTrue(queue.audioFile("rec-1").isFile)
    }

    @Test
    fun `an automatic run is never charged to anybody`() = runBlocking {
        val queue = queue("free")
        val ledger = ledger("free-l")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))

        backfiller(queue, ledger, FakeBatch(fullTranscript())).drain()

        assertEquals(0, ledger.read().spentCount("rec-1"))
    }

    @Test
    fun `a job that came back empty is still charged, because it was paid for`() = runBlocking {
        val queue = queue("empty-charge")
        val ledger = ledger("empty-charge-l")
        queue.enqueueCopying(
            BackfillRequest(pending = pending("rec-1"), manualRetries = 1),
            audio("a.ogg"),
        )

        backfiller(queue, ledger, FakeBatch(BatchTranscriptResponse())).drain()

        assertEquals(1, ledger.read().spentCount("rec-1"))
    }

    // ── asking for one ───────────────────────────────────────────────────────

    @Test
    fun `a re-transcription copies the audio the player is reading`() = runBlocking {
        val queue = queue("ask")
        val ledger = ledger("ask-l")
        val stored = audio("in-the-store.ogg")
        val meta = RecordingMeta(
            buildJsonObject {
                put("id", "rec-1")
                put("title", "Pricing call")
                put("durationMs", 600_000)
                put("audio", "audio.ogg")
                put("folderId", "folder-9")
            }
        )

        backfiller(queue, ledger, FakeBatch(fullTranscript()))
            .requestRetranscription(meta, stored)

        assertTrue("moving it would stop playback mid-sentence", stored.isFile)
        val request = queue.request("rec-1")!!
        assertEquals(1, request.manualRetries)
        assertEquals("folder-9", request.folderId)
        assertEquals("rec-1", request.existingRecordingMeta()?.id)
        assertEquals("Pricing call", request.existingSummary?.title)
    }

    @Test
    fun `a spent budget is refused rather than quietly queued`() = runBlocking {
        val queue = queue("spent")
        val ledger = ledger("spent-l")
        repeat(3) { ledger.spend("rec-1") }
        val meta = RecordingMeta(buildJsonObject { put("id", "rec-1"); put("durationMs", 600_000) })

        val thrown = runCatching {
            backfiller(queue, ledger, FakeBatch(fullTranscript()))
                .requestRetranscription(meta, audio("a.ogg"))
        }.exceptionOrNull()

        assertTrue("$thrown", thrown is ManualRetryBudgetSpentException)
        assertEquals(0, queue.count())
    }

    @Test
    fun `asking again while one is queued raises the attempt instead of racing it`() =
        runBlocking {
            val queue = queue("again")
            val ledger = ledger("again-l")
            val meta = RecordingMeta(
                buildJsonObject { put("id", "rec-1"); put("durationMs", 600_000) }
            )
            val runner = backfiller(queue, ledger, FakeBatch(fullTranscript()))

            runner.requestRetranscription(meta, audio("a.ogg"))
            runner.requestRetranscription(meta, audio("b.ogg"))

            assertEquals(1, queue.count())
            assertEquals(2, queue.request("rec-1")?.manualRetries)
        }

    @Test
    fun `what a screen asks before offering the entry point`() = runBlocking {
        val queue = queue("screen")
        val ledger = ledger("screen-l")
        val runner = backfiller(queue, ledger, FakeBatch(fullTranscript()))

        assertEquals(3, runner.retriesRemaining("rec-1"))
        assertFalse(runner.isQueued("rec-1"))

        val meta = RecordingMeta(buildJsonObject { put("id", "rec-1"); put("durationMs", 1_000) })
        runner.requestRetranscription(meta, audio("a.ogg"))

        assertTrue(runner.isQueued("rec-1"))
        assertEquals(1, runner.pendingCount())
    }

    @Test
    fun `forgetting a recording takes its queue entry and its budget with it`() = runBlocking {
        // A deleted recording must not leave a row in a ledger it can never
        // spend, nor an Ogg in a queue that can never push it anywhere.
        val queue = queue("forget")
        val ledger = ledger("forget-l")
        ledger.spend("rec-1")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))

        backfiller(queue, ledger, FakeBatch(fullTranscript())).forget("rec-1")

        assertEquals(0, queue.count())
        assertEquals(0L, queue.bytesOnDisk())
        assertEquals(3, ledger.read().remaining("rec-1"))
    }

    // ── the queue's own protections ──────────────────────────────────────────

    @Test
    fun `a manifest whose blob is gone is discarded instead of wedging the queue`() = runBlocking {
        val queue = queue("orphan")
        queue.enqueueMoving(BackfillRequest(pending = pending(GONE)), audio("a.ogg"))
        queue.audioFile(GONE).delete()
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-ok")), audio("b.ogg"))

        val result = backfiller(queue, ledger("orphan-l"), FakeBatch(fullTranscript())).drain()

        assertEquals("the good one still ran", 1, result.repaired)
        assertEquals(1, result.discarded)
        assertEquals(0, result.remaining)
    }

    @Test
    fun `one failure stops the pass, because the next would fail the same way`() = runBlocking {
        val queue = queue("stop")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-2")), audio("b.ogg"))

        val result = backfiller(
            queue,
            ledger("stop-l"),
            FakeBatch(fullTranscript(), failStart = true),
        ).drain()

        assertEquals(0, result.repaired)
        assertEquals(2, result.remaining)
        assertTrue(result.failure is IOException)
    }

    /**
     * A file the batch route refuses as too large (413) is refused the same way
     * on every pass. Treated like any other failure it stopped the pass at the
     * head of the oldest-first queue, so every backfill behind it waited
     * forever. It is dropped instead, and the pass carries on.
     */
    @Test
    fun `a 413 drops that backfill and the ones behind it still run`() = runBlocking {
        val queue = queue("too-large")
        queue.enqueueMoving(BackfillRequest(pending = pending(BIG_ID)), audio("big.ogg"))
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-ok")), audio("ok.ogg"))

        val service = FakeBatch(fullTranscript(), refuseAsTooLarge = setOf(BIG_ID))
        val result = backfiller(queue, ledger("too-large-l"), service).drain()

        assertNull("a 413 does not stop the pass", result.failure)
        assertEquals("the one behind it ran", 1, result.repaired)
        assertEquals(1, result.discarded)
        assertEquals(0, result.remaining)
        assertFalse("nothing is left to block the queue", queue.has(BIG_ID))
        assertFalse(queue.audioFile(BIG_ID).exists())

        // And the next pass has nothing left to trip over.
        val again = backfiller(queue, ledger("too-large-l2"), service).drain()
        assertNull(again.failure)
        assertEquals(0, again.remaining)
    }

    @Test
    fun `only a 413 counts as a final refusal`() {
        assertTrue(TranscriptBackfiller.isFinalRefusal(CloudException(413, "too large")))
        for (status in listOf(0, 400, 401, 402, 404, 429, 500, 502)) {
            assertFalse("$status", TranscriptBackfiller.isFinalRefusal(CloudException(status, "x")))
        }
        assertFalse(TranscriptBackfiller.isFinalRefusal(IOException("offline")))
    }

    // ── coverage, the thing that queues these in the first place ─────────────

    @Test
    fun `coverage reads a pending upload without needing anything else`() {
        val thin = pending("rec-1")
        val whole = thin.copy(
            segments = listOf(
                TranscriptSegmentDto(id = "mix-0", text = "x", startMs = 0, endMs = 2_953_000),
            )
        )

        assertTrue(TranscriptBackfiller.coverage(thin).needsBackfill())
        assertFalse(TranscriptBackfiller.coverage(whole).needsBackfill())
    }

    @Test
    fun `the tentative tail does not vouch for audio nobody transcribed`() {
        // It is filtered out of the upload for the same reason; a coverage check
        // that counted it would let one unfinished utterance cover an hour.
        val tailed = pending("rec-1").copy(
            segments = listOf(
                TranscriptSegmentDto(id = "mix-tail", text = "guess", startMs = 0, endMs = 2_953_000),
            )
        )

        assertTrue(TranscriptBackfiller.coverage(tailed).needsBackfill())
    }

    // ── what a screen is told (iOS 1.14) ───────────────────────────────────────

    @Test
    fun `a queued request that never ran is waiting with no attempt`() = runBlocking {
        val queue = queue("status-fresh")
        val backfiller = backfiller(queue, ledger("status-fresh-l"), FakeBatch(fullTranscript()))
        assertEquals(BackfillStatus.None, backfiller.status(RECORDING))

        queue.enqueueMoving(BackfillRequest(pending = pending(RECORDING)), audio("a.ogg"))

        assertEquals(BackfillStatus.Queued(lastAttemptAtMs = null), backfiller.status(RECORDING))
    }

    /**
     * A run the system killed looks exactly like this from the next launch: a
     * manifest, nothing running it. What it leaves behind is when it started.
     */
    @Test
    fun `a run that did not land leaves its start time and is waiting, not running`() = runBlocking {
        val queue = queue("status-stuck")
        queue.enqueueMoving(BackfillRequest(pending = pending(RECORDING)), audio("a.ogg"))
        val backfiller = TranscriptBackfiller(
            cloud = cloud(),
            queue = queue,
            ledger = ledger("status-stuck-l"),
            transcriber = BatchTranscriber(FakeBatch(fullTranscript(), failStart = true), pollIntervalMs = 1),
            now = { ATTEMPT_AT },
        )

        backfiller.drain()

        assertEquals(BackfillStatus.Queued(lastAttemptAtMs = ATTEMPT_AT), backfiller.status(RECORDING))
        assertEquals(1, queue.request(RECORDING)?.attemptCount)
        assertTrue("nothing is running it any more", backfiller.running.value.isEmpty())
    }

    @Test
    fun `a run is reported as running exactly while it is alive`() = runBlocking {
        val queue = queue("status-running")
        queue.enqueueMoving(BackfillRequest(pending = pending(RECORDING)), audio("a.ogg"))
        val probe = RunningProbe()
        val backfiller = TranscriptBackfiller(
            cloud = cloud(),
            queue = queue,
            ledger = ledger("status-running-l"),
            transcriber = BatchTranscriber(probe, pollIntervalMs = 1),
        )
        probe.backfiller = backfiller

        backfiller.drain()

        assertEquals(BackfillStatus.Running, probe.seen)
        assertTrue(backfiller.running.value.isEmpty())
    }

    /**
     * A run cut short in the background left its batch job on the cloud; the
     * next drain polls that job rather than uploading the same audio again.
     */
    @Test
    fun `a run resumes the batch job a cut-short run left, without uploading`() = runBlocking {
        val queue = queue("resume")
        val file = audio("a.ogg")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), file)
        val jobs = FileBatchJobStore(temporary.newFolder("resume-jobs"))
        jobs.write("rec-1", PersistedBatchJob("job-left", 512, System.currentTimeMillis()))
        val backfiller = TranscriptBackfiller(
            cloud = cloud(),
            queue = queue,
            ledger = ledger("resume-l"),
            // Any upload would fail, so landing proves there was none.
            transcriber = BatchTranscriber(
                FakeBatch(fullTranscript(), failStart = true),
                pollIntervalMs = 1,
                jobs = jobs,
            ),
        )

        val result = backfiller.drain()

        assertEquals(1, result.repaired)
        assertNull(result.failure)
        assertNull("the job is forgotten once its transcript is in hand", jobs.read("rec-1"))
    }

    @Test
    fun `forgetting a recording forgets its batch job`() = runBlocking {
        val jobs = FileBatchJobStore(temporary.newFolder("forget-jobs"))
        jobs.write("rec-1", PersistedBatchJob("job-left", 512, 1))
        val backfiller = TranscriptBackfiller(
            cloud = cloud(),
            queue = queue("forget"),
            ledger = ledger("forget-l"),
            transcriber = BatchTranscriber(FakeBatch(fullTranscript()), jobs = jobs),
        )

        backfiller.forget("rec-1")

        assertNull(jobs.read("rec-1"))
    }

    @Test
    fun `a settling drain picks up what was queued while a pass ran`() = runBlocking {
        val queue = queue("settle")
        queue.enqueueMoving(BackfillRequest(pending = pending("rec-1")), audio("a.ogg"))
        val late = audio("b.ogg")
        val service = object : BatchTranscriptionService by FakeBatch(fullTranscript()) {
            var enqueued = false
            override suspend fun startBatchJob(
                audio: File,
                diarization: Boolean,
                languageHints: List<String>,
                terms: List<String>,
            ): String {
                if (!enqueued) {
                    enqueued = true
                    queue.enqueueMoving(BackfillRequest(pending = pending("rec-2")), late)
                }
                return "job-1"
            }
        }
        val backfiller = backfiller(queue, ledger("settle-l"), service)

        val result = backfiller.drainUntilSettled()

        assertEquals(0, result.remaining)
        assertEquals(0, queue.count())
    }

    // ── gap-only automatic runs (pathorsAI/parley-internal#109) ────────────────

    /** A real Ogg/Opus file of [seconds] one-second pages, as the recorder writes it. */
    private fun oggAudio(name: String, seconds: Int): File {
        val file = temporary.newFile(name)
        file.outputStream().use { out ->
            val writer = OggStreamWriter(sink = { out.write(it) }, serial = 7)
            repeat(seconds * 50) { writer.append(byteArrayOf(0xFC.toByte(), 0, it.toByte())) }
            writer.finish()
        }
        return file
    }

    /** One minute, live-covered except 20–40 s. */
    private fun gappy(id: String) = PendingUpload(
        id = id,
        title = TITLE,
        startedAtMs = 1_700_000_000_000,
        durationMs = 60_000.0,
        segments = listOf(
            TranscriptSegmentDto(id = "mix-0", speaker = 1, text = "live one", startMs = 0, endMs = 20_000),
            TranscriptSegmentDto(id = "mix-1", speaker = 2, text = "live two", startMs = 40_000, endMs = 60_000),
        ),
    )

    @Test
    fun `an automatic run sends only the gap and merges the words back on the recording's clock`() =
        runBlocking {
            val queue = queue("gap")
            cloudMeta[GAPPY] = MeetingUploader.buildMeta(gappy(GAPPY)).raw
            queue.enqueueMoving(BackfillRequest(pending = gappy(GAPPY)), oggAudio("g.ogg", 60))
            // Slice-relative: the slice starts at 18 s (the page holding 18.5 s).
            val service = FakeBatch(
                BatchTranscriptResponse(
                    listOf(
                        BatchToken("Already heard live.", 500, 1_500, 1),
                        BatchToken(RECOVERED, 3_000, 5_000, 2),
                    )
                )
            )

            val result = backfiller(queue, ledger("gap-l"), service).drain()

            assertEquals(1, result.repaired)
            assertEquals(listOf("rec-gap.gaps.ogg"), service.uploaded)
            assertTrue(
                "the slice is a fraction of the recording",
                service.uploadedBytes.single().size < queueBytesFor(60) / 2,
            )
            val meta = RecordingMeta(pushedBody()["meta"] as JsonObject)
            assertEquals(listOf("live one", RECOVERED, "live two"), meta.segments.map { it.text })
            val recovered = meta.segments[1]
            assertEquals(21_000L to 23_000L, recovered.startMs to recovered.endMs)
            assertEquals("indexed before the dedup dropped the first", "gapfill-21000-1", recovered.id)
            assertEquals("a fresh diarization's numbering is not trusted", 0, recovered.speaker)
            assertEquals("live speakers untouched", listOf(1, 2), listOf(meta.segments[0].speaker, meta.segments[2].speaker))
            assertEquals("the recording's duration, not the job's", 60_000.0, meta.durationMs, 0.0)
            assertEquals("slice and audio are gone", 0L, queue.bytesOnDisk())
            assertEquals(0, queue.count())
        }

    @Test
    fun `an automatic run whose gaps are only pauses sends nothing and finishes`() = runBlocking {
        val queue = queue("pauses")
        val pending = gappy("rec-p").copy(
            segments = listOf(
                TranscriptSegmentDto(id = "mix-0", text = "a", startMs = 0, endMs = 30_000),
                TranscriptSegmentDto(id = "mix-1", text = "b", startMs = 34_000, endMs = 60_000),
            ),
        )
        queue.enqueueMoving(BackfillRequest(pending = pending), oggAudio("p.ogg", 60))
        val service = FakeBatch(fullTranscript())

        val result = backfiller(queue, ledger("pauses-l"), service).drain()

        assertEquals(1, result.repaired)
        assertTrue("no STT at all", service.uploaded.isEmpty())
        assertEquals("no re-read, no push", 0, server.requestCount)
        assertEquals(0, queue.count())
        assertEquals(0L, queue.bytesOnDisk())
    }

    @Test
    fun `gap words the live transcript already has push nothing`() = runBlocking {
        val queue = queue("dup")
        cloudMeta[DUPLICATE] = MeetingUploader.buildMeta(gappy(DUPLICATE)).raw
        queue.enqueueMoving(BackfillRequest(pending = gappy(DUPLICATE)), oggAudio("d.ogg", 60))
        val service = FakeBatch(BatchTranscriptResponse(listOf(BatchToken("Heard live.", 500, 1_500, 1))))

        val result = backfiller(queue, ledger("dup-l"), service).drain()

        assertEquals(1, result.repaired)
        assertEquals(1, service.uploaded.size)
        assertEquals("nothing posted", 0, posts)
        assertEquals(0, queue.count())
    }

    @Test
    fun `a recording with no live transcript is transcribed whole`() = runBlocking {
        val queue = queue("bare")
        queue.enqueueMoving(
            BackfillRequest(pending = gappy("rec-bare").copy(segments = emptyList())),
            oggAudio("b.ogg", 10),
        )
        val service = FakeBatch(fullTranscript())

        backfiller(queue, ledger("bare-l"), service).drain()

        assertEquals(listOf("rec-bare.ogg"), service.uploaded)
        val meta = RecordingMeta(pushedBody()["meta"] as JsonObject)
        assertEquals(listOf(FIRST_LINE, SECOND_LINE), meta.segments.map { it.text })
    }

    @Test
    fun `a manual run stays whole-file even with gaps to fill`() = runBlocking {
        val queue = queue("manual-gap")
        queue.enqueueCopying(
            BackfillRequest(pending = gappy("rec-m"), manualRetries = 1),
            oggAudio("m.ogg", 60),
        )
        val service = FakeBatch(fullTranscript())

        backfiller(queue, ledger("manual-gap-l"), service).drain()

        assertEquals(listOf("rec-m.ogg"), service.uploaded)
    }

    /** Levels for the gappy recording's one planned range (18.5–41.5 s): loud, except [silentMs]. */
    private fun gappyLevels(silentMs: LongRange): List<DoubleArray> =
        listOf(DoubleArray(1_150) { if (18_500L + it * 20L in silentMs) -100.0 else -20.0 })

    @Test
    fun `an automatic run whose gap is silent measures it, sends nothing and finishes`() = runBlocking {
        val queue = queue("silent")
        queue.enqueueMoving(BackfillRequest(pending = gappy("rec-s")), oggAudio("s.ogg", 60))
        val service = FakeBatch(fullTranscript())
        val asked = mutableListOf<List<TranscriptCoverage.Span>>()

        val result = backfiller(queue, ledger("silent-l"), service, levels = { _, ranges ->
            asked += ranges
            gappyLevels(20_000L until 40_000L)
        }).drain()

        assertEquals(listOf(listOf(TranscriptCoverage.Span(18_500, 41_500))), asked)
        assertEquals(1, result.repaired)
        assertTrue("no STT at all", service.uploaded.isEmpty())
        assertEquals("no re-read, no push", 0, server.requestCount)
        assertEquals(0, queue.count())
        assertEquals(0L, queue.bytesOnDisk())
    }

    @Test
    fun `an automatic run sends only the spoken part of a partly silent gap`() = runBlocking {
        val queue = queue("part")
        cloudMeta["rec-q"] = MeetingUploader.buildMeta(gappy("rec-q")).raw
        queue.enqueueMoving(BackfillRequest(pending = gappy("rec-q")), oggAudio("q.ogg", 60))
        val service = FakeBatch(BatchTranscriptResponse(listOf(BatchToken(RECOVERED, 3_000, 5_000, 2))))

        // 20–25 s spoken, 25–40 s silent: only 18.5–26.5 s is cut.
        backfiller(queue, ledger("part-l"), service, levels = { _, _ -> gappyLevels(25_000L until 40_000L) }).drain()

        assertEquals(listOf("rec-q.gaps.ogg"), service.uploaded)
        assertTrue(
            "about 9 s of pages, not the 24 s of the whole gap",
            service.uploadedBytes.single().size < queueBytesFor(12),
        )
    }

    @Test
    fun `levels that cannot be read send the planned gap unchanged`() = runBlocking {
        val queue = queue("unread")
        cloudMeta["rec-u"] = MeetingUploader.buildMeta(gappy("rec-u")).raw
        queue.enqueueMoving(BackfillRequest(pending = gappy("rec-u")), oggAudio("u.ogg", 60))
        val service = FakeBatch(BatchTranscriptResponse(listOf(BatchToken(RECOVERED, 3_000, 5_000, 2))))

        backfiller(queue, ledger("unread-l"), service, levels = { _, _ -> null }).drain()

        assertEquals(listOf("rec-u.gaps.ogg"), service.uploaded)
        assertTrue(
            "the whole 18.5–41.5 s gap",
            service.uploadedBytes.single().size > queueBytesFor(20),
        )
    }

    @Test
    fun `whole-file and manual runs never measure levels`() = runBlocking {
        val queue = queue("no-levels")
        queue.enqueueMoving(
            BackfillRequest(pending = gappy("rec-w").copy(segments = emptyList())),
            oggAudio("w.ogg", 10),
        )
        queue.enqueueCopying(BackfillRequest(pending = gappy("rec-n"), manualRetries = 1), oggAudio("n.ogg", 60))
        var asked = 0

        backfiller(queue, ledger("no-levels-l"), FakeBatch(fullTranscript()), levels = { _, _ ->
            asked++
            null
        }).drain()

        assertEquals(0, asked)
    }

    @Test
    fun `forgetting a recording forgets its gap job too`() = runBlocking {
        val jobs = FileBatchJobStore(temporary.newFolder("forget-gap-jobs"))
        jobs.write(TranscriptBackfiller.gapJobKey("rec-1"), PersistedBatchJob("job-gap", 512, 1))
        val backfiller = TranscriptBackfiller(
            cloud = cloud(),
            queue = queue("forget-gap"),
            ledger = ledger("forget-gap-l"),
            transcriber = BatchTranscriber(FakeBatch(fullTranscript()), jobs = jobs),
        )

        backfiller.forget("rec-1")

        assertNull(jobs.read("rec-1#gaps"))
    }

    /** What a [seconds]-long recording of the test's packets weighs. */
    private fun queueBytesFor(seconds: Int): Int = oggAudio("size-$seconds.ogg", seconds).length().toInt()

    private companion object {
        const val RECOVERED = "Recovered words."
        const val ATTEMPT_AT = 1_700_000_123_000L
        const val RECORDING = "rec-renamed"
        const val RENAMED = "Acme renewal terms"
        const val MOVED_TO = "folder-3"
        const val FINAL_TITLE = "Acme pricing, final"
        const val ACME_FOLDER = "folder-acme"
        const val GONE = "rec-gone"
        const val TITLE = "Renewal terms"
        const val GAPPY = "rec-gap"
        const val DUPLICATE = "rec-dup"

        /** The two runs the batch job comes back with. */
        const val FIRST_LINE = "Every word of it."
        const val SECOND_LINE = "All of it."
    }
}

/**
 * Stands in for the cloud's batch endpoints. The job settles on the first poll;
 * what varies is what comes back and whether the upload gets there at all.
 */
private class FakeBatch(
    private val transcript: BatchTranscriptResponse,
    private val failStart: Boolean = false,
    /** Recording ids whose upload the cloud answers 413. */
    private val refuseAsTooLarge: Set<String> = emptySet(),
) : BatchTranscriptionService {

    override suspend fun startBatchJob(
        audio: File,
        diarization: Boolean,
        languageHints: List<String>,
        terms: List<String>,
    ): String {
        if (failStart) throw IOException("no route to host")
        if (audio.nameWithoutExtension in refuseAsTooLarge) {
            throw CloudException(413, "payload too large", code = "payload_too_large")
        }
        startedWithTerms = terms
        uploaded += audio.name
        uploadedBytes += audio.readBytes()
        return "job-1"
    }

    /** The name of every file a job was started from, and its bytes at the time. */
    val uploaded = mutableListOf<String>()
    val uploadedBytes = mutableListOf<ByteArray>()

    /** The `terms` the last job was created with. */
    var startedWithTerms: List<String>? = null

    override suspend fun batchJobStatus(id: String): BatchJobStatus =
        BatchJobStatus(status = "completed", durationMs = 2_953_000.0)

    override suspend fun batchTranscript(id: String): BatchTranscriptResponse = transcript

    override suspend fun deleteBatchJob(id: String) = Unit
}

/** Records what the backfiller says about the recording while its run is under way. */
private class RunningProbe : BatchTranscriptionService {
    lateinit var backfiller: TranscriptBackfiller
    var seen: BackfillStatus? = null

    override suspend fun startBatchJob(
        audio: File,
        diarization: Boolean,
        languageHints: List<String>,
        terms: List<String>,
    ): String {
        seen = backfiller.status("rec-renamed")
        throw IOException("stop here")
    }

    override suspend fun batchJobStatus(id: String): BatchJobStatus =
        BatchJobStatus(status = "completed", durationMs = 0.0)

    override suspend fun batchTranscript(id: String): BatchTranscriptResponse = BatchTranscriptResponse(emptyList())

    override suspend fun deleteBatchJob(id: String) = Unit
}

private const val BIG_ID = "rec-big"
