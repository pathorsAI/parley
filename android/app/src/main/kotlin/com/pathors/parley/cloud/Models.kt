package com.pathors.parley.cloud

import com.pathors.parley.kit.ActionOwners
import com.pathors.parley.kit.FilingFolderSuggestion
import com.pathors.parley.kit.FilingSuggestion
import com.pathors.parley.kit.SpeakerLabel
import com.pathors.parley.kit.SpeakerNames
import com.pathors.parley.kit.TranscriptSegment
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Locale
import java.util.UUID
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * DTOs for the Parley cloud (`api.parley.tw`). Field names mirror the desktop's
 * `src/lib/cloud/types.ts` and iOS `ParleyKit/CloudModels.swift` one-for-one:
 * camelCase JSON, epoch-milliseconds numbers. Where the two disagree, iOS wins
 * (it is the phone precedent) — the deviations are called out in the KDoc below
 * and in `android/docs/api-cloud.md`.
 */

/** The signed-in account. `GET /me` returns `{ user, activeOrganizationId }`. */
@Serializable
data class CloudUser(
    val id: String,
    val name: String? = null,
    val email: String,
    val image: String? = null,
)

/** `GET /me`. `user` is null when the token is missing or expired — a 200, not an error. */
@Serializable
data class MeResponse(
    val user: CloudUser? = null,
    val activeOrganizationId: String? = null,
)

/**
 * The library card the cloud stores per recording — the desktop's
 * `HistoryEntrySummary` minus its local-only fields.
 *
 * `speakerCount` / `findingsCount` / `actionItemsCount` / `snippet` / `folderId`
 * / `updatedAt` are nullable to match iOS `CloudRecordingSummary`; the server
 * always sends them, but a null is never pushed (see [CloudJson]: nulls are
 * omitted on encode, exactly like Swift's `encodeIfPresent`).
 */
@Serializable
data class RecordingSummary(
    val id: String,
    val title: String,
    /**
     * "live" (captured in-app), "upload" (an imported audio file) or
     * "extension" (imported through a Parley Cloud extension). Kept a string so
     * a source this build has never heard of still decodes; read it through
     * [sourceKind].
     */
    val source: String,
    @Serializable(with = EpochMillisSerializer::class) val createdAt: Double,
    @Serializable(with = EpochMillisSerializer::class) val durationMs: Double,
    val speakerCount: Int? = null,
    val findingsCount: Int? = null,
    val actionItemsCount: Int? = null,
    val hasAudio: Boolean,
    val snippet: String? = null,
    val folderId: String? = null,
    /** Server push time (epoch ms) — last-writer-wins ordering across devices. */
    @Serializable(with = EpochMillisSerializer::class) val updatedAt: Double? = null,
    /**
     * Which extension imported the recording ("recall-meet"), when [source] is
     * "extension". Optional: older payloads and every other source omit it.
     */
    val extensionId: String? = null,
) {
    /** Where the recording came from, as the library marks it. */
    val sourceKind: RecordingSource.Kind get() = RecordingSource.kind(source)

    /** Imported by a third-party extension rather than recorded or uploaded. */
    val isExtension: Boolean get() = sourceKind == RecordingSource.Kind.EXTENSION

    companion object {
        /**
         * How many people the transcript accounts for. A transcript with turns
         * in it always has at least one speaker, even when every turn came back
         * unattributed.
         */
        fun speakerCount(segments: List<TranscriptSegmentDto>): Int {
            val distinct = segments.map { "${it.source}-${it.speaker}" }.toSet().size
            return maxOf(distinct, if (segments.isEmpty()) 0 else 1)
        }

        /**
         * The library row's preview line: the opening of the conversation,
         * capped so a list request does not carry whole meetings.
         */
        fun snippet(segments: List<TranscriptSegmentDto>): String =
            segments.take(3).joinToString(" ") { it.text }.take(SNIPPET_LIMIT)

        /**
         * The library card a recording would have, derived from the meta the
         * cloud already holds for it.
         *
         * For callers that have a recording's full entry but not the summary row
         * beside it — the detail screen fetches `GET /recordings/{id}/meta` and
         * nothing else. Every field here is one the meta genuinely knows;
         * `updatedAt` is deliberately left null rather than guessed, because it
         * is the server's own write clock and inventing one would reorder a
         * last-writer-wins merge.
         */
        fun fromMeta(meta: RecordingMeta): RecordingSummary {
            val segments = meta.segments
            return RecordingSummary(
                id = meta.id,
                title = meta.title,
                source = meta.source,
                createdAt = meta.createdAt,
                durationMs = meta.durationMs,
                speakerCount = speakerCount(segments),
                findingsCount = meta.findingsCount,
                actionItemsCount = meta.actionItemsCount,
                hasAudio = meta.hasAudio,
                snippet = snippet(segments),
                folderId = meta.folderId,
                updatedAt = null,
                extensionId = meta.extensionId,
            )
        }

        /** Matches iOS `CloudRecordingSummary.snippet` and the desktop. */
        private const val SNIPPET_LIMIT = 120
    }

    /**
     * The same summary, re-derived for a transcript that replaced the one it was
     * built from.
     *
     * Only the three facts the transcript actually speaks for move: the speaker
     * count, the preview line, and the duration. The title, the folder, and the
     * analysis counts are somebody else's facts about this recording and survive
     * a re-transcription untouched; `hasAudio` stays as it was because the audio
     * in the cloud is the very file that was re-transcribed.
     *
     * The duration is taken as whichever is longer — a batch job's reported
     * length can undershoot what the recording already knew about itself.
     */
    fun replacingTranscript(
        segments: List<TranscriptSegmentDto>,
        durationMs: Double,
    ): RecordingSummary = copy(
        durationMs = maxOf(durationMs, this.durationMs),
        speakerCount = speakerCount(segments),
        snippet = snippet(segments),
    )
}

