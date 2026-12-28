package com.pathors.parley.cloud

import com.pathors.parley.kit.AiTask
import com.pathors.parley.kit.BatchJobStatus
import com.pathors.parley.kit.BatchTranscriptResponse
import com.pathors.parley.kit.BatchTranscriptionService
import com.pathors.parley.kit.ChatCompletions
import com.pathors.parley.kit.ChatGate
import com.pathors.parley.kit.CloudMeetingDraft
import com.pathors.parley.kit.CloudChat
import com.pathors.parley.kit.HttpStatusFailure
import com.pathors.parley.kit.MeetingDraftJson
import com.pathors.parley.kit.CloudDictionaryEntry
import com.pathors.parley.kit.DictionaryPullResponse
import com.pathors.parley.kit.DictionaryPushResponse
import com.pathors.parley.kit.DictionarySyncTransport
import com.pathors.parley.kit.AppSignature
import com.pathors.parley.kit.ParleyClientHeader
import com.pathors.parley.kit.UpdateRequired
import com.pathors.parley.kit.ParleyStreamProtocol
import com.pathors.parley.kit.RetryAfter
import com.pathors.parley.util.deleteQuietly
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.time.Instant
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/**
 * JSON codec for every cloud call.
 *
 * - `ignoreUnknownKeys`: the backend adds fields (llmTokensUsed, activeOrganizationId …)
 *   without a client release.
 * - `explicitNulls = false`: null properties are OMITTED on encode, matching
 *   Swift's synthesized `encodeIfPresent`. This is what keeps the pushed summary
 *   byte-identical to the one iOS sends.
 * - `encodeDefaults = true`: a field that happens to equal its default (e.g.
 *   `findingsCount = 0`) must still be sent — it is part of the contract.
 */
val CloudJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = true
    isLenient = false
}

/**
 * The process-wide OkHttp client. One instance means one connection pool and one
 * dispatcher for auth, sync and uploads.
 *
 * No overall call timeout: a pending-upload PUT can legitimately take minutes on
 * a bad connection, and the read/write timeouts already bound a *stalled* socket.
 *
 * Every request through it carries `X-Parley-Client` ([ParleyClientHeader]):
 * the interceptor is on the client rather than in [CloudClient.execute] so
 * that the sign-out in `AuthManager`, which builds its own request, and any
 * client derived with `newBuilder()` (the batch upload's) inherit it too.
 * `X-Parley-Signature` ([AppSignature]) rides the same way.
 */
object ParleyHttp {
    val shared: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(5, TimeUnit.MINUTES)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(true)
            .addInterceptor(ParleyClientHeader.interceptor)
            // `X-Parley-Signature` (see AppSignature): signs only requests to
            // the cloud host, and only in builds that carry the key. On the
            // client for the same reason as the header above.
            .addInterceptor(AppSignature.interceptor)
            // `426 app_update_required` from the cloud raises the app-wide
            // update prompt (see UpdateRequired). Observes only: the caller
            // still gets the response, body and all.
            .addInterceptor(UpdateRequired.interceptor)
            .build()
    }
}

/**
 * A non-2xx cloud response.
 *
 * The 401/403 discipline is the same on every Parley client: **401 means the
 * session is dead** (the caller signs out), **403 is resource-level** — signed in
 * but not allowed — and must NOT clear auth, or the next 403 would log the user
 * out. 402 means the hosted quota is exhausted; the request is not retryable
 * until the period resets.
 *
 * [status] is 0 for a failure that never reached HTTP (a malformed callback,
 * a body that would not parse).
 */
class CloudException(
    val status: Int,
    override val message: String,
    /** The backend's own error code (`{ code }` from Better Auth, `{ error }` from the worker). */
    val code: String? = null,
    /** The response's `Retry-After`, in milliseconds, when it sent one (a 429 does). */
    override val retryAfterMs: Long? = null,
) : IOException(message), HttpStatusFailure {
    override val httpStatus: Int get() = status
    override val errorCode: String? get() = code

    val isAuthExpired: Boolean get() = status == 401
    val isForbidden: Boolean get() = status == 403
    val isQuotaExhausted: Boolean get() = status == 402
    val isNotFound: Boolean get() = status == 404

    /** A multipart upload id the server no longer knows (404 `no_such_upload`): start a new upload. */
    val isNoSuchUpload: Boolean get() = status == 404 && code == NO_SUCH_UPLOAD

    /** A multipart `complete` the server could not assemble (400 `invalid_parts`). */
    val isInvalidParts: Boolean get() = status == 400 && code == INVALID_PARTS

    /**
     * A batch upload longer than hosted transcription accepts (413
     * `audio_too_long`; see `HostedUploadLimit`). The plain 413 `too_large` is
     * the byte cap, a different refusal.
     */
    val isAudioTooLong: Boolean get() = status == 413 && code == AUDIO_TOO_LONG

    /**
     * [CloudClient.deleteAccount] was refused because the account still owns at
     * least one shared organization.
     *
     * Its own flag rather than a generic 409, because it is the one deletion
     * failure the user can actually act on — the backend refuses on purpose
     * (cloud `src/index.ts`, `DELETE /me`): silently removing a shared workspace
     * would take its other members' recordings with it. The workspace has to be
     * transferred or deleted first, which today means the desktop app.
     */
    val ownsOrganizations: Boolean
        get() = status == 409 && code == OWNED_ORGANIZATIONS

    /**
     * Whether retrying the very same request could plausibly succeed: server
     * faults, rate limiting and request timeouts. A 4xx is otherwise the client's
     * fault and would fail identically forever.
     */
    val isRetryable: Boolean
        get() = status == 0 || status >= 500 || status == 408 || status == 429

    override fun toString(): String = "CloudException(status=$status, code=$code, message=$message)"

    companion object {
        /** The worker's `{ error }` value behind [ownsOrganizations]. */
        const val OWNED_ORGANIZATIONS = "owned_organizations"

        /** The worker's `{ error }` value behind [isNoSuchUpload]. */
        const val NO_SUCH_UPLOAD = "no_such_upload"

        /** The worker's `{ error }` value behind [isInvalidParts]. */
        const val INVALID_PARTS = "invalid_parts"

        /** The worker's `{ error }` value behind [isAudioTooLong]. */
        const val AUDIO_TOO_LONG = "audio_too_long"
    }
}

