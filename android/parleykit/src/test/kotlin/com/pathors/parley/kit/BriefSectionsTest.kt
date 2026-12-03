package com.pathors.parley.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private const val BACKGROUND_ONLY = "Just a background."

/** iOS `BriefSectionsTests`: the brief cut at its headings, and the meeting context's two halves. */
class BriefSectionsTest {

    @Test
    fun `cuts at headings and moves the next sections aside`() {
        val brief = listOf(
            "## Where this landed",
            "Moved forward [1:34].",
            "",
            "## Their pain and objections",
            "- nights [0:08]",
            "",
            "## Next steps",
            "- send the quote [2:04]",
        ).joinToString("\n")
        val split = BriefSections.split(brief)
        assertEquals("", split.lead)
        assertEquals(listOf(BriefSections.Key.WHERE_LANDED, BriefSections.Key.PAIN_OBJECTIONS), split.sections.map { it.key })
        assertEquals("Moved forward [1:34].", split.sections[0].body)
        assertEquals(listOf(BriefSections.Key.NEXT_STEPS), split.next.map { it.key })
        assertEquals("- send the quote [2:04]", split.next[0].body)
    }

    @Test
    fun `a brief without headings is one lead`() {
        val split = BriefSections.split("**Held at forty.** More [0:12].")
        assertEquals("**Held at forty.** More [0:12].", split.lead)
        assertTrue(split.sections.isEmpty())
        assertTrue(split.next.isEmpty())
    }

    @Test
    fun `unknown headings keep their text and bolded headings are unwrapped`() {
        val split = BriefSections.split("intro\n**## Decisions**\n- one\n## Risks：\n- two\n### Sub\n- three")
        assertEquals("intro", split.lead)
        assertEquals(listOf(BriefSections.Key.DECISIONS, null), split.sections.map { it.key })
        assertEquals("Risks：", split.sections[1].title)
        assertEquals("- two\n### Sub\n- three", split.sections[1].body)
    }

    @Test
    fun `empty sections are dropped`() {
        val split = BriefSections.split("## Highlights\n\n## Suggested next agenda\n- ask about budget")
        assertTrue(split.sections.isEmpty())
        assertEquals(listOf(BriefSections.Key.NEXT_AGENDA), split.next.map { it.key })
    }

    @Test
    fun `a curly apostrophe heading is known`() {
        assertEquals(BriefSections.Key.UNKNOWNS, BriefSections.key("What we still don’t know"))
    }

    // ── meeting context ──

    @Test
    fun `notes and background split at the heading`() {
        val context = "Prepared background.\n\n會議中的筆記：\n- ask about Okta"
        assertEquals("Prepared background.", MeetingContextParts.background(context))
        assertEquals("- ask about Okta", MeetingContextParts.notes(context))
    }

    @Test
    fun `notes only and background only`() {
        assertEquals("- one", MeetingContextParts.notes("Notes taken during the meeting:\n- one"))
        assertEquals("", MeetingContextParts.background("Notes taken during the meeting:\n- one"))
        assertEquals("", MeetingContextParts.notes(BACKGROUND_ONLY))
        assertEquals(BACKGROUND_ONLY, MeetingContextParts.background(BACKGROUND_ONLY))
    }

    @Test
    fun `the last heading wins`() {
        val context = "bg\n\nNotes taken during the meeting:\nold\n\n會議中的筆記：\nnew"
        assertEquals("new", MeetingContextParts.notes(context))
    }
}