/** `GET /recordings` → `{ recordings: [...] }`. */
@Serializable
data class RecordingsResponse(
    val recordings: List<RecordingSummary> = emptyList(),
)

/** `POST /recordings/{id}` → `{ ok, updatedAt }`. */
@Serializable
data class PushResponse(
    val ok: Boolean = false,
    @Serializable(with = EpochMillisSerializer::class) val updatedAt: Double? = null,
)

/**
 * `POST /recordings/{id}/audio/multipart` → `{ uploadId, partSize }`: an open
 * multipart upload of the recording's audio, and the part size the server
 * expects every part but the last to have.
 */
@Serializable
data class AudioMultipartStart(
    val uploadId: String,
    val partSize: Long,
)

/**
 * One uploaded part — what `PUT …/multipart/{uploadId}/{partNumber}` answers
 * and what `…/complete` takes back, in a list, as `{ parts: [...] }`.
 */
@Serializable
data class AudioPart(
    val partNumber: Int,
    val etag: String,
)

/** `POST …/multipart/{uploadId}/complete` → `{ ok, size }`. */
@Serializable
data class AudioMultipartComplete(
    val ok: Boolean = false,
    val size: Long? = null,
)

/** The `complete` request body. */
@Serializable
internal data class AudioMultipartParts(
    val parts: List<AudioPart>,
)

/**
 * A folder, personal or an organization's — iOS `CloudFolder`, desktop
 * `CloudFolder` (`src/lib/cloud/types.ts`).
 *
 * Folders are one level deep and a recording is in at most one of them. A
 * personal folder has no [orgId]; `GET /folders` can return org folders too on
 * some backends, which is why the library filters on it rather than trusting
 * the endpoint.
 */
@Serializable
data class CloudFolder(
    val id: String,
    val name: String,
    val orgId: String? = null,
    @Serializable(with = EpochMillisSerializer::class) val createdAt: Double? = null,
    @Serializable(with = EpochMillisSerializer::class) val updatedAt: Double? = null,
    /**
     * The user's own note about what goes in the folder — `"note": string |
     * null`, absent on servers older than the field. The filing pass shows it
     * to the model beside the name. Personal folders only.
     */
    val note: String? = null,
)

/** `GET /folders` and `GET /orgs/{orgId}/folders` → `{ folders: [...] }`. */
@Serializable
data class FoldersResponse(
    val folders: List<CloudFolder> = emptyList(),
)

/** `POST /folders` → `{ folder }`, when the server sends the row back at all. */
@Serializable
data class FolderEnvelope(
    val folder: CloudFolder,
)

/**
 * An organization the signed-in account belongs to, with the account's own
 * [role] in it. `role` is only present from the cloud's `GET /orgs/mine` —
 * better-auth's own organization list drops it, which is why every client uses
 * the former. Mirrors iOS `CloudOrg`.
 */
@Serializable
data class CloudOrg(
    val id: String,
    val name: String,
    val slug: String? = null,
    /** [OrgRole.OWNER], [OrgRole.ADMIN] or [OrgRole.MEMBER]; null reads as member. */
    val role: String? = null,
)

/** The membership roles better-auth's organization plugin hands out. */
object OrgRole {
    const val OWNER = "owner"
    const val ADMIN = "admin"
    const val MEMBER = "member"
}

/**
 * An invitation into an organization, as `GET /auth/organization/list-user-invitations`
 * returns it (better-auth's organization plugin). Mirrors iOS `CloudInvitation`;
 * the desktop's `CloudInvitation` in `src/lib/cloud/types.ts` is the same shape.
 *
 * Read by hand with [fromJson] rather than through a generated serializer,
 * because `expiresAt` arrives as an ISO string from the server and is tolerated
 * as epoch milliseconds too, as on the desktop and iOS.
 */