/**
 * HTTP client for the Parley cloud. Call-for-call the same contract as iOS
 * `ParleyKit/CloudClient.swift` and the desktop's `src/lib/cloud/{client,sync}.ts`
 * — the OSS app only ever speaks to the cloud over this public API.
 *
 * Scope note: this is the phone's slice of the contract — identity, usage,
 * personal recordings, folders, the organization calls the library needs
 * (list, read, delete, re-file, share into), and the three onboarding needs to
 * land a new account in a team (create one, list my invitations, accept one).
 * Managing an organization — inviting, roles, renaming, deleting — stays on
 * the desktop.
 *
 * @param tokenProvider the current bearer token, re-read per request so a
 *   sign-out mid-flight is honoured. A null token sends no `Authorization`
 *   header at all — deliberately, because `GET /me` answers `{ user: null }`
 *   with a 200 in that case, which is how "am I signed in?" is asked.
 * @param onUnauthorized invoked exactly when a 401 comes back, before the
 *   [CloudException] is thrown, with the token *that request* carried (null
 *   when it carried none). Wire it to `AuthManager::clearSessionIfMatches`: a
 *   request still in flight from before a sign-out and a fresh sign-in must
 *   not sign the new session out with its stale 401.
 */
class CloudClient(
    baseUrl: String = DEFAULT_BASE_URL,
    private val http: OkHttpClient = ParleyHttp.shared,
    private val tokenProvider: suspend () -> String?,
    private val onUnauthorized: suspend (rejectedToken: String?) -> Unit = {},
) : BatchTranscriptionService, ChatCompletions, DictionarySyncTransport {
    private val base: HttpUrl = baseUrl.trimEnd('/').toHttpUrl()

    /**
     * The same connection pool with one whole-call bound, for `POST /stt/batch`.
     *
     * [ParleyHttp.shared] deliberately has no call timeout, because a queued
     * upload may legitimately take minutes. A batch job is different: the
     * request does not finish when the last byte is written — the cloud has to
     * ingest and store the blob before it answers, which is a *read* wait after
     * a long *write*, and the shared 60-second read timeout would give up on a
     * large file that is doing nothing wrong. 300 seconds for the whole call is
     * what iOS `CloudClient.batchUploadTimeout` allows.
     */
    private val batchUploadHttp: OkHttpClient by lazy {
        http.newBuilder()
            .callTimeout(BATCH_UPLOAD_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    // ── identity / usage ─────────────────────────────────────────────────────

    /** `GET /me`. Null when the token is missing or expired (a 200, not an error). */
    suspend fun me(): CloudUser? =
        CloudJson.decodeFromString(MeResponse.serializer(), getText(url("me"))).user

    /** `GET /me/usage` — plan + metered balances. Creates a default grant on first read. */
    suspend fun usage(): HostedQuota =
        CloudJson.decodeFromString(HostedQuota.serializer(), getText(url("me", "usage")))

    /**
     * `POST /auth/sign-out` — revoke the session server-side. Prefer
     * `AuthManager.signOut()`, which clears the local token first and then calls
     * this best-effort; a failed revoke must not leave the app looking signed in.
     */
    suspend fun signOut() {
        execute(Request.Builder().url(url("auth", "sign-out")).post(EMPTY_BODY)) { }
    }

    /**
     * `DELETE /me` — permanently erase the account: the user row and everything
     * that cascades from it (sessions, linked providers, usage, memberships,
     * personal folders) plus every recording blob under this user's R2 prefixes.
     * Irreversible; there is no undo and no tombstone to restore from.
     *
     * The session token is dead the moment this returns, so the caller must clear
     * local auth (and anything still queued for upload) rather than sign out.
     *
     * Throws [CloudException] with [CloudException.ownsOrganizations] when the
     * account still owns a shared organization — a refusal to explain, not a
     * failure to retry. Same contract as iOS `CloudClient.deleteAccount()`.
     */
    suspend fun deleteAccount() {
        execute(Request.Builder().url(url("me")).delete()) { }
    }

    // ── recordings (personal) ────────────────────────────────────────────────

    /** `GET /recordings` — this account's non-deleted personal recordings. */
    suspend fun listRecordings(): List<RecordingSummary> =
        CloudJson.decodeFromString(RecordingsResponse.serializer(), getText(url("recordings")))
            .recordings

    /** `GET /recordings/{id}/meta` — the full entry JSON, unknown fields preserved. */
    suspend fun recordingMeta(id: String): RecordingMeta {
        val text = getText(url("recordings", id, "meta"))
        return parseMeta(text)
    }

    /**
     * An entry JSON into a [RecordingMeta], on [Dispatchers.Default]: a long
     * meeting's meta is megabytes of segments, and the callers are screens on
     * the main dispatcher.
     */
    private suspend fun parseMeta(text: String): RecordingMeta = withContext(Dispatchers.Default) {
        val element = runCatching { CloudJson.parseToJsonElement(text) }.getOrNull()
        val obj = element as? JsonObject
            ?: throw CloudException(0, "bad_meta_json", code = "bad_meta_json")
        RecordingMeta(obj)
    }

    /**
     * `GET /recordings/{id}/audio` — stream the Ogg/Opus blob straight to
     * [destination]. Written to a sibling `.part` file and renamed on success, so
     * an interrupted download never leaves a half file that looks playable.
     *
     * [onProgress] is called as bytes land, with the running total and the
     * `Content-Length` the server declared (**-1 when it declared none**, which
     * a chunked response legitimately does). It is invoked from the IO thread
     * doing the copy, so a UI caller has to hop back itself, and it is called at
     * most once per [PROGRESS_INTERVAL_BYTES] rather than per read — a callback
     * that recomposes a screen 20,000 times for a 40 MB file is a stutter, not
     * progress. The final call always reports the true total, so a progress bar
     * finishes at exactly 1.
     */
    suspend fun downloadAudio(
        id: String,
        destination: File,
        onProgress: ((bytesRead: Long, totalBytes: Long) -> Unit)? = null,
    ) {
        execute(Request.Builder().url(url("recordings", id, "audio")).get()) { response ->
            withContext(Dispatchers.IO) {
                destination.parentFile?.mkdirs()
                val part = File(destination.parentFile, destination.name + ".part")
                val body = response.body ?: throw CloudException(0, "empty_audio_response")
                val expected = body.contentLength()
                try {
                    body.byteStream().use { input ->
                        part.outputStream().use { output ->
                            copyReporting(input, output, expected, onProgress)
                        }
                    }
                } catch (e: Throwable) {
                    // The `.part` file is the whole point: a cancelled or broken
                    // download must not survive as something a later run could
                    // mistake for a complete blob.
                    part.deleteQuietly()
                    throw e
                }
                if (destination.exists()) destination.deleteQuietly()
                if (!part.renameTo(destination)) {
                    part.copyTo(destination, overwrite = true)
                    part.deleteQuietly()
                }
            }
        }
    }

    private fun copyReporting(
        input: InputStream,
        output: OutputStream,
        expected: Long,
        onProgress: ((Long, Long) -> Unit)?,
    ) {
        if (onProgress == null) {
            input.copyTo(output)
            return
        }
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        var total = 0L
        var reported = 0L
        onProgress(0L, expected)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            output.write(buffer, 0, read)
            total += read
            if (total - reported >= PROGRESS_INTERVAL_BYTES) {
                reported = total
                onProgress(total, expected)
            }
        }
        onProgress(total, if (expected >= 0) expected else total)
    }

    /**
     * `PUT /recordings/{id}/audio` with the raw file as the body
     * (`Content-Type: audio/ogg`).
     *
     * ORDER MATTERS: audio is uploaded BEFORE [pushRecording], on every client.
     * A summary row claiming `hasAudio` before its blob exists would 404 the
     * download on another device — and the push is what records the blob's size.
     */
    suspend fun uploadAudio(id: String, ogg: File) {
        val body = ogg.asRequestBody(AUDIO_OGG)
        execute(Request.Builder().url(url("recordings", id, "audio")).put(body)) { }
    }

    // ── multipart audio upload (files too big for one PUT) ───────────────────
    //
    // Cloudflare's edge refuses a request body over 100 MB with its own HTML 413
    // before the Worker runs, and a live meeting passes that at about nine hours
    // (~10.8 MB/h of Ogg/Opus) — a 14 h meeting could never leave the phone
    // (#755). Bigger files go up in parts instead; see `MeetingUploader`.

    /** `POST /recordings/{id}/audio/multipart` — open a multipart upload of the audio. */
    suspend fun startAudioMultipart(id: String): AudioMultipartStart {
        val request = Request.Builder()
            .url(url("recordings", id, "audio", "multipart"))
            .post(EMPTY_BODY)
        val text = execute(request) { response -> bodyText(response) }
        return CloudJson.decodeFromString(AudioMultipartStart.serializer(), text)
    }

    /**
     * `PUT /recordings/{id}/audio/multipart/{uploadId}/{partNumber}` — the bytes
     * `[offset, offset + length)` of [file], streamed straight from disk (never
     * buffered whole) with an exact `Content-Length`, which the server requires.
     *
     * 408 means the body arrived cut short and is worth sending again; 404 with
     * `no_such_upload` means the upload id is gone and the upload has to start
     * over ([CloudException.isNoSuchUpload]).
     */
    suspend fun uploadAudioPart(
        id: String,
        uploadId: String,
        partNumber: Int,
        file: File,
        offset: Long,
        length: Long,
    ): AudioPart {
        val request = Request.Builder()
            .url(url("recordings", id, "audio", "multipart", uploadId, partNumber.toString()))
            .put(FileRangeRequestBody(file, offset, length, OCTET_STREAM))
        val text = execute(request) { response -> bodyText(response) }
        return CloudJson.decodeFromString(AudioPart.serializer(), text)
    }

    /**
     * `POST /recordings/{id}/audio/multipart/{uploadId}/complete` with
     * `{ parts }`. Returns the stored object's size when the server says.
     * 400 `invalid_parts` and 404 `no_such_upload` both mean this upload cannot
     * be finished and has to start over.
     */
    suspend fun completeAudioMultipart(id: String, uploadId: String, parts: List<AudioPart>): Long? {
        val payload = CloudJson.encodeToString(AudioMultipartParts.serializer(), AudioMultipartParts(parts))
        val request = Request.Builder()
            .url(url("recordings", id, "audio", "multipart", uploadId, "complete"))
            .post(payload.toRequestBody(APPLICATION_JSON))
        val text = execute(request) { response -> bodyText(response) }
        return runCatching {
            CloudJson.decodeFromString(AudioMultipartComplete.serializer(), text).size
        }.getOrNull()
    }

    /** `DELETE /recordings/{id}/audio/multipart/{uploadId}` — abort; idempotent server-side. */
    suspend fun abortAudioMultipart(id: String, uploadId: String) {
        execute(Request.Builder().url(url("recordings", id, "audio", "multipart", uploadId)).delete()) { }
    }

    /**
     * `POST /recordings/{id}` with `{ summary, meta }` — an idempotent upsert
     * keyed by the recording's UUID. Returns the server's `updatedAt` (epoch ms).
     */
    suspend fun pushRecording(id: String, summary: RecordingSummary, meta: RecordingMeta): Double? {
        val payload = buildString {
            append("{\"summary\":")
            append(CloudJson.encodeToString(RecordingSummary.serializer(), summary))
            append(",\"meta\":")
            append(meta.raw.toString())
            append("}")
        }
        val request = Request.Builder()
            .url(url("recordings", id))
            .post(payload.toRequestBody(APPLICATION_JSON))
        val text = execute(request) { response -> bodyText(response) }
        return runCatching {
            CloudJson.decodeFromString(PushResponse.serializer(), text).updatedAt
        }.getOrNull()
    }

    /** `DELETE /recordings/{id}` — tombstone the row and drop its blobs. */
    suspend fun deleteRecording(id: String) {
        execute(Request.Builder().url(url("recordings", id)).delete()) { }
    }

    /**
     * File a personal recording under [folderId] (null = the personal root).
     *
     * There is no folder endpoint for a personal recording: the folder is a
     * field of the entry, so moving one is a full re-push of the meta the cloud
     * already holds with that one field changed — iOS `LibraryView.moveToFolder`
     * and the desktop's `useRefile` do the same. See [editRecording].
     *
     * @param summary the library card, when the caller has one; derived from the
     *   meta otherwise (the detail screen fetches nothing else).
     */
    suspend fun refileRecording(
        id: String,
        folderId: String?,
        summary: RecordingSummary? = null,
    ) {
        editRecording(id, summary) { it.withFolderId(folderId) }
    }

    /**
     * One read-modify-write against a personal recording's entry: re-read the
     * meta, apply [edit], and push the edited meta with its summary. Returns the
     * meta that was pushed.
     *
     * The meta is re-read rather than taken from the caller so that a field
     * another device wrote since the caller last looked (a desktop analysis, a
     * rename) survives the edit. Every edit a phone makes to a recording — a
     * move, a rename, the filing suggestion's answer — goes through here, as
     * one write: two writes in a row would each read the meta and push it back,
     * and the second would carry a copy read before the first landed.
     *
     * The summary's title and folder follow the edited meta, so the library row
     * and the transcript never disagree about what the recording is called or
     * where it lives. Hand-built rather than through [pushRecording] because the
     * folder has to be explicit — un-filing puts `"folderId": null` in the
     * summary, the way the desktop's `buildSummary` always does, and [CloudJson]
     * omits nulls on encode; a summary that merely lacked the key would be read
     * by a merging server as "no change". `updatedAt` is dropped: it is the
     * server's write clock, and echoing the old value back would be asking the
     * server to date this write in the past.
     */
    suspend fun editRecording(
        id: String,
        summary: RecordingSummary? = null,
        edit: (RecordingMeta) -> RecordingMeta,
    ): RecordingMeta = checkNotNull(editRecordingIf(id, summary, edit))

    /**
     * [editRecording], except that [edit] may decline: returning null from it
     * pushes nothing and returns null. For an edit whose precondition is only
     * knowable from the fresh meta — the filing pass persisting its suggestion
     * unless another device has already spent one on the recording.
     *
     * The read and the push happen under [RecordingMetaLocks], so two edits
     * this process makes to one recording at once land one after the other
     * instead of the second erasing the first.
     */
    suspend fun editRecordingIf(
        id: String,
        summary: RecordingSummary? = null,
        edit: (RecordingMeta) -> RecordingMeta?,
    ): RecordingMeta? = RecordingMetaLocks.withLock(id) {
        val meta = edit(recordingMeta(id)) ?: return@withLock null
        val base = summary ?: RecordingSummary.fromMeta(meta)
        val card = base.copy(title = meta.title.ifEmpty { base.title }, updatedAt = null)
        val summaryJson = CloudJson.encodeToJsonElement(RecordingSummary.serializer(), card)
            .let { it as JsonObject }
            .let { encoded ->
                buildJsonObject {
                    encoded.forEach { (key, value) -> if (key != FOLDER_ID) put(key, value) }
                    put(FOLDER_ID, meta.folderId?.let(::JsonPrimitive) ?: JsonNull)
                }
            }
        val payload = buildJsonObject {
            put("summary", summaryJson)
            put("meta", meta.raw)
        }
        postJson(url("recordings", id), payload)
        meta
    }

    /**
     * `POST /recordings/{id}/share` — a server-side COPY of a personal recording
     * into an organization, optionally straight into one of its folders. The
     * personal original is untouched.
     *
     * "Move to organization" is this followed by [deleteRecording], in that
     * order and never the other: a failure half-way must leave the original
     * where it was (the desktop's `moveRecordingToOrg`, iOS `shareToOrg`).
     *
     * Not idempotent: the server mints a new org-side id per call, so a retry
     * after a lost response makes a second copy. Callers retry only what they
     * know did not land.
     */
    suspend fun shareRecording(id: String, orgId: String, folderId: String? = null) {
        val payload = buildJsonObject {
            put("orgId", JsonPrimitive(orgId))
            if (folderId != null) put(FOLDER_ID, JsonPrimitive(folderId))
        }
        postJson(url("recordings", id, "share"), payload)
    }

    // ── folders (personal) ───────────────────────────────────────────────────

    /**
     * `GET /folders` — this account's folders. May include org folders on some
     * backends; callers that want the personal ones filter on
     * [CloudFolder.orgId], as iOS does.
     */
    suspend fun listFolders(): List<CloudFolder> =
        CloudJson.decodeFromString(FoldersResponse.serializer(), getText(url("folders"))).folders

    /**
     * `POST /folders` — create a personal folder.
     *
     * The id is minted here, not by the server, matching the desktop's
     * `createCloudFolder` and iOS `createFolder`: personal folders are a registry
     * every device mirrors, so the id a device writes into a recording's meta has
     * to be the id the row gets. That also makes the call idempotent — a retry
     * after a timeout re-syncs the same folder instead of leaving a duplicate.
     *
     * The response body is used when it is a `{ folder }` envelope and ignored
     * otherwise (the desktop never reads it): the request succeeded, so the row
     * that was asked for is the row that now exists.
     */
    suspend fun createFolder(
        name: String,
        id: String = newCloudId(),
        createdAtMs: Long = System.currentTimeMillis(),
    ): CloudFolder {
        val payload = buildJsonObject {
            put("id", JsonPrimitive(id))
            put(NAME, JsonPrimitive(name))
            put("createdAt", JsonPrimitive(createdAtMs))
        }
        val text = postJson(url("folders"), payload)
        return runCatching { CloudJson.decodeFromString(FolderEnvelope.serializer(), text).folder }
            .getOrNull()
            ?: CloudFolder(
                id = id,
                name = name,
                orgId = null,
                createdAt = createdAtMs.toDouble(),
                updatedAt = createdAtMs.toDouble(),
            )
    }

    /**
     * `PATCH /folders/{id}` with `{ name }` — rename a personal folder (iOS
     * `renameFolder`). Nothing comes back worth reading: the caller already
     * holds the new name.
     */
    suspend fun renameFolder(id: String, name: String) {
        patchName(url("folders", id), name)
    }

    /**
     * `PATCH /folders/{id}` with `{ note }` — set the user's note about what
     * goes in a personal folder, or clear it with a null [note] (sent as JSON
     * `null`; leaving the key out would mean "unchanged"). The server trims it
     * and caps it at 200 code points.
     */
    suspend fun setFolderNote(id: String, note: String?) {
        val payload = buildJsonObject { put("note", if (note == null) JsonNull else JsonPrimitive(note)) }
        execute(Request.Builder().url(url("folders", id)).patch(payload.toString().toRequestBody(APPLICATION_JSON))) { }
    }

    /**
     * `DELETE /folders/{id}` — the server re-homes the recordings in it to the
     * personal root and tombstones the folder in one batch. No recording is
     * deleted, so the caller only has to move its own rows to Unfiled.
     */
    suspend fun deleteFolder(id: String) {
        execute(Request.Builder().url(url("folders", id)).delete()) { }
    }

    // ── organizations ────────────────────────────────────────────────────────

    /**
     * `GET /orgs/mine` — every organization this account belongs to, each with
     * the account's own role. A bare JSON array; anything else reads as "none",
     * the way the desktop's `listMyOrgs` treats it.
     */
    suspend fun myOrgs(): List<CloudOrg> {
        val text = getText(url("orgs", "mine"))
        val array = runCatching { CloudJson.parseToJsonElement(text) }.getOrNull() as? JsonArray
            ?: return emptyList()
        return array.mapNotNull { item ->
            runCatching { CloudJson.decodeFromJsonElement(CloudOrg.serializer(), item) }.getOrNull()
        }
    }

    /**
     * `POST /auth/organization/create` with `{ name, slug }` — the caller
     * becomes the new organization's owner (better-auth's organization plugin;
     * iOS `createOrg`, the desktop's `createOrg`). The name is trimmed and the
     * slug derived from it by [OrgSlug]; the organization comes back as the
     * plugin answers it, without a `role` (it is the owner's by construction).
     */
    suspend fun createOrg(name: String): CloudOrg {
        val trimmed = name.trim()
        val payload = buildJsonObject {
            put(NAME, JsonPrimitive(trimmed))
            put("slug", JsonPrimitive(OrgSlug.make(trimmed)))
        }
        val text = postJson(url("auth", "organization", "create"), payload)
        return CloudJson.decodeFromString(CloudOrg.serializer(), text)
    }

    /**
     * `GET /auth/organization/list-user-invitations` — the signed-in account's
     * invitations that can still be accepted: pending and not expired at [now]
     * ([CloudInvitation.isLive]). The server answers either a bare array or
     * `{ invitations }`; both are read, and anything else reads as none, the
     * way [myOrgs] treats an unexpected shape. A malformed row is dropped.
     *
     * The server only shows invitations to an account that has proved it owns
     * its email. An email-and-password account has not (the backend sends no
     * verification mail), so it is refused with a 403 and
     * [EMAIL_UNVERIFIED_FOR_INVITATIONS]. That is "no invitations you can
     * see", not a failure to load, so it reads as none.
     */
    suspend fun myInvitations(now: Instant = Instant.now()): List<CloudInvitation> {
        val text = try {
            getText(url("auth", "organization", "list-user-invitations"))
        } catch (e: CloudException) {
            if (e.isForbidden && e.code == EMAIL_UNVERIFIED_FOR_INVITATIONS) return emptyList()
            throw e
        }
        val array = when (val element = runCatching { CloudJson.parseToJsonElement(text) }.getOrNull()) {
            is JsonArray -> element
            is JsonObject -> element["invitations"] as? JsonArray
            else -> null
        } ?: return emptyList()
        return array
            .mapNotNull { item -> (item as? JsonObject)?.let { CloudInvitation.fromJson(it) } }
            .filter { it.isLive(now) }
    }

    /**
     * `POST /auth/organization/accept-invitation` with `{ invitationId }` — the
     * account becomes a member of that organization. The response
     * (`{ invitation, member }`) is not read; re-list with [myOrgs] for the
     * organization as the library sees it.
     */
    suspend fun acceptInvitation(id: String) {
        postJson(
            url("auth", "organization", "accept-invitation"),
            buildJsonObject { put("invitationId", JsonPrimitive(id)) },
        )
    }

    /** `GET /orgs/{orgId}/recordings` — the organization's shared library. */
    suspend fun orgRecordings(orgId: String): List<RecordingSummary> =
        CloudJson.decodeFromString(
            RecordingsResponse.serializer(),
            getText(url("orgs", orgId, "recordings")),
        ).recordings

    /** `GET /orgs/{orgId}/recordings/{id}/meta` — an org recording's full entry. */
    suspend fun orgRecordingMeta(orgId: String, id: String): RecordingMeta {
        val text = getText(url("orgs", orgId, "recordings", id, "meta"))
        return parseMeta(text)
    }

    /** `GET /orgs/{orgId}/folders` — the organization's folders. */
    suspend fun orgFolders(orgId: String): List<CloudFolder> =
        CloudJson.decodeFromString(
            FoldersResponse.serializer(),
            getText(url("orgs", orgId, "folders")),
        ).folders

    /**
     * `POST /orgs/{orgId}/folders` with `{ name }` — a shared folder, which any
     * member may create (the desktop's `createOrgFolder`). Unlike a personal
     * folder the server mints the id, so the row comes back in a `{ folder }`
     * envelope and a retry after a lost response makes a second folder.
     */
    suspend fun createOrgFolder(orgId: String, name: String): CloudFolder {
        val text = postJson(url("orgs", orgId, "folders"), buildJsonObject { put(NAME, JsonPrimitive(name)) })
        return CloudJson.decodeFromString(FolderEnvelope.serializer(), text).folder
    }

    /**
     * `PATCH /orgs/{orgId}/folders/{id}` with `{ name }`. Only the folder's
     * creator or an org owner/admin may; anyone else gets a 403, which the
     * library turns into a sentence saying who can.
     */
    suspend fun renameOrgFolder(orgId: String, id: String, name: String) {
        patchName(url("orgs", orgId, "folders", id), name)
    }

    /**
     * `DELETE /orgs/{orgId}/folders/{id}` — its recordings move to the org
     * root, none is deleted. Same 403 rule as [renameOrgFolder].
     */
    suspend fun deleteOrgFolder(orgId: String, id: String) {
        execute(Request.Builder().url(url("orgs", orgId, "folders", id)).delete()) { }
    }

    /**
     * `DELETE /orgs/{orgId}/recordings/{id}`. The server allows it to the
     * uploader and to an owner or admin; everyone else gets a 403.
     */
    suspend fun deleteOrgRecording(orgId: String, id: String) {
        execute(Request.Builder().url(url("orgs", orgId, "recordings", id)).delete()) { }
    }

    /**
     * `PATCH /orgs/{orgId}/recordings/{id}/folder` with `{ folderId }` — an org
     * recording's folder is a column of its own, not a field of the entry, so
     * unlike a personal move this is one small call. `null` is the org root and
     * is sent as an explicit JSON null.
     */
    suspend fun moveOrgRecordingToFolder(orgId: String, id: String, folderId: String?) {
        val payload = buildJsonObject {
            put(FOLDER_ID, folderId?.let(::JsonPrimitive) ?: JsonNull)
        }
        val request = Request.Builder()
            .url(url("orgs", orgId, "recordings", id, "folder"))
            .patch(payload.toString().toRequestBody(APPLICATION_JSON))
        execute(request) { }
    }

    // ── hosted batch transcription ───────────────────────────────────────────
    //
    // The four calls behind `BatchTranscriber`, which drives them. Same
    // endpoints and same contract as iOS `CloudClient` and the desktop's
    // `parley_batch`; see `kit/BatchTranscription.kt` for why the audio is a
    // file here and a byte array there.

    /**
     * `POST /stt/batch` — create a job from already-compressed audio; the
     * response is the job id. Options travel as Parley's own query parameters:
     * `diarization`, `languages` (comma-separated) and `terms` (repeated).
     *
     * `languages` is omitted entirely when empty so the cloud auto-detects,
     * rather than being handed an empty list to interpret. The audio's length,
     * when known, travels as `X-Parley-Audio-Duration-Ms` (whole ms); past the
     * cloud's limit the answer is 413 `audio_too_long` ([CloudException.isAudioTooLong]).
     */
    override suspend fun startBatchJob(
        audio: File,
        diarization: Boolean,
        languageHints: List<String>,
        terms: List<String>,
        audioDurationMs: Long?,
    ): String {
        val url = url("stt", "batch").newBuilder()
            .addQueryParameter("diarization", if (diarization) "1" else "0")
            .apply {
                if (languageHints.isNotEmpty()) {
                    addQueryParameter("languages", languageHints.joinToString(","))
                }
                // Repeated rather than comma-joined: a term may not contain a
                // comma. Cleaned and capped like the streaming hints (iOS
                // `batchTermsQuery`).
                ParleyStreamProtocol.cleanVocabulary(terms.filter { ',' !in it })
                    .forEach { addQueryParameter("terms", it) }
            }
            .build()
        val request = Request.Builder().url(url).post(audio.asRequestBody(OCTET_STREAM))
            .apply { audioDurationMs?.let { header(AUDIO_DURATION_HEADER, it.toString()) } }
        val text = execute(request, client = batchUploadHttp) { response -> bodyText(response) }
        return CloudJson.decodeFromString(BatchJobCreated.serializer(), text).id
    }

    override suspend fun batchJobStatus(id: String): BatchJobStatus =
        CloudJson.decodeFromString(
            BatchJobStatus.serializer(),
            getText(url("stt", "batch", id)),
        )

    override suspend fun batchTranscript(id: String): BatchTranscriptResponse =
        CloudJson.decodeFromString(
            BatchTranscriptResponse.serializer(),
            getText(
                url("stt", "batch", id, "transcript").newBuilder()
                    .addQueryParameter("format", "parley")
                    .build()
            ),
        )

    /**
     * Best-effort cleanup so the cloud isn't left holding the audio. The
     * transcript is already downloaded by the time this runs, so every failure
     * here — expired session, no network, job already gone — is swallowed.
     */
    override suspend fun deleteBatchJob(id: String) {
        runCatching { execute(Request.Builder().url(url("stt", "batch", id)).delete()) { } }
    }

    /** A job the cloud answers `404 not_found` for: expired, deleted, or never this account's. */
    override fun isJobNotFound(error: Throwable): Boolean = (error as? CloudException)?.isNotFound == true

    // ── personal dictionary ──────────────────────────────────────────────────

    /**
     * `GET /v1/dictionary[?since=]` — every entry changed after [since]
     * (tombstones included), or all of them when null, plus the server's `now`
     * for the next pull. Same call as iOS `pullDictionary(since:)`; the rules
     * that use it are `kit/DictionarySync`.
     */
    override suspend fun pullDictionary(since: Long?): DictionaryPullResponse {
        val url = url("v1", "dictionary").newBuilder()
            .apply { if (since != null) addQueryParameter("since", since.toString()) }
            .build()
        return CloudJson.decodeFromString(DictionaryPullResponse.serializer(), getText(url))
    }

    /**
     * `PUT /v1/dictionary` with `{ entries }` — one batch (the server takes up
     * to 500). Answers with the merged state of every phrase it touched, and
     * the entries it refused by index.
     */
    override suspend fun pushDictionary(entries: List<CloudDictionaryEntry>): DictionaryPushResponse {
        val body = buildJsonObject {
            put("entries", CloudJson.encodeToJsonElement(ListSerializer(CloudDictionaryEntry.serializer()), entries))
        }
        val request = Request.Builder()
            .url(url("v1", "dictionary"))
            .put(body.toString().toRequestBody(APPLICATION_JSON))
        val text = execute(request) { response -> bodyText(response) }
        return CloudJson.decodeFromString(DictionaryPushResponse.serializer(), text)
    }

    // ── meeting drafts (read-only) ───────────────────────────────────────────

    /**
     * `GET /v1/drafts` — the account's meeting drafts, as the desktop's draft
     * sync (`src/lib/cloud/draftSync.ts`) pulls them with no cursor; iOS
     * `listDrafts()`. Drafts are the user's own, not an organization's.
     * Tombstones may be in the list; `MeetingDraftSchedule.live` leaves them
     * out. Each row is read on its own ([MeetingDraftJson]), so one bad row
     * costs that row; a body with no `drafts` array at all is an error. The
     * phone never writes a draft back (#774).
     */
    suspend fun listDrafts(): List<CloudMeetingDraft> =
        MeetingDraftJson.parseList(getText(url("v1", "drafts")))
            ?: throw CloudException(status = 0, message = "drafts: the response had no drafts list")

    // ── chat (the one-shot LLM passes) ───────────────────────────────────────

    /**
     * `POST v1/ai/<task>/chat/completions` — Parley Cloud's task endpoint,
     * with the same bearer token as every other call, and `X-Parley-Feature`
     * naming what the task bills to. The server builds the system prompt and
     * the output schema from the task; the phone sends only the user message
     * and `parley_task`. The request and response shapes live in
     * `kit/CloudChat.kt` and `kit/AiTask.kt`; this is only the transport, so
     * the passes built on it (the filing suggestion) are testable without a
     * server.
     *
     * The task API's own refusals (404 `unknown_task`, 410
     * `task_version_retired`, 400 `invalid_task_params`, 413
     * `payload_too_large`, 429 `task_daily_limit`) arrive as a
     * [CloudException] with that [CloudException.code], like any other error;
     * none of them is retried.
     */
    override suspend fun chatCompletion(task: AiTask, userMessage: String): String =
        chatGate.run { execute(chatRequest(task, userMessage)) { response -> bodyText(response) } }

    /**
     * At most two short chat calls in flight (the filing suggestion, voice
     * typing's polish), each retried on 429/502 with bounded backoff — see
     * [ChatGate]. [studyChat] is not behind it: the study stages have their
     * own gate (`study/StudyPass`), so a voice-typing polish never queues behind
     * an analysis call that takes minutes, and a stage's time limit is not spent
     * waiting for its turn.
     */
    private val chatGate = ChatGate()

    /**
     * [chatCompletion] for the study stages (`study/StudyPass`), which wait far
     * longer than the shared client's 60-second read timeout allows: a
     * findings pass or a brief over an hour-long meeting is one non-streamed
     * answer that can take minutes, and nothing arrives on the socket until it
     * is done. The stage's own coroutine timeout bounds the wait; this only
     * stops the socket giving up first.
     */
    val studyChat: ChatCompletions = ChatCompletions { task, userMessage ->
        execute(chatRequest(task, userMessage), client = studyHttp) { response -> bodyText(response) }
    }

    private fun chatRequest(task: AiTask, userMessage: String): Request.Builder =
        Request.Builder()
            .url(url(*task.path.split('/').toTypedArray()))
            .header(CloudChat.FEATURE_HEADER, task.feature.wire)
            .post(CloudChat.requestBody(task, userMessage).toRequestBody(APPLICATION_JSON))

    private val studyHttp: OkHttpClient by lazy {
        http.newBuilder()
            .readTimeout(STUDY_READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    // ── live suggestions ─────────────────────────────────────────────────────

    /**
     * `POST v1/live/suggest` — one live-suggestion request (即時建議), the body
     * built by `LiveSuggest.buildRequest`, the raw answer handed back for
     * `LiveSuggest.parseSuggestions`; iOS `liveSuggest`. Tagged
     * `X-Parley-Feature: live_suggestions` like the desktop's
     * `liveSuggestRun.ts`. Not routed through the chat gate or a retry: a
     * suggestion that has to wait or retry is already stale, and
     * `LiveSuggestEngine` backs off on failure. A whole-call bound of
     * [LIVE_SUGGEST_TIMEOUT_SECONDS] (the desktop's `REQUEST_TIMEOUT_MS`).
     * Non-2xx throws [CloudException] with the status, as every call does.
     */
    suspend fun liveSuggest(body: String): String =
        execute(
            Request.Builder()
                .url(url("v1", "live", "suggest"))
                .header(CloudChat.FEATURE_HEADER, LIVE_SUGGESTIONS_FEATURE)
                .post(body.toRequestBody(APPLICATION_JSON)),
            client = liveSuggestHttp,
        ) { response -> bodyText(response) }

    private val liveSuggestHttp: OkHttpClient by lazy {
        http.newBuilder()
            .callTimeout(LIVE_SUGGEST_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    // ── feedback ─────────────────────────────────────────────────────────────

    /**
     * `POST /feedback` — one problem report, as the multipart body
     * `feedback/FeedbackMultipart` builds (`payload` JSON, optional `screenshot`
     * JPEG). Returns the id the cloud stored it under, or null when it answered
     * 200 without one.
     *
     * The bearer header goes along when there is a session, so a report is
     * linked to the account that sent it; without one the cloud files it as
     * anonymous. Idempotent on the payload's client-minted id — a retry after a
     * lost response is a 200, not a duplicate — which is what lets the offline
     * queue resend without bookkeeping.
     *
     * A 401 here does **not** sign anybody out. The cloud is specified never to
     * send one for this route, but if it ever did, a crash report quietly
     * flushing in the background must not be the thing that ends a session:
     * the next ordinary call will find out on its own whether the token is dead.
     */
    suspend fun submitFeedback(body: RequestBody): String? {
        val request = Request.Builder().url(url("feedback")).post(body)
        val text = execute(request, signsOutOn401 = false) { response -> bodyText(response) }
        val obj = runCatching { CloudJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
        return obj?.stringOrNull("id")
    }

    // ── plumbing ─────────────────────────────────────────────────────────────

    private fun url(vararg segments: String): HttpUrl =
        base.newBuilder().apply { segments.forEach { addPathSegment(it) } }.build()

    private suspend fun getText(url: HttpUrl): String =
        execute(Request.Builder().url(url).get()) { response -> bodyText(response) }

    /** `POST` a JSON object and hand back the response body. */
    private suspend fun postJson(url: HttpUrl, payload: JsonObject): String =
        execute(
            Request.Builder().url(url).post(payload.toString().toRequestBody(APPLICATION_JSON)),
        ) { response -> bodyText(response) }

    /** The one-field `PATCH { name }` both folder renames send. */
    private suspend fun patchName(url: HttpUrl, name: String) {
        val payload = buildJsonObject { put(NAME, JsonPrimitive(name)) }
        execute(Request.Builder().url(url).patch(payload.toString().toRequestBody(APPLICATION_JSON))) { }
    }

    private suspend fun bodyText(response: Response): String =
        withContext(Dispatchers.IO) { response.body?.string().orEmpty() }

    /**
     * Send [builder] with the bearer header attached, map a non-2xx to a
     * [CloudException], and hand a still-open [Response] to [onSuccess]. The
     * response is always closed afterwards, including on failure.
     */
    private suspend fun <T> execute(
        builder: Request.Builder,
        client: OkHttpClient = http,
        /** False only for [submitFeedback] — see there. */
        signsOutOn401: Boolean = true,
        onSuccess: suspend (Response) -> T,
    ): T {
        val token = tokenProvider()
        token?.let { builder.header("Authorization", "Bearer $it") }
        val response = await(client.newCall(builder.build()))
        try {
            if (!response.isSuccessful) {
                val text = bodyText(response)
                if (response.code == 401 && signsOutOn401) onUnauthorized(token)
                throw errorFor(response.code, text, RetryAfter.parseMs(response.header(RETRY_AFTER)))
            }
            return onSuccess(response)
        } finally {
            response.close()
        }
    }

    /**
     * Suspend on an OkHttp call; cancelling the coroutine cancels the request.
     * A response that lands just as the coroutine is cancelled is never handed
     * to anyone, so it is closed here — otherwise its connection leaks out of
     * the shared pool.
     */
    private suspend fun await(call: Call): Response = suspendCancellableCoroutine { continuation ->
        continuation.invokeOnCancellation { runCatching { call.cancel() } }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (!continuation.isCancelled) continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                continuation.resume(response) { _, unused, _ -> unused.close() }
            }
        })
    }

    /** Pull the backend's own `{ code, message }` / `{ error }` out of an error body. */
    private fun errorFor(status: Int, body: String, retryAfterMs: Long? = null): CloudException {
        val obj = runCatching { CloudJson.parseToJsonElement(body) as? JsonObject }.getOrNull()
        val code = obj?.stringOrNull("code") ?: obj?.stringOrNull("error")
        val message = obj?.stringOrNull("message")
        return CloudException(
            status = status,
            message = message ?: code ?: body.take(300).ifEmpty { "cloud $status" },
            code = code,
            retryAfterMs = retryAfterMs,
        )
    }

    companion object {
        /** The server's refusal to list invitations for a session whose email is unverified. */
        const val EMAIL_UNVERIFIED_FOR_INVITATIONS = "EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION"

        /** The production cloud. Same default as iOS and the desktop. */
        const val DEFAULT_BASE_URL = "https://api.parley.tw"

        /**
         * A lowercase UUID — the one id shape every Parley client mints for the
         * cloud, so an id is never the same row written two ways.
         */
        fun newCloudId(): String = UUID.randomUUID().toString().lowercase(Locale.ROOT)

        private const val FOLDER_ID = "folderId"

        /** The folder name field every folder create and rename sends. */
        private const val NAME = "name"

        /** How often [downloadAudio] reports progress. See its doc. */
        private const val PROGRESS_INTERVAL_BYTES = 64L * 1024L

        /** See [batchUploadHttp]. The same 300 seconds iOS allows. */
        private const val BATCH_UPLOAD_TIMEOUT_SECONDS = 300L

        /** A hair past the longest study stage's own timeout (240 s), which is what really bounds it. */
        private const val STUDY_READ_TIMEOUT_SECONDS = 260L

        private const val RETRY_AFTER = "Retry-After"

        /** A batch upload's audio length in whole milliseconds; see [startBatchJob]. */
        private const val AUDIO_DURATION_HEADER = "X-Parley-Audio-Duration-Ms"

        /** See [liveSuggest]. */
        private const val LIVE_SUGGEST_TIMEOUT_SECONDS = 6L

        /** The `X-Parley-Feature` value live suggestions bill to, as the desktop's. */
        private const val LIVE_SUGGESTIONS_FEATURE = "live_suggestions"

        private val APPLICATION_JSON = "application/json".toMediaType()
        private val AUDIO_OGG = "audio/ogg".toMediaType()
        private val OCTET_STREAM = "application/octet-stream".toMediaType()
        private val EMPTY_BODY: RequestBody = "".toRequestBody(null)
    }
}
