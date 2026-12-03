package com.pathors.parley.kit

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/**
 * A folder as the filing pass sees it: enough to offer it as a home and to match
 * a model's answer back to it. The app maps its cloud folder type onto this, so
 * the pass itself stays free of the transport.
 *
 * [orgId] is non-null for an organization's shared folder, which the pass never
 * offers (see [FilingSuggester.personal]).
 */
data class FilingFolder(
    val id: String,
    val name: String,
    val orgId: String? = null,
    /**
     * Epoch ms of the folder's last change (the cloud's `updatedAt`, else its
     * `createdAt`), for ordering "the folders the user works in now". Null sorts
     * last. Only the sample's prewritten suggestion reads it
     * ([SampleManifest.filingSuggestion]); the filing pass does not.
     */
    val lastUsedAtMs: Double? = null,
    /**
     * The user's own note about what goes in the folder (the cloud's `note`),
     * null or blank for none. Shown to the model beside the name, so a folder
     * is judged by what it is for rather than by the words in its name.
     */
    val note: String? = null,
)

/**
 * A recording as the filing pass reads it when it picks each folder's example
 * titles ([FilingSuggester.folderExamples]): which folder it sits in, what it
 * is called, and when it was made. The app maps its library rows onto this.
 */
data class FilingRecording(
    val id: String,
    val folderId: String?,
    val title: String,
    /** Epoch ms; newest first decides which titles a folder shows. */
    val createdAtMs: Double,
)

/**
 * One candidate home for a recording. [folderId] is null when the model proposed
 * a folder the user does not have yet, which the caller must create before it
 * can file anything into it.
 */
/**
 * The recording the filing pass reads: its transcript, how each speaker is
 * labelled, what it is called now and the meeting context the user wrote.
 *
 * @param speakerLabel the label a segment's speaker is shown under — the name
 *   stored in the recording's `speakerNames` when there is one, which is what
 *   the desktop's `transcriptWithTimestamps` sends.
 * @param meetingContext the recording's `meetingContext`, "" for none.
 */
data class FilingInput(
    val segments: List<TranscriptSegment>,
    val speakerLabel: (TranscriptSegment) -> String,
    val currentTitle: String,
    val meetingContext: String = "",
)

data class FilingFolderSuggestion(
    val folderId: String?,
    val name: String,
    val reason: String,
)

/** What the filing pass proposes for one finished recording. */
data class FilingSuggestion(
    /** "" when the model had nothing better to propose than the current title. */
    val title: String,
    val folders: List<FilingFolderSuggestion>,
) {
    /**
     * What is still worth offering once the user has answered part of the
     * question themselves — on the phone, by naming the meeting or picking its
     * folder while it was still recording. A name they typed is never proposed
     * over, and a folder they chose is never second-guessed; null when nothing
     * is left. iOS `FilingSuggestion.answering(named:filed:)`.
     */
    fun answering(named: Boolean, filed: Boolean): FilingSuggestion? {
        val kept = FilingSuggestion(
            title = if (named) "" else title,
            folders = if (filed) emptyList() else folders,
        )
        return kept.takeUnless { it.title.isEmpty() && it.folders.isEmpty() }
    }
}

/**
 * The pass that runs once a recording has been transcribed: read the
 * conversation and say what the recording should be CALLED and where it should
 * be FILED. A port of iOS `ParleyKit/FilingSuggester.swift`, which is itself a
 * port of the desktop's `src/lib/ai/filing.ts`. The user message's text and the
 * limits come from `shared/prompts/filing.json` via the generated
 * [FilingPrompt]; the system prompt is the cloud's (the `filing` task), so
 * nothing prompt-shaped is defined here.
 *
 * Every door into a recording names it badly — on the phone a recording arrives
 * named after the clock — so this is usually the first honest title a recording
 * gets. It is also entirely optional: the recording already has a name and a
 * home, so a failure of any kind (no network, an unparsable answer, a model that
 * ignored the folder menu) resolves to "leave it exactly as it is". That is why
 * [suggest] returns null rather than an error the caller has to interpret, and
 * why nothing the model says is used before it has been through [acceptTitle]
 * and [resolveFolders].
 */
