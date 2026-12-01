package com.pathors.parley.kit

import org.junit.Assert.assertEquals
import org.junit.Test

/** iOS `SpeakerNamesTests`: the aliases a rename leaves behind follow the desktop's rules. */
class SpeakerNamesTest {

    @Test
    fun `renaming keeps the replaced name`() {
        assertEquals(listOf("Bob"), SpeakerNames.nextAliases(null, previous = "Bob", next = "Robert"))
        assertEquals(listOf("Bob", "Robert"), SpeakerNames.nextAliases(listOf("Bob"), previous = "Robert", next = "Rob"))
    }

    @Test
    fun `an emptied name keeps the old one`() {
        assertEquals(listOf("Bob"), SpeakerNames.nextAliases(null, previous = "Bob", next = " "))
    }

    @Test
    fun `aliases match the desktop rules`() {
        // The desktop's relabel.test cases: typing residue is dropped.
        assertEquals(emptyList<String>(), SpeakerNames.nextAliases(listOf("J", "Ja"), previous = "Jac", next = "Jack"))
        assertEquals(listOf("Speaker 2"), SpeakerNames.nextAliases(null, previous = "Speaker 2", next = "Jack"))
        assertEquals(emptyList<String>(), SpeakerNames.nextAliases(listOf("Jack"), previous = null, next = "Jack"))
    }

    @Test
    fun `only the most recent twenty are kept`() {
        val many = (1..25).map { "Name $it" }
        val kept = SpeakerNames.nextAliases(many, previous = "Zed", next = "Ann")
        assertEquals(SpeakerNames.MAX_ALIASES, kept.size)
        assertEquals("Zed", kept.last())
    }
}