data class CloudInvitation(
    val id: String,
    val organizationId: String,
    /**
     * The org's display name. Present on `list-user-invitations`, which is the
     * only list the phone reads.
     */
    val organizationName: String? = null,
    /** [OrgRole.MEMBER] or [OrgRole.ADMIN], as the inviter chose. */
    val role: String? = null,
    /** [PENDING] while it can still be answered; `accepted`, `rejected`, `canceled` after. */
    val status: String,
    /**
     * When it expires, in milliseconds since the epoch; null when the server
     * sent none. Invitations expire 48 hours after they are sent or renewed.
     */
    val expiresAtMs: Double? = null,
) {
    /**
     * Whether this can still be accepted: pending and not past its expiry. An
     * expired invitation is refused by the server, so it is not offered.
     */
    fun isLive(now: Instant = Instant.now()): Boolean {
        if (status != PENDING) return false
        val expires = expiresAtMs ?: return true
        return expires > now.toEpochMilli().toDouble()
    }

    companion object {
        const val PENDING = "pending"

        /**
         * One invitation from the server's JSON, or null when a required field
         * (`id`, `organizationId`, `status`) is missing — a malformed row is
         * dropped rather than failing the whole list.
         */
        fun fromJson(obj: JsonObject): CloudInvitation? {
            val id = obj.stringOrNull("id") ?: return null
            val organizationId = obj.stringOrNull("organizationId") ?: return null
            val status = obj.stringOrNull("status") ?: return null
            val expiresAtMs = obj.numberOrNull("expiresAt")
                ?: obj.stringOrNull("expiresAt")?.let { parseIsoMs(it) }
            return CloudInvitation(
                id = id,
                organizationId = organizationId,
                organizationName = obj.stringOrNull("organizationName"),
                role = obj.stringOrNull("role"),
                status = status,
                expiresAtMs = expiresAtMs,
            )
        }

        /** An ISO-8601 instant (`Z` or an offset, fractional seconds optional) as epoch ms. */
        private fun parseIsoMs(text: String): Double? =
            runCatching { OffsetDateTime.parse(text).toInstant() }
                .recoverCatching { Instant.parse(text) }
                .getOrNull()
                ?.toEpochMilli()
                ?.toDouble()
    }
}

/**
 * The URL slug better-auth requires when an organization is created. Same rule
 * as the desktop's `toSlug` in `src/lib/cloud/orgs.ts` and iOS `OrgSlug`:
 * lower-case ASCII words joined by hyphens, at most 32 characters, then a short
 * random suffix so two orgs with the same name never collide. A name with no
 * ASCII letters or digits (a Chinese company name, say) falls back to `org`.
 */
object OrgSlug {
    private const val MAX_BASE_LENGTH = 32
    private const val SUFFIX_LENGTH = 6
    private val NON_ALPHANUMERIC = Regex("[^a-z0-9]+")

    fun make(name: String, suffix: String = randomSuffix()): String {
        val base = name.lowercase(Locale.ROOT)
            .split(NON_ALPHANUMERIC)
            .filter { it.isNotEmpty() }
            .joinToString("-")
            .take(MAX_BASE_LENGTH)
        return "${base.ifEmpty { "org" }}-$suffix"
    }

    fun randomSuffix(): String =
        UUID.randomUUID().toString().lowercase(Locale.ROOT).take(SUFFIX_LENGTH)
}

/** `POST /stt/batch` → `{ id }`, the hosted transcription job to poll. */
@Serializable
data class BatchJobCreated(
    val id: String,
)

/**
 * `GET /me/usage` — the plan and the metered balances the hosted STT relay
 * enforces. Mirrors iOS `HostedQuota`; the server additionally returns
 * `llmTokensUsed` / `llmTokensLimit` (kept for back-compat), which iOS ignores
 * and so do we.
 */
@Serializable
data class HostedQuota(
    val plan: String? = null,
    val sttSecondsUsed: Double? = null,
    val sttSecondsLimit: Double? = null,
    val llmCreditsUsed: Double? = null,
    val llmCreditsLimit: Double? = null,
    @Serializable(with = EpochMillisSerializer::class) val periodResetTs: Double? = null,
) {
    /** Remaining transcription seconds, or null when the plan is unmetered. */
    val sttSecondsRemaining: Double?
        get() {
            val limit = sttSecondsLimit ?: return null
            return (limit - (sttSecondsUsed ?: 0.0)).coerceAtLeast(0.0)
        }
}

/**
 * The wire shape of one transcript segment inside a recording's meta JSON —
 * iOS `TranscriptSegment` / desktop `TranscriptSegment` (`src/lib/types.ts`).
 *
 * This is deliberately a *cloud DTO* rather than a reuse of the `:parleykit`
 * STT type: the two evolve for different reasons, and the upload layer must be
 * able to pin the on-the-wire field names even if the live-transcription type
 * moves. The meeting layer maps its own segments into this on the way to
 * [com.pathors.parley.upload.MeetingUploader.enqueue].
 */