object FilingSuggester {
    // The standing instruction (the shared rules, the language the title must
    // be written in, the JSON shape) is not built here: Parley Cloud's `filing`
    // task builds it from the same `shared/prompts/filing.json` the desktop
    // reads, so every client reads the same conversation the same way. The
    // phone sends only the user message. [resolveFolders] and [acceptTitle]
    // still enforce the rules on whatever comes back.

    private val json = Json { ignoreUnknownKeys = true }

    // ── the call ─────────────────────────────────────────────────────────────

    /**
     * Ask for a title and 2-3 folders for a finished recording.
     *
     * Returns null when there is nothing to read, when the answer could not be
     * parsed, or when nothing in it survived the gates — the caller keeps the
     * current title and leaves the recording where it is. Throws only on
     * transport/HTTP failure, which means the same thing to the caller.
     *
     * @param language the app's UI language; the title is written in it
     *   whatever language was spoken.
     * @param examples each folder's example titles by folder id, as
     *   [folderExamples] picks them; empty when the library could not be read.
     */
    suspend fun suggest(
        input: FilingInput,
        folders: List<FilingFolder>,
        chat: ChatCompletions,
        language: FilingLanguage,
        examples: Map<String, List<String>> = emptyMap(),
    ): FilingSuggestion? {
        val currentTitle = input.currentTitle
        val rendered = transcript(input.segments, input.speakerLabel)
        if (rendered.isEmpty()) return null
        val excerpt = capped(rendered)

        val response = chat.chatCompletion(
            AiTask.filing(language),
            userMessage(currentTitle, folders, excerpt, input.meetingContext, examples),
        )
        val payload = CloudChat.content(response)?.let(::parse) ?: return null

        val resolved = resolveFolders(payload.folders, folders)
        val candidate = payload.title.trim()
        // A title we will not use does not sink the folder suggestions with it:
        // the two halves fail independently, and half an answer is still worth
        // showing. Nothing left standing is the same as no answer.
        val title = if (acceptTitle(candidate, currentTitle, excerpt)) candidate else ""
        if (title.isEmpty() && resolved.isEmpty()) return null
        return FilingSuggestion(title = title, folders = resolved)
    }

    /**
     * The context block, in the order every client sends it: the meeting
     * context the user wrote (only when there is one), what the recording is
     * called now (so the model can decline to rename it), the menu of existing
     * homes, then the conversation.
     */
    fun userMessage(
        currentTitle: String,
        folders: List<FilingFolder>,
        transcript: String,
        meetingContext: String = "",
        examples: Map<String, List<String>> = emptyMap(),
    ): String {
        val context = meetingContext.trim()
        val contextBlock = if (context.isEmpty()) "" else FilingPrompt.MEETING_CONTEXT_PREFIX + context + "\n\n"
        val named = currentTitle.trim().ifEmpty { FilingPrompt.UNTITLED }
        return contextBlock +
            FilingPrompt.CURRENT_TITLE_PREFIX + named + "\n\n" +
            folderMenu(folders, examples) +
            FilingPrompt.TRANSCRIPT_HEADER + "\n" + transcript
    }

    /**
     * Render the folder registry as the model's menu of existing homes: one
     * entry per personal folder with a name — its name, the user's note, and
     * the titles of what it already holds ([examples], keyed by folder id).
     * The desktop's `filingUserMessage` / `folderEntry`, byte for byte.
     */
    fun folderMenu(folders: List<FilingFolder>, examples: Map<String, List<String>> = emptyMap()): String {
        val named = personal(folders).filter { it.name.isNotBlank() }
        if (named.isEmpty()) return FilingPrompt.NO_FOLDERS + "\n\n"
        val menu = named.joinToString("\n") { folderEntry(it, examples[it.id].orEmpty()) }
        return FilingPrompt.FOLDERS_HEADER + "\n" + menu + "\n\n"
    }

