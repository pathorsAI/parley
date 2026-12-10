package com.pathors.parley.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Settings › What's New: which notes it lists, in what order, and which tab it opens on. */
class ReleaseNotesBundleTest {
    private companion object {
        const val NOTE_A = "2026-01-a"
    }


    private fun note(id: String, android: String?, features: List<String>? = null, kind: AnnouncementKind? = null) =
        Announcement(
            id = id,
            ships = Announcement.Ships(android = android, ios = "9.9"),
            kind = kind,
            features = features,
            copy = emptyMap(),
        )

    private fun feature(id: String, order: Int? = null, title: String = id) = FeatureGuideEntry(
        id = id,
        order = order,
        copy = mapOf(
            Announcement.ENGLISH to FeatureGuideEntry.Copy(title = title, body = "b", steps = listOf("s")),
        ),
    )

    @Test
    fun `updates are the notes this build has shipped, newest first`() {
        val bundle = ReleaseNotesBundle.make(
            notes = listOf(
                note("2026-09-old", "1.14"),
                note("2026-11-future", "1.31"),
                note("2026-10-a", "1.16"),
                note("2026-10-b", "1.16"),
                note("2026-10-ios-only", null),
                note("2026-10-fix", "1.15", kind = AnnouncementKind.Fixed),
            ),
            features = emptyList(),
            appVersion = "1.16.2",
        )

        assertEquals(
            listOf("2026-10-b", "2026-10-a", "2026-10-fix", "2026-09-old"),
            bundle.updates.map { it.note.id },
        )
    }

    @Test
    fun `versions sort numerically`() {
        val bundle = ReleaseNotesBundle.make(
            listOf(note(NOTE_A, "1.9"), note("2026-01-b", "1.10")),
            emptyList(),
            "2.0",
        )

        assertEquals(listOf("2026-01-b", NOTE_A), bundle.updates.map { it.note.id })
    }

    @Test
    fun `an unreadable version lists no notes but still has the guide`() {
        val bundle = ReleaseNotesBundle.make(listOf(note(NOTE_A, "1.0")), listOf(feature("f")), "")

        assertTrue(bundle.updates.isEmpty())
        assertEquals(listOf("f"), bundle.guide.map { it.id })
    }

    @Test
    fun `how-to is the linked features in the listed order, missing ones dropped`() {
        val bundle = ReleaseNotesBundle.make(
            listOf(note("2026-12-x", "1.30", features = listOf("b", "missing", "a"))),
            listOf(feature("a"), feature("b")),
            "1.30",
        )

        assertEquals(listOf("b", "a"), bundle.updates.single().howTo.map { it.id })
    }

    @Test
    fun `the guide sorts by order, absent as 100, then English title`() {
        val bundle = ReleaseNotesBundle.make(
            emptyList(),
            listOf(
                feature("late", order = 200),
                feature("zulu", title = "Zulu"),
                feature("alpha", title = "Alpha"),
                feature("first", order = 10),
                feature("hundred", order = 100, title = "Middle"),
            ),
            "1.0",
        )

        assertEquals(listOf("first", "alpha", "hundred", "zulu", "late"), bundle.guide.map { it.id })
    }

    @Test
    fun `the guide is the default tab for two weeks after a fresh install`() {
        val day = 86_400_000L
        val installed = 1_765_000_000_000L

        assertEquals(ReleaseNotesBundle.Tab.GUIDE, ReleaseNotesBundle.defaultTab(installed, installed))
        assertEquals(ReleaseNotesBundle.Tab.GUIDE, ReleaseNotesBundle.defaultTab(installed, installed + 14 * day - 1))
        assertEquals(ReleaseNotesBundle.Tab.UPDATES, ReleaseNotesBundle.defaultTab(installed, installed + 14 * day))
        assertEquals(ReleaseNotesBundle.Tab.UPDATES, ReleaseNotesBundle.defaultTab(null, installed))
    }

    @Test
    fun `the loader sorts notes and features and skips what is not an entry`() {
        val feature = """{"id":"f","type":"feature","copy":{"en":{"title":"t","body":"b","steps":["s"]}}}"""
        val noteJson = """{"id":"2026-01-n","ships":{"android":"1.0"},"copy":{}}"""
        val typedNote = """{"id":"2026-01-t","type":"note","ships":{"android":"1.0"},"copy":{}}"""

        val contents = ReleaseNotesCatalog.load(
            mapOf(
                "config.json" to """{"product":"parley"}""",
                "2026-01-n.json" to noteJson,
                "2026-01-t.json" to typedNote,
                "features/f.json" to feature,
                "features/_draft.json" to feature,
                "future.json" to """{"id":"x","type":"tutorial","copy":{}}""",
                "README.md" to "# hi",
                "broken.json" to "{ nope",
            ),
        )

        assertEquals(listOf("2026-01-n", "2026-01-t"), contents.notes.map { it.id })
        assertEquals(listOf("f"), contents.features.map { it.id })
        assertEquals(contents.notes, AnnouncementCatalog.load(mapOf("2026-01-n.json" to noteJson, "2026-01-t.json" to typedNote, "features/f.json" to feature)))
    }

    @Test
    fun `each getting-started step names its feature`() {
        assertEquals(
            listOf("record-a-meeting", "file-into-folders", "replay-from-a-line", "hand-to-your-ai"),
            GettingStartedStep.entries.map { it.featureId },
        )
    }
}
