package com.pathors.parley.kit

import com.pathors.parley.kit.ActionOwners.Kind
import com.pathors.parley.kit.ActionOwners.Owner
import org.junit.Assert.assertEquals
import org.junit.Test

/** iOS `ActionOwnersTests`: 後續行動 grouped by owner, following the speaker names. */
class ActionOwnersTest {

    private data class Item(val id: String, val owner: String? = null, val ownerKey: String? = null)

    private val english = SpeakerLabel.Strings(
        you = "You",
        youNumbered = "You %1\$d",
        them = "Them",
        remoteNumbered = "Remote %1\$d",
        lettered = "Speaker %1\$s",
    )

    private fun seg(speaker: Int, ms: Long, source: String = "mix") =
        TranscriptSegment("$source-$speaker-$ms", source, speaker, "words", true, ms, ms + 1000)

    private val threeSpeakers = listOf(seg(1, 0), seg(2, 2000), seg(3, 4000))

    private fun speakers(
        names: Map<String, String> = emptyMap(),
        aliases: Map<String, List<String>> = emptyMap(),
        selfKey: String? = null,
        segments: List<TranscriptSegment> = threeSpeakers,
    ) = ActionOwners.Speakers(segments, names, aliases, selfKey, english)

    private fun group(items: List<Item>, speakers: ActionOwners.Speakers) =
        ActionOwners.group(items, { Owner(it.owner, it.ownerKey) }, speakers)

    @Test
    fun `the user first, then speakers, then names, then nobody`() {
        val groups = group(
            listOf(
                Item("a"),
                Item("b", owner = "Dana"),
                Item("c", owner = "Speaker 1"),
                Item("d", owner = "Jack"),
                Item("e", owner = "Speaker 3", ownerKey = "mix-3"),
            ),
            speakers(names = mapOf("mix-2" to "Jack"), selfKey = "mix-2"),
        )
        assertEquals(
            listOf(
                Kind.Speaker("mix-2", true),
                Kind.Speaker("mix-1", false),
                Kind.Speaker("mix-3", false),
                Kind.Named,
                Kind.Unassigned,
            ),
            groups.map { it.kind },
        )
        assertEquals(listOf(listOf("d"), listOf("c"), listOf("e"), listOf("b"), listOf("a")), groups.map { g -> g.items.map { it.id } })
        assertEquals("Jack", groups[0].name)
        assertEquals("Dana", groups[3].name)
        assertEquals(null, groups[4].name)
    }

    @Test
    fun `a renamed speaker keeps their items`() {
        val items = listOf(Item("a", owner = "Bob", ownerKey = "mix-1"))
        val groups = group(items, speakers(names = mapOf("mix-1" to "Robert")))
        assertEquals("Robert", groups.first().name)
        assertEquals(Kind.Speaker("mix-1", false), groups.first().kind)
    }

    @Test
    fun `an owner two speakers could be is not guessed`() {
        val groups = group(listOf(Item("a", owner = "Sam")), speakers(names = mapOf("mix-1" to "Sam", "mix-2" to "Sam")))
        assertEquals(listOf<Kind>(Kind.Named), groups.map { it.kind })
    }

    @Test
    fun `an owner written as the unnamed label is stamped before a rename and follows it`() {
        // The model wrote the label the transcript showed: "Speaker B".
        val before = speakers()
        val lines = ActionOwners.firstLines(before.segments)
        val stamped = ActionOwners.ownerSpeakerKey(Owner("Speaker B", null), lines, before)
        assertEquals("mix-2", stamped)
        val after = group(listOf(Item("a", owner = "Speaker B", ownerKey = stamped)), speakers(names = mapOf("mix-2" to "Morgan")))
        assertEquals(Kind.Speaker("mix-2", false), after.first().kind)
        assertEquals("Morgan", after.first().name)
    }

    @Test
    fun `an owner written as an earlier name finds the speaker`() {
        val groups = group(
            listOf(Item("a", owner = "Mo")),
            speakers(
                names = mapOf("mix-2" to "Morgan"),
                aliases = mapOf("mix-2" to listOf("Mo")),
                segments = listOf(seg(1, 0), seg(2, 2000)),
            ),
        )
        assertEquals("Morgan", groups.first().name)
    }

    @Test
    fun `the desktop's English prompt labels name a speaker`() {
        val segments = listOf(seg(1, 0, "me"), seg(1, 2000, "them"), seg(2, 4000, "them"))
        val s = speakers(segments = segments)
        val lines = ActionOwners.firstLines(segments)
        assertEquals("me-1", ActionOwners.ownerSpeakerKey(Owner("Me", null), lines, s))
        assertEquals("them-2", ActionOwners.ownerSpeakerKey(Owner("remote 2", null), lines, s))
        assertEquals(null, ActionOwners.ownerSpeakerKey(Owner(" ", null), lines, s))
    }

    @Test
    fun `no items, no groups`() {
        assertEquals(emptyList<ActionOwners.Group<Item>>(), group(emptyList(), speakers()))
    }
}
