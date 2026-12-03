package com.pathors.parley.ui

import com.pathors.parley.cloud.RecordingMeta
import com.pathors.parley.kit.SpeakerLabel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * 後續行動 on the result page: grouped by owner, following a speaker rename,
 * and copied as plain numbered text — iOS `ActionsPage` and `pageText()`.
 */
class ResultActionsCopyTest {

    private val english = SpeakerLabel.Strings(
        you = "You",
        youNumbered = "You %1\$d",
        them = "Them",
        remoteNumbered = "Remote %1\$d",
        numbered = "Speaker %1\$d",
    )

    private fun meta(json: String) = RecordingMeta(Json.parseToJsonElement(json).jsonObject)

    private val base = """
        "id": "r",
        "segments": [
          {"id": "a", "source": "mix", "speaker": 1, "text": "hi", "isFinal": true, "startMs": 0, "endMs": 1000},
          {"id": "b", "source": "mix", "speaker": 2, "text": "hello", "isFinal": true, "startMs": 2000, "endMs": 3000}
        ]
    """

    @Test
    fun `copy is each owner's name and their items numbered from one`() {
        val m = meta(
            """{ $base, "speakerNames": {"mix-2": "Jack"}, "selfSpeaker": "mix-2", "actionItems": [
                {"id": "1", "text": "Send the quote", "done": false, "owner": "Jack"},
                {"id": "2", "text": "Book the room", "done": true, "owner": "Speaker 1", "atMs": 1000},
                {"id": "3", "text": "Ask legal", "done": false, "owner": "Jack"},
                {"id": "4", "text": "Nobody's", "done": false}
            ] }""",
        )
        val groups = ownerGroups(m, RecordingDetailViewModel.readActionItems(m), english)
        assertEquals(
            "Jack\n1. Send the quote\n2. Ask legal\n\nSpeaker 1\n1. Book the room\n\nUnassigned\n1. Nobody's",
            actionsCopyText(groups, "Unassigned"),
        )
    }

    @Test
    fun `a speaker renamed by their old label keeps their items`() {
        val m = meta("""{ $base, "actionItems": [{"id": "1", "text": "x", "done": false, "owner": "Speaker 2"}] }""")
        val renamed = requireNotNull(m.withSpeakerName("mix-2", " Morgan ", english))
        assertEquals("Morgan", renamed.speakerNames["mix-2"])
        assertEquals(listOf("Morgan"), ownerGroups(renamed, RecordingDetailViewModel.readActionItems(renamed), english).map { it.name })
        // The same name again changes nothing.
        assertNull(renamed.withSpeakerName("mix-2", "Morgan", english))
    }

    @Test
    fun `an emptied name goes back to the default and is kept as an alias`() {
        val m = meta("""{ $base, "speakerNames": {"mix-1": "Bob"} }""")
        val cleared = requireNotNull(m.withSpeakerName("mix-1", " ", english))
        assertNull(cleared.speakerNames["mix-1"])
        assertEquals(listOf("Bob"), cleared.speakerAliases["mix-1"])
    }

    @Test
    fun `marking the user drops the tone read only when the mark changes`() {
        val m = meta("""{ $base, "selfSpeaker": "mix-2", "deliveryAssessment": {"tone": "warm"} }""")
        assertNull(m.withSelfSpeaker("mix-2"))
        val moved = requireNotNull(m.withSelfSpeaker("mix-1"))
        assertEquals("mix-1", moved.selfSpeaker)
        assertNull(moved.deliveryAssessment)
        assertNull(requireNotNull(moved.withSelfSpeaker(null)).selfSpeaker)
    }
}