@Serializable
data class TranscriptSegmentDto(
    /** `"{source}-{index}"` for a committed run, `"{source}-tail"` for the tentative one. */
    val id: String,
    /** Capture source. On a phone this is always "mix" — one mic, provider diarization. */
    val source: String = "mix",
    /** Diarized speaker index within the source; 0 = unknown/single. */
    val speaker: Int = 0,
    val text: String,
    val isFinal: Boolean = true,
    val startMs: Long = 0,
    val endMs: Long = 0,
)

/**
 * A recording's full entry JSON (`GET /recordings/{id}/meta`) — the desktop's
 * `HistoryEntry`.
 *
 * Kept as a raw [JsonObject] rather than a typed class, for the same reason iOS
 * keeps a dictionary: the desktop writes fields the phone knows nothing about
 * (brief, intel, deliveryAssessment, companyId …), and a phone-side re-push must
 * not silently drop them.
 */
class RecordingMeta(val raw: JsonObject) {

    val id: String get() = raw.stringOrNull("id").orEmpty()
    val title: String get() = raw.stringOrNull(TITLE).orEmpty()
    val source: String get() = raw.stringOrNull("source") ?: "live"

    /** The importing extension's id, when [source] is "extension"; null otherwise. */
    val extensionId: String? get() = raw.stringOrNull("extensionId")
    val createdAt: Double get() = raw.numberOrNull("createdAt") ?: 0.0
    val durationMs: Double get() = raw.numberOrNull("durationMs") ?: 0.0
    val analyzed: Boolean get() = raw.booleanOrNull("analyzed") ?: false

    /** Audio file name within the entry folder ("audio.ogg"), or null if none. */
    val audio: String? get() = raw.stringOrNull("audio")
    val hasAudio: Boolean get() = audio != null

    /** Personal folder this entry lives in; null = the personal root. */
    val folderId: String? get() = raw.stringOrNull("folderId")

    // The derived collections below are computed once per instance rather than
    // on every read: [raw] is an immutable JsonObject and every edit goes through
    // a copy (`replacing`, `replacingAll`, `replacingTranscript` … each build a
    // new RecordingMeta), so nothing can make a cached value stale. Before this,
    // the detail screen rebuilt the whole transcript list on every
    // recomposition, and [speakerName] rebuilt the name map once per segment.

    /** Speaker key (`"{source}-{speaker}"`) → display name assigned by the user. */
    val speakerNames: Map<String, String> by lazy {
        (raw["speakerNames"] as? JsonObject)
            ?.mapNotNull { (key, value) ->
                (value as? JsonPrimitive)?.takeIf { it.isString }?.let { key to it.content }
            }
            ?.toMap()
            .orEmpty()
    }

    val segments: List<TranscriptSegmentDto> by lazy {
        (raw["segments"] as? JsonArray)
            ?.mapNotNull { element ->
                val obj = element as? JsonObject ?: return@mapNotNull null
                val id = obj.stringOrNull("id") ?: return@mapNotNull null
                val text = obj.stringOrNull("text") ?: return@mapNotNull null
                TranscriptSegmentDto(
                    id = id,
                    source = obj.stringOrNull("source") ?: "mix",
                    speaker = obj.intOrNull("speaker") ?: 0,
                    text = text,
                    isFinal = obj.booleanOrNull("isFinal") ?: true,
                    startMs = obj.longOrNull("startMs") ?: 0L,
                    endMs = obj.longOrNull("endMs") ?: 0L,
                )
            }
            .orEmpty()
    }

    /** The key a segment's speaker name is stored under: `"{source}-{speaker}"`. */
    fun speakerKey(segment: TranscriptSegmentDto): String = "${segment.source}-${segment.speaker}"

    /**
     * The user-assigned name for a segment's speaker, or null when there is none.
     * The fallback label ("You" / "Them" / "Speaker N") is display copy and so
     * belongs to the UI layer, which owns the bilingual string table.
     */
    fun speakerName(segment: TranscriptSegmentDto): String? =
        speakerNames[speakerKey(segment)]?.takeIf { it.isNotEmpty() }

