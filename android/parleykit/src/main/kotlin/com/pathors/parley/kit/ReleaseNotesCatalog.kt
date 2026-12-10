package com.pathors.parley.kit

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

/**
 * One entry of the Feature guide: how to do something, in a few steps — iOS
 * `FeatureGuideEntry` (ParleyKit), field for field. A file under
 * `announcements/features/` with `"type": "feature"`; see
 * `announcements/README.md`.
 *
 * A feature is rewritten when the feature changes, not appended to: it is not
 * a changelog. Notes point at features by id ([Announcement.features]) and so
 * does the getting-started checklist ([GettingStartedStep.featureId]).
 */
@Serializable
data class FeatureGuideEntry(
    val id: String,
    /** Smaller first in the guide. Absent means [DEFAULT_ORDER]. */
    val order: Int? = null,
    /** Absent means [AnnouncementAudience.All]. */
    val audience: AnnouncementAudience? = null,
    val cta: Announcement.CallToAction? = null,
    /** Decoded, not drawn yet: Android has no image loader. */
    val media: List<Announcement.Media>? = null,
    /** Keyed by locale: `zh-Hant` and `en`, both required (the catalogue test enforces it). */
    val copy: Map<String, Copy>,
) {
    /** The guide's sort key. */
    val sortOrder: Int get() = order ?: DEFAULT_ORDER

    /** Everything the guide says about the feature, in one language. */
    @Serializable
    data class Copy(
        val title: String,
        val body: String,
        /** One to five, the same number in both languages. */
        val steps: List<String>,
        /** The part of the app it lives in — "Recording" / 「錄音」. */
        val area: String? = null,
        val badge: String? = null,
        val also: String? = null,
        val button: String? = null,
    )

    /** Same language rule as [Announcement.copyFor]. */
    fun copyFor(language: String): Copy? {
        val key = if (language.startsWith("zh")) Announcement.TRADITIONAL_CHINESE else Announcement.ENGLISH
        return copy[key] ?: copy[Announcement.ENGLISH]
    }

    companion object {
        const val DEFAULT_ORDER = 100
    }
}

/**
 * Reads the whole `announcements/` folder — notes and guide features — the
 * way every Parley loader does (iOS `ReleaseNotesCatalog`, desktop
 * `src/lib/releaseNotes/catalog.ts`, `scripts/rnk/rnk.mjs` `loadDir`):
 *
 * - the folder is walked recursively, so [load] takes paths relative to it
 *   (`features/record-a-meeting.json`);
 * - the top-level `config.json` is not an entry, and neither is any file whose
 *   name starts with `_`;
 * - each file's `type` sorts it: absent or `"note"` is a note, `"feature"` a
 *   feature, anything else a type this build predates, skipped.
 */
object ReleaseNotesCatalog {

    /** Forgiving about keys this build has never heard of — new fields, a new platform under `ships`. */
    internal val json = Json { ignoreUnknownKeys = true }

    const val CONFIG_FILE = "config.json"

    /** What [load] found. */
    data class Contents(
        val notes: List<Announcement> = emptyList(),
        val features: List<FeatureGuideEntry> = emptyList(),
    )

    /** What a file is, read from its `type`. */
    enum class EntryType { NOTE, FEATURE }

    /**
     * Every entry among [files] (path relative to the folder → contents), in
     * path order. A file that does not decode is skipped rather than taking the
     * rest down with it; the test over the repository folder is what makes
     * sure no such file is ever committed.
     */
    fun load(files: Map<String, String>): Contents {
        val notes = mutableListOf<Announcement>()
        val features = mutableListOf<FeatureGuideEntry>()
        files.entries
            .filter { isEntryPath(it.key) }
            .sortedBy { it.key }
            .forEach { (_, text) ->
                runCatching {
                    val element = json.parseToJsonElement(text).jsonObject
                    when (typeOf(element)) {
                        EntryType.NOTE -> notes += json.decodeFromJsonElement(Announcement.serializer(), element)
                        EntryType.FEATURE ->
                            features += json.decodeFromJsonElement(FeatureGuideEntry.serializer(), element)
                        null -> Unit
                    }
                }
            }
        return Contents(notes, features)
    }

    /**
     * Whether a path (relative to the folder, `/`-separated) is an entry: a
     * `.json` file that is neither the top-level `config.json` nor named with
     * a leading `_`.
     */
    fun isEntryPath(path: String): Boolean {
        val name = path.substringAfterLast('/')
        return name.endsWith(".json") && !name.startsWith("_") && path != CONFIG_FILE
    }

    /** A file's type; null for a type this build does not know. */
    fun typeOf(entry: JsonObject): EntryType? {
        val type = entry["type"] ?: return EntryType.NOTE
        return when ((type as? JsonPrimitive)?.takeIf { it.isString }?.content) {
            "note" -> EntryType.NOTE
            "feature" -> EntryType.FEATURE
            else -> null
        }
    }

    fun decodeFeature(text: String): FeatureGuideEntry =
        json.decodeFromString(FeatureGuideEntry.serializer(), text)
}
