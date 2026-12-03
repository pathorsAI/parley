package com.pathors.parley.kit

import java.util.Locale
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * A meeting draft's playbook — the desktop's `MeetingPlaybook`
 * (`src/lib/meeting/playbook.ts`), iOS `MeetingPlaybook`: how to steer when the
 * other side says something specific ([branches]), and where the conversation
 * can go next when it runs dry ([topics]). What to ask is the draft's agenda,
 * not part of the playbook. The live suggestions ([LiveSuggest]) send it to
 * the cloud, which picks from it.
 *
 * Reading it ([parse]) is the desktop's `normalizePlaybook`: missing or
 * malformed lists are empty, malformed or blank items are dropped, texts are
 * trimmed and capped, ids are kept (or minted when absent), and each list is
 * capped. A legacy `questions` list is ignored (the desktop folds it into the
 * agenda when it reads the draft; the phone reads the agenda the cloud has).
 */
data class MeetingPlaybook(
    val branches: List<Branch> = emptyList(),
    val topics: List<Topic> = emptyList(),
) {
    /** When the other side says [whenSaid] (`when` on the wire), steer with [then]. */
    data class Branch(val id: String, val whenSaid: String, val then: String)

    /** A direction the conversation can take when it runs dry. */
    data class Topic(val id: String, val text: String)

    val isEmpty: Boolean get() = branches.isEmpty() && topics.isEmpty()

    companion object {
        /** Items per list; the cloud's validation (parley-internal drafts.ts). */
        const val MAX_ITEMS = 30

        /** Characters per text field. */
        const val MAX_TEXT = 300

        private const val MAX_ID = 128

        /** A draft's `playbook` field, read tolerantly; anything that is not an object is the empty playbook. */
        fun parse(element: JsonElement?): MeetingPlaybook {
            val obj = element as? JsonObject ?: return MeetingPlaybook()
            fun items(key: String): List<JsonObject> =
                (obj[key] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
            return MeetingPlaybook(
                branches = items("branches")
                    .map { Branch(id = id(it.string("id")), whenSaid = text(it.string("when")), then = text(it.string("then"))) }
                    .filter { it.whenSaid.isNotEmpty() && it.then.isNotEmpty() }
                    .take(MAX_ITEMS),
                topics = items("topics")
                    .map { Topic(id = id(it.string("id")), text = text(it.string("text"))) }
                    .filter { it.text.isNotEmpty() }
                    .take(MAX_ITEMS),
            )
        }

        private fun JsonObject.string(key: String): String? =
            (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

        private fun text(value: String?): String = value.orEmpty().trim().take(MAX_TEXT)

        private fun id(value: String?): String =
            if (!value.isNullOrEmpty() && value.length <= MAX_ID) {
                value
            } else {
                UUID.randomUUID().toString().lowercase(Locale.ROOT)
            }
    }
}