    /** Speaker key → names the speaker had before a rename, most recent last (`speakerAliases`). */
    val speakerAliases: Map<String, List<String>> by lazy {
        (raw[SPEAKER_ALIASES] as? JsonObject)
            ?.mapNotNull { (key, value) ->
                val names = (value as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
                    ?: return@mapNotNull null
                key to names
            }
            ?.toMap()
            .orEmpty()
    }

    /** The speaker the user marked as themselves (`HistoryEntry.selfSpeaker`), or null. */
    val selfSpeaker: String? get() = raw.stringOrNull(SELF_SPEAKER)?.takeIf { it.isNotEmpty() }

    /** The transcript in ParleyKit's shape, for the pure rules (owners, delivery stats). */
    val kitSegments: List<TranscriptSegment> by lazy { segments.map { it.toKitSegment() } }

    /** The speakers as [ActionOwners] reads them, labelled with [strings]. */
    fun ownerSpeakers(strings: SpeakerLabel.Strings): ActionOwners.Speakers =
        ActionOwners.Speakers(kitSegments, speakerNames, speakerAliases, selfSpeaker, strings)

    /**
     * A copy with each action item tied to its speaker (`ownerKey`) while the
     * owner the model wrote still matches a speaker's name — the desktop's
     * `withOwnerKeys`, iOS `stampActionOwnerKeys`. Run before a rename: once
     * the speaker is renamed, an owner written as their old label no longer
     * matches anyone. Items already keyed, or naming nobody who spoke, are left
     * as they are. Returns this same instance when nothing was stamped.
     */
    fun withActionOwnerKeys(strings: SpeakerLabel.Strings): RecordingMeta {
        val items = raw[ACTION_ITEMS] as? JsonArray ?: return this
        val speakers = ownerSpeakers(strings)
        val lines = ActionOwners.firstLines(speakers.segments)
        var changed = false
        val stamped = JsonArray(
            items.map { element ->
                val obj = element as? JsonObject ?: return@map element
                if (!obj.stringOrNull("ownerKey").isNullOrEmpty()) return@map element
                val owner = obj.stringOrNull("owner")?.trim()?.takeIf { it.isNotEmpty() } ?: return@map element
                val key = ActionOwners.ownerSpeakerKey(ActionOwners.Owner(owner, null), lines, speakers)
                    ?: return@map element
                changed = true
                JsonObject(obj + ("ownerKey" to JsonPrimitive(key)))
            },
        )
        return if (changed) replacing(ACTION_ITEMS, stamped) else this
    }

    /**
     * A copy with the speaker [key] named [name] — the desktop's
     * `setSpeakerName`, iOS `RecordingMeta.setSpeakerName`: the name is
     * trimmed, an empty one goes back to the default label, the name it
     * replaces is kept in `speakerAliases`, and the action items are tied to
     * their speakers first so 後續行動 follows the new name. Null when the name
     * is the one the speaker already has.
     */
    fun withSpeakerName(key: String, name: String, strings: SpeakerLabel.Strings): RecordingMeta? {
        val now = name.trim()
        val previous = speakerNames[key]
        if ((previous ?: "") == now) return null
        val base = withActionOwnerKeys(strings)
        val names = LinkedHashMap(base.speakerNames).apply { if (now.isEmpty()) remove(key) else put(key, now) }
        val aliases = LinkedHashMap(base.speakerAliases)
        val next = SpeakerNames.nextAliases(aliases[key], previous, now)
        if (next.isEmpty()) aliases.remove(key) else aliases[key] = next
        return base.replacingAll(
            SPEAKER_NAMES to buildJsonObject { names.forEach { (k, v) -> put(k, v) } },
            SPEAKER_ALIASES to buildJsonObject {
                aliases.forEach { (k, v) -> putJsonArray(k) { v.forEach { add(JsonPrimitive(it)) } } }
            },
        )
    }

    /**
     * A copy with [key] marked as the user (null clears the mark) — the
     * desktop's `markSelfSpeaker`, iOS `markSelf`: when the mark changes, the
     * tone read goes too, because it judged whoever was the user before. Null
     * when the mark is already that.
     */
    fun withSelfSpeaker(key: String?): RecordingMeta? {
        if (selfSpeaker == key) return null
        return replacingAll(
            SELF_SPEAKER to (key?.let(::JsonPrimitive) ?: JsonNull),
            DELIVERY_ASSESSMENT to JsonNull,
        )
    }

    /**
     * What the meeting is about, in the user's words (`HistoryEntry.meetingContext`,
     * written on the desktop before or after a meeting). "" when there is none.
     * The filing pass sends it ahead of the transcript, as the desktop does.
     */
    val meetingContext: String get() = raw.stringOrNull("meetingContext").orEmpty()

    /** How many findings a desktop analysis has attached, for a summary row. */
    val findingsCount: Int get() = (raw["findings"] as? JsonArray)?.size ?: 0

    /** How many action items a desktop analysis has attached. */
    val actionItemsCount: Int get() = (raw["actionItems"] as? JsonArray)?.size ?: 0

    /**
     * The analysis's short read of the meeting (`HistoryEntry.brief`), as the
     * markdown-lite the desktop saves it in (see `BriefMarkup`). Empty when
     * there is none.
     */
    val brief: String get() = raw.stringOrNull("brief").orEmpty().trim()

    /**
     * The negotiation setup the desktop collects beside the context
     * (`meetingBatna` / `meetingTarget` / `meetingFloor`), "" when absent. The
     * study stages fold them into the context exactly as the desktop does.
     */
    val meetingBatna: String get() = raw.stringOrNull("meetingBatna").orEmpty()
    val meetingTarget: String get() = raw.stringOrNull("meetingTarget").orEmpty()
    val meetingFloor: String get() = raw.stringOrNull("meetingFloor").orEmpty()

    /** What kind of meeting this was (`internal` / `sales` / `pricing` / `rivalry`), or null. */
    val meetingKind: String? get() = raw.stringOrNull(MEETING_KIND)

    /** True when the last brief generation failed and none has been saved since. */
    val briefFailed: Boolean get() = raw.booleanOrNull(BRIEF_FAILED) ?: false

    /** The raw delivery assessment, or null — read through `kit.DeliveryAssessment.fromJson`. */
    val deliveryAssessment: JsonElement? get() = raw[DELIVERY_ASSESSMENT]?.takeIf { it !is JsonNull }

    /** The desktop's acoustically measured speaking rate (syllables/sec), or null. */
    val speechRateHz: Double? get() = raw.numberOrNull("speechRateHz")?.takeIf { it > 0.0 }

    /**
     * A copy carrying a findings pass: the findings and the kind they were read
     * through — the desktop's `{ findings, meetingKind }` patch. `analyzed` is
     * left alone: it means findings AND action items, and the action items are
     * still to come. A null kind (detection failed) leaves the stored one
     * alone, as the desktop's `mergeStageOutputs` does: a kind somebody set on
     * another device while this pass ran is not erased by a failed guess.
     */
    fun withFindings(findings: JsonArray, meetingKind: String?): RecordingMeta =
        if (meetingKind == null) {
            replacing(FINDINGS, findings)
        } else {
            replacingAll(FINDINGS to findings, MEETING_KIND to JsonPrimitive(meetingKind))
        }

    /**
     * A copy carrying an action-items pass, and `analyzed: true` — findings and
     * action items both done, so no device runs either again on its own.
     */
    fun withActionItems(actionItems: JsonArray): RecordingMeta = replacingAll(
        ACTION_ITEMS to actionItems,
        ANALYZED to JsonPrimitive(true),
    )

    /** A copy carrying a brief, with any earlier failure cleared. */
    fun withBrief(brief: String): RecordingMeta = replacingAll(
        BRIEF to JsonPrimitive(brief),
        BRIEF_FAILED to JsonPrimitive(false),
    )

    /**
     * A copy that says the brief failed: restored as an error, so it is retried
     * by hand rather than silently on every open. An existing brief is kept.
     */
    fun withBriefFailed(): RecordingMeta = replacing(BRIEF_FAILED, JsonPrimitive(true))

    /** A copy carrying a delivery assessment. */
    fun withDeliveryAssessment(assessment: JsonObject): RecordingMeta = replacing(DELIVERY_ASSESSMENT, assessment)

    /** Several keys set (in place, when they already exist), the rest untouched. */
    private fun replacingAll(vararg entries: Pair<String, JsonElement>): RecordingMeta =
        RecordingMeta(JsonObject(LinkedHashMap(raw).apply { entries.forEach { (key, value) -> put(key, value) } }))

    /**
     * A copy with one action item ticked or unticked, every other field — of
     * that item and of the entry — preserved verbatim. An item is matched by its
     * `id`, or by `action-{index}` when it has none, the same fallback the
     * screen reads it with. iOS `setActionItem`.
     */
    fun withActionItem(id: String, done: Boolean): RecordingMeta {
        val items = raw["actionItems"] as? JsonArray ?: return this
        val ticked = JsonArray(
            items.mapIndexed { index, element ->
                val obj = element as? JsonObject ?: return@mapIndexed element
                if ((obj.stringOrNull("id") ?: "action-$index") != id) return@mapIndexed element
                JsonObject(obj + ("done" to JsonPrimitive(done)))
            },
        )
        return RecordingMeta(JsonObject(raw + ("actionItems" to ticked)))
    }

    /**
     * A copy with a different `folderId`, every other field preserved verbatim.
     *
     * Moving to the personal root writes an explicit `"folderId": null` rather
     * than dropping the key — the statement iOS (`RecordingMeta.folderId`'s
     * setter) and the desktop (`buildSummary`) both make. An absent key is what
     * a fresh upload with no folder says; a re-push that is *un*filing a
     * recording has to say so out loud, or a server that merges would keep the
     * old folder.
     */
    fun withFolderId(folderId: String?): RecordingMeta = RecordingMeta(
        buildJsonObject {
            raw.forEach { (key, value) -> if (key != "folderId") put(key, value) }
            put("folderId", if (folderId != null) JsonPrimitive(folderId) else JsonNull)
        }
    )

    /**
     * Swap in a transcript produced by a later, better pass over the same audio,
     * and change nothing else.
     *
     * Surgical on purpose. A re-transcription of a recording that has been
     * around for a while is not a fresh upload: the entry may carry speaker
     * names somebody typed, findings and action items from a desktop analysis, a
     * brief, meeting context, a filing decision. Rebuilding the meta from the
     * new transcript would be correct about the words and would silently throw
     * all of that away — a far worse outcome than the thin transcript the person
     * was trying to fix. Keeping [raw] and replacing two keys in it is what
     * makes that guarantee hold for fields this app has never heard of.
     *
     * `speakerNames` is the one field this arguably *should* clear, since a
     * second diarization pass can number the speakers differently. It is kept
     * anyway: a name attached to the wrong turn is visible and fixable in
     * seconds, and a name the user typed and then lost is neither.
     *
     * The duration is taken as whichever is longer, matching the queue's own
     * reconciliation — a batch job's reported length can undershoot what the
     * recording already knew about itself.
     */
    fun replacingTranscript(
        segments: List<TranscriptSegmentDto>,
        durationMs: Double,
    ): RecordingMeta = RecordingMeta(
        buildJsonObject {
            raw.forEach { (key, value) ->
                if (key != "segments" && key != "durationMs") put(key, value)
            }
            put("segments", encodeSegments(segments))
            put("durationMs", msPrimitive(maxOf(durationMs, this@RecordingMeta.durationMs)))
        }
    )

    /**
     * Whether a filing pass (the AI title + folder suggestion) has already been
     * spent on this recording, on any device. The desktop reads it to decide
     * whether to run its own pass; iOS and Android write it on every answer,
     * Skip included, so a recording dealt with on the phone is not asked about
     * again on the Mac. Absent means the pass has not run.
     */
    val filingSuggested: Boolean get() = raw.booleanOrNull(FILING_SUGGESTED) ?: false

    /** A copy with a different `title`, every other field preserved verbatim. */
    fun withTitle(title: String): RecordingMeta = replacing(TITLE, JsonPrimitive(title))

    /**
     * A copy with `filingSuggested: true`, every other field preserved verbatim.
     * There is no way to clear it: once a pass has been answered it stays
     * answered.
     */
    fun withFilingSuggested(): RecordingMeta = replacing(FILING_SUGGESTED, JsonPrimitive(true))

    /**
     * The filing suggestion still waiting on the user (`HistoryEntry.filingSuggestion`),
     * or null — iOS `RecordingMeta.filingSuggestion`. The desktop clears it to
     * `null` once it is accepted or dismissed (the suggestion is a prompt, not a
     * property of the recording), so non-null here means "pending". A folder
     * without a name is dropped; a suggestion with neither a title nor a folder
     * is none.
     */
    val filingSuggestion: FilingSuggestion?
        get() {
            val obj = raw[FILING_SUGGESTION] as? JsonObject ?: return null
            val folders = (obj["folders"] as? JsonArray).orEmpty().mapNotNull { element ->
                val folder = element as? JsonObject ?: return@mapNotNull null
                val name = folder.stringOrNull("name")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                FilingFolderSuggestion(
                    folderId = folder.stringOrNull("folderId"),
                    name = name,
                    reason = folder.stringOrNull("reason").orEmpty(),
                )
            }
            val title = obj.stringOrNull(TITLE).orEmpty()
            if (title.isEmpty() && folders.isEmpty()) return null
            return FilingSuggestion(title = title, folders = folders)
        }

    /**
     * A copy carrying a freshly generated [suggestion] as the pending
     * `filingSuggestion`, in the desktop's `FilingSuggestion` shape
     * (`{ title, folders: [{ folderId, name, reason }] }`, `folderId: null` for a
     * folder still to be created), and `filingSuggested: true` — "a pass has
     * been spent here", so no other device runs a second one and proposes a
     * second, different title. Every other field preserved verbatim.
     */
    fun withFilingSuggestion(suggestion: FilingSuggestion): RecordingMeta = RecordingMeta(
        JsonObject(
            LinkedHashMap(raw).apply {
                put(FILING_SUGGESTED, JsonPrimitive(true))
                put(
                    FILING_SUGGESTION,
                    buildJsonObject {
                        put(TITLE, suggestion.title)
                        putJsonArray("folders") {
                            suggestion.folders.forEach { folder ->
                                addJsonObject {
                                    put("folderId", folder.folderId?.let(::JsonPrimitive) ?: JsonNull)
                                    put("name", folder.name)
                                    put("reason", folder.reason)
                                }
                            }
                        }
                    },
                )
            },
        ),
    )

    /**
     * A copy that says the filing offer has been answered, whichever way:
     * `filingSuggested: true` (the desktop's "a pass has been spent here") and
     * `filingSuggestion: null` (the desktop reads a non-null one as still
     * waiting, and would offer it again on the Mac). What every filing write
     * from the phone carries — iOS `FilingSuggestionModel.write`.
     */
    fun withFilingAnswered(): RecordingMeta = RecordingMeta(
        JsonObject(
            LinkedHashMap(raw).apply {
                put(FILING_SUGGESTED, JsonPrimitive(true))
                put(FILING_SUGGESTION, JsonNull)
            },
        ),
    )

    /** One key set (in place, when it already exists), the rest untouched. */
    private fun replacing(key: String, value: JsonElement): RecordingMeta =
        RecordingMeta(JsonObject(LinkedHashMap(raw).apply { put(key, value) }))

    override fun toString(): String = raw.toString()

    companion object {
        private const val TITLE = "title"
        private const val FILING_SUGGESTED = "filingSuggested"
        private const val FILING_SUGGESTION = "filingSuggestion"
        private const val FINDINGS = "findings"
        private const val ACTION_ITEMS = "actionItems"
        private const val ANALYZED = "analyzed"
        private const val BRIEF = "brief"
        private const val BRIEF_FAILED = "briefFailed"
        private const val MEETING_KIND = "meetingKind"
        private const val DELIVERY_ASSESSMENT = "deliveryAssessment"
        private const val SPEAKER_NAMES = "speakerNames"
        private const val SPEAKER_ALIASES = "speakerAliases"
        private const val SELF_SPEAKER = "selfSpeaker"

        /**
         * The `segments` array as every Parley client writes it.
         *
         * `isFinal` is written as `true` unconditionally: the tentative tail is
         * never persisted, so everything that reaches here is committed by
         * definition, and a segment that arrived claiming otherwise would
         * confuse a desktop reading the entry back.
         */
        fun encodeSegments(segments: List<TranscriptSegmentDto>): JsonArray = buildJsonArray {
            segments.forEach { segment ->
                addJsonObject {
                    put("id", segment.id)
                    put("source", segment.source)
                    put("speaker", segment.speaker)
                    put("text", segment.text)
                    put("isFinal", true)
                    put("startMs", segment.startMs)
                    put("endMs", segment.endMs)
                }
            }
        }
    }
}

/**
 * The cloud DTO for a segment the relay or a batch job produced.
 *
 * The two types stay separate on purpose (see [TranscriptSegmentDto]); this is
 * the one place the conversion lives, so a field added to either is a compile
 * error here rather than a silently dropped value on the wire.
 */
fun TranscriptSegment.toDto(): TranscriptSegmentDto = TranscriptSegmentDto(
    id = id,
    source = source,
    speaker = speaker,
    text = text,
    isFinal = isFinal,
    startMs = startMs,
    endMs = endMs,
)

fun List<TranscriptSegment>.toDtos(): List<TranscriptSegmentDto> = map { it.toDto() }

/** The other way: a stored segment in ParleyKit's shape. */
fun TranscriptSegmentDto.toKitSegment(): TranscriptSegment = TranscriptSegment(
    id = id,
    source = source,
    speaker = speaker,
    text = text,
    isFinal = isFinal,
    startMs = startMs,
    endMs = endMs,
)

// ── JsonObject readers ────────────────────────────────────────────────────────
// Tolerant on purpose: a field the desktop wrote with an unexpected type must
// degrade to the default, never crash a library listing.

internal fun JsonObject.stringOrNull(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

internal fun JsonObject.numberOrNull(key: String): Double? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull

internal fun JsonObject.intOrNull(key: String): Int? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull

internal fun JsonObject.longOrNull(key: String): Long? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

internal fun JsonObject.booleanOrNull(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull

/**
 * Epoch-millisecond (and duration) numbers, written the way every other Parley
 * client writes them.
 *
 * Kotlin's default `Double` encoder would emit `1.723600000123E12` for a
 * timestamp — valid JSON, and `JSON.parse` reads it fine, but no other client
 * produces it and it reads as corrupt in the D1 row. So: decode as a Double
 * (iOS pushes `timeIntervalSince1970 * 1000`, which can be fractional, and the
 * value comes back through a SQLite INTEGER column that keeps the fraction),
 * encode integral values as integers.
 */
internal object EpochMillisSerializer : KSerializer<Double> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("com.pathors.parley.cloud.EpochMillis", PrimitiveKind.DOUBLE)

    override fun serialize(encoder: Encoder, value: Double) {
        val asLong = value.toLong()
        if (encoder is JsonEncoder && asLong.toDouble() == value) {
            encoder.encodeJsonElement(JsonPrimitive(asLong))
        } else {
            encoder.encodeDouble(value)
        }
    }

    override fun deserialize(decoder: Decoder): Double = decoder.decodeDouble()
}

/** The same integer-when-integral rule, for hand-built meta JSON. */
internal fun msPrimitive(value: Double): JsonPrimitive {
    val asLong = value.toLong()
    return if (asLong.toDouble() == value) JsonPrimitive(asLong) else JsonPrimitive(value)
}

/** Where a recording came from — the `source` field of a summary and its meta. */
object RecordingSource {
    /** Captured live in the app (iOS only ever pushes this). */
    const val LIVE = "live"

    /** Imported from an existing audio file — Android/desktop only. */
    const val UPLOAD = "upload"

    /** Imported through a Parley Cloud extension (the summary also names it, `extensionId`). */
    const val EXTENSION = "extension"

    /** The three ways the library marks a recording's origin. */
    enum class Kind { LIVE, UPLOAD, EXTENSION }

    /**
     * Maps a `source` string to how the library marks it. A source this build
     * does not know reads as an upload, the most neutral of the three — iOS
     * `RecordingSourceKind`.
     */
    fun kind(source: String): Kind = when (source) {
        LIVE -> Kind.LIVE
        EXTENSION -> Kind.EXTENSION
        else -> Kind.UPLOAD
    }
}