    /** One folder's entry: "- name", its note, then a line of what it already holds. */
    private fun folderEntry(folder: FilingFolder, recent: List<String>): String {
        val note = clipLine(folder.note.orEmpty(), FilingPrompt.MAX_FOLDER_NOTE_CHARACTERS)
        val head = "- " + folder.name.trim() + (if (note.isEmpty()) "" else FilingPrompt.FOLDER_NOTE_SEPARATOR + note)
        val titles = recent.filter { it.isNotBlank() }
        if (titles.isEmpty()) return head
        return head + "\n" + FilingPrompt.FOLDER_RECENT_PREFIX + titles.joinToString(FilingPrompt.FOLDER_RECENT_SEPARATOR)
    }

    /**
     * The example titles for each folder, keyed by folder id: its
     * [FilingPrompt.MAX_FOLDER_EXAMPLE_TITLES] most recent recordings, newest
     * first, skipping the recording being filed ([excludeId] — it would only
     * describe itself) and every placeholder title. Each is clipped as it will
     * be sent. The desktop's `folderExamples`.
     */
    fun folderExamples(recordings: List<FilingRecording>, excludeId: String?): Map<String, List<String>> {
        val out = LinkedHashMap<String, MutableList<String>>()
        // A stable sort, like the desktop's: equal stamps keep the list's order.
        for (r in recordings.sortedByDescending { it.createdAtMs }) {
            val folderId = r.folderId
            if (folderId.isNullOrEmpty() || r.id == excludeId || isPlaceholderTitle(r.title)) continue
            val list = out.getOrPut(folderId) { mutableListOf() }
            if (list.size >= FilingPrompt.MAX_FOLDER_EXAMPLE_TITLES) continue
            list.add(clipLine(r.title, FilingPrompt.MAX_FOLDER_EXAMPLE_CHARACTERS))
        }
        return out
    }

    /**
     * Whether [title] is one the recording was born with (a date stamp, a file
     * name) rather than one somebody gave it — and so says nothing about what
     * the folder it sits in holds. The patterns are shared
     * ([FilingPrompt.PLACEHOLDER_TITLE_PATTERNS]) and carry their own anchors.
     */
    fun isPlaceholderTitle(title: String): Boolean {
        val t = title.trim()
        return t.isEmpty() || placeholderTitles.any { it.containsMatchIn(t) }
    }

    private val placeholderTitles: List<Regex> =
        FilingPrompt.PLACEHOLDER_TITLE_PATTERNS.map { Regex(it, RegexOption.IGNORE_CASE) }

    /**
     * Whitespace collapsed to single spaces (a note's line break would break
     * the menu's line structure) and cut to [max] code points, marked with
     * [FilingPrompt.TRUNCATION_MARKER] when cut.
     */
    fun clipLine(text: String, max: Int): String {
        val collapsed = text.replace(jsWhitespace, " ").trim(' ')
        if (collapsed.codePointCount(0, collapsed.length) <= max) return collapsed
        return collapsed.substring(0, collapsed.offsetByCodePoints(0, max)) + FilingPrompt.TRUNCATION_MARKER
    }

    /**
     * JavaScript's `\s`: java.util.regex's `\s` is ASCII only, so a 全形空白
     * or a no-break space would survive here and be collapsed on the desktop.
     */
    private val jsWhitespace = Regex("[\\s\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+")

    /**
     * Filing is a personal-library action: an org's shared folders belong to a
     * workspace the user may only be able to read, and offering one as a home
     * would produce a suggestion that cannot be accepted.
     */
    fun personal(folders: List<FilingFolder>): List<FilingFolder> = folders.filter { it.orgId == null }

    // ── the transcript we send ───────────────────────────────────────────────

    /**
     * The transcript as the model reads it, in the desktop's
     * `transcriptWithTimestamps` shape: final segments only, oldest first, one
     * line of `[m:ss] [Speaker] text` each.
     */
    fun transcript(segments: List<TranscriptSegment>, speakerLabel: (TranscriptSegment) -> String): String =
        segments
            .filter { it.isFinal && it.text.isNotBlank() }
            .sortedBy { it.startMs }
            .joinToString("\n") { "[${clock(it.startMs)}] [${speakerLabel(it)}] ${it.text.trim()}" }

    /** A meeting-relative offset as m:ss, matching the desktop's `formatClock`. */
    fun clock(ms: Long): String {
        val seconds = ms / 1000
        return "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"
    }

    /**
     * Head + tail, with the middle marked as removed, once the transcript runs
     * past [FilingPrompt.MAX_TRANSCRIPT_CHARACTERS]: an over-long request is not
     * a worse suggestion, it is a rejected request and no suggestion at all.
     * The head's share ([FilingPrompt.HEAD_SHARE_NUMERATOR] /
     * [FilingPrompt.HEAD_SHARE_DENOMINATOR], two thirds) goes to the opening,
     * which has to carry who is in the room and what this is — most of a title
     * — and the rest to the close, which carries how it ended. The cut is
     * marked ([FilingPrompt.ELISION_MARKER]), not silent, so the model does not
     * conclude the meeting simply stopped mid-sentence.
     *
     * Counted in code points, and cut on code-point boundaries, so a cut never
     * lands inside a surrogate pair.
     */
    fun capped(transcript: String): String {
        val max = FilingPrompt.MAX_TRANSCRIPT_CHARACTERS
        val length = transcript.codePointCount(0, transcript.length)
        if (length <= max) return transcript
        val head = max * FilingPrompt.HEAD_SHARE_NUMERATOR / FilingPrompt.HEAD_SHARE_DENOMINATOR
        val tail = max - head
        val headEnd = transcript.offsetByCodePoints(0, head)
        val tailStart = transcript.offsetByCodePoints(transcript.length, -tail)
        return transcript.substring(0, headEnd) + FilingPrompt.ELISION_MARKER + transcript.substring(tailStart)
    }

    // ── what came back ───────────────────────────────────────────────────────

    /**
     * One folder as the model wrote it, before any of the product's rules have
     * been applied. A missing `isNew` or `reason` defaults rather than failing
     * the parse: the row still names a folder.
     */
    data class RawFolder(val name: String, val isNew: Boolean = false, val reason: String = "")

    /** The whole object as the model wrote it. */
    data class RawSuggestion(val title: String, val folders: List<RawFolder>)

    /**
     * Decode the answer, forgiving the packaging: JSON in a code fence, or after
     * a line of "Sure, here's the suggestion:", is still a good suggestion, so the
     * first balanced object in the reply is what gets decoded. A reply with no
     * object in it at all is null — the caller's cue to leave the recording alone.
     */
    fun parse(content: String): RawSuggestion? {
        val text = firstJsonObject(content) ?: return null
        val obj = runCatching { json.parseToJsonElement(text) }.getOrNull() as? JsonObject ?: return null
        val folders = (obj["folders"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(::rawFolder) }
            .orEmpty()
        return RawSuggestion(title = obj.string("title").orEmpty(), folders = folders)
    }

    private fun rawFolder(obj: JsonObject): RawFolder = RawFolder(
        name = obj.string("name").orEmpty(),
        isNew = (obj["isNew"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull ?: false,
        reason = obj.string("reason").orEmpty(),
    )

    private fun JsonObject.string(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    /**
     * The first balanced `{…}` in [s], braces inside string literals ignored.
     * Brace counting rather than a regex because a `reason` is free text and may
     * well contain a brace of its own. Unbalanced — a truncated answer, or a stray
     * brace in a preamble — is null: there is no object there to trust.
     */
    fun firstJsonObject(s: String): String? {
        val start = s.indexOf('{')
        if (start < 0) return null
        val scanner = BraceScanner()
        for (i in start until s.length) {
            if (scanner.closesObject(s[i])) return s.substring(start, i + 1)
        }
        return null
    }

    /** The state [firstJsonObject] carries from one character to the next. */
    private class BraceScanner {
        private var depth = 0
        private var inString = false
        private var escaped = false

        /** Feed one character; true when it closes the outermost object. */
        fun closesObject(c: Char): Boolean {
            if (inString) {
                readStringCharacter(c)
                return false
            }
            when (c) {
                '"' -> inString = true
                '{' -> depth++
                '}' -> {
                    depth--
                    return depth == 0
                }
            }
            return false
        }

        private fun readStringCharacter(c: Char) {
            when {
                escaped -> escaped = false
                c == '\\' -> escaped = true
                c == '"' -> inString = false
            }
        }
    }

    // ── what we are willing to show ──────────────────────────────────────────

    /**
     * Whether [candidate] is a title we are willing to put in front of the user.
     * The model is not trusted to have followed the prompt.
     *
     * Refused: an empty title; one longer than
     * [FilingPrompt.MAX_TITLE_CHARACTERS] code points (a sentence, or the
     * meeting's summary, where a label was asked for); the title the recording
     * already has (nothing to propose); and one containing a Simplified-only
     * character that appears in neither the current title nor the transcript.
     *
     * [transcript] is not read for content — only to answer "was this
     * conversation already in Simplified Chinese", so that a meeting conducted in
     * Simplified is not handed a rejection for a title that matches what was
     * said.
     */
    fun acceptTitle(candidate: String, currentTitle: String, transcript: String): Boolean {
        val trimmed = candidate.trim()
        if (trimmed.isEmpty()) return false
        if (trimmed.codePointCount(0, trimmed.length) > FilingPrompt.MAX_TITLE_CHARACTERS) return false
        if (trimmed == currentTitle.trim()) return false
        // Simplified drift: renaming a Traditional Chinese meeting into
        // Simplified is the failure that looks like success. Judged per
        // character, the same on every platform: a Simplified-only character
        // (FilingPrompt.SIMPLIFIED_ONLY_CHARS) is drift unless that very
        // character is already in the current title or the transcript as sent.
        return trimmed.codePoints().noneMatch { cp ->
            cp in simplifiedOnly && !currentTitle.containsCodePoint(cp) && !transcript.containsCodePoint(cp)
        }
    }

    /** [FilingPrompt.SIMPLIFIED_ONLY_CHARS] as code points. */
    private val simplifiedOnly: Set<Int> = FilingPrompt.SIMPLIFIED_ONLY_CHARS.codePoints().toArray().toSet()

    private fun String.containsCodePoint(cp: Int): Boolean = indexOf(String(Character.toChars(cp))) >= 0

    /**
     * Turn the model's raw folder picks into suggestions the UI can act on — a
     * faithful port of the desktop's `resolveFilingFolders`. This is where the
     * product's rules actually live: a filing suggestion that quietly creates
     * three folders is worse than none, so nothing here trusts the model.
     *
     * - At most three, in the model's (best-first) order.
     * - A blank name names no folder and is dropped.
     * - A name matching an existing personal folder (trimmed, case-insensitive)
     *   files into it under the registry's spelling, whatever `isNew` claimed;
     *   repeats of the same folder are noise.
     * - Only the FIRST unmatched name survives, as a folder to create.
     */
    fun resolveFolders(raw: List<RawFolder>, folders: List<FilingFolder>): List<FilingFolderSuggestion> {
        val byName = indexByName(personal(folders))
        val out = mutableListOf<FilingFolderSuggestion>()
        val seenIds = mutableSetOf<String>()
        var newTaken = false

        for (entry in raw) {
            if (out.size >= MAXIMUM_FOLDER_SUGGESTIONS) break
            val name = entry.name.trim()
            if (name.isEmpty()) continue
            val reason = entry.reason.trim()
            val match = byName[name.lowercase()]
            if (match != null) {
                if (seenIds.add(match.id)) out += FilingFolderSuggestion(match.id, match.name, reason)
            } else if (!newTaken) {
                newTaken = true
                out += FilingFolderSuggestion(folderId = null, name = name, reason = reason)
            }
        }
        return out
    }

    /** The UI has room for three chips. */
    private const val MAXIMUM_FOLDER_SUGGESTIONS = 3

    /**
     * Index the registry by trimmed, lowercased name. "Acme Corp" vs "acme corp "
     * is the model being sloppy about spelling, not the user wanting a second
     * folder. First occurrence wins, so two folders sharing a name resolve to the
     * older one.
     */
    private fun indexByName(folders: List<FilingFolder>): Map<String, FilingFolder> {
        val byName = LinkedHashMap<String, FilingFolder>()
        for (folder in folders) {
            val key = folder.name.trim().lowercase()
            if (key.isNotEmpty()) byName.putIfAbsent(key, folder)
        }
        return byName
    }
}
