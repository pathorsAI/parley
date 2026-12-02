package com.pathors.parley.screenshot

import com.pathors.parley.kit.LiveSuggest
import com.pathors.parley.kit.MeetingDraftSchedule
import com.pathors.parley.ui.LibraryRules
import com.pathors.parley.ui.RecordingDetailViewModel
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The fixtures are the product in a screenshot, so they are worth testing: both
 * languages have to be complete (a half-translated set ships a half-translated
 * store listing), and the content has to be the shape the detail screen reads.
 *
 * The deep-link routing itself needs `android.net.Uri` and `BuildConfig`, so it
 * is covered on-device rather than here.
 */
class DemoModeTest {

    private val en = Locale.ENGLISH
    private val zh = Locale.TRADITIONAL_CHINESE

    @Test
    fun `library is populated in both languages`() {
        listOf(en, zh).forEach { locale ->
            val recordings = DemoMode.recordings(locale)
            // Enough for the overview's four recent rows and a See all with more.
            assertEquals(5, recordings.size)
            recordings.forEach { recording ->
                assertTrue(recording.title.isNotBlank())
                assertTrue(recording.snippet.orEmpty().isNotBlank())
                assertTrue(recording.durationMs > 0)
                assertTrue(recording.createdAt > 0)
            }
        }
    }

    @Test
    fun `every language differs, so nothing is left untranslated`() {
        val english = DemoMode.recordings(en)
        val chinese = DemoMode.recordings(zh)
        english.zip(chinese).forEach { (a, b) ->
            assertEquals(a.id, b.id)
            assertNotEquals(a.title, b.title)
            assertNotEquals(a.snippet, b.snippet)
        }
        assertNotEquals(DemoMode.user(en).name, DemoMode.user(zh).name)
    }

    @Test
    fun `the featured recording carries transcript, findings and action items`() {
        listOf(en, zh).forEach { locale ->
            val meta = DemoMode.meta(DemoMode.FEATURED_ID, locale)
            assertNotNull(meta)
            requireNotNull(meta)
            // The six the live screen plays, and the rest of the meeting 評分 scores.
            assertEquals(18, meta.segments.size)
            assertTrue(meta.analyzed)
            assertTrue(meta.segments.all { it.text.isNotBlank() && it.isFinal })
            // Two speakers, both named — the point of the transcript screenshot.
            assertEquals(2, meta.segments.map { meta.speakerKey(it) }.toSet().size)
            assertTrue(meta.segments.all { meta.speakerName(it) != null })

            val findings = RecordingDetailViewModel.readFindings(meta)
            val actions = RecordingDetailViewModel.readActionItems(meta)
            assertEquals(3, findings.size)
            assertEquals(5, actions.size)
            assertTrue(findings.all { it.title.isNotBlank() && it.detail.isNotBlank() })
            assertTrue(findings.all { it.atMs > 0 })
            assertTrue(actions.all { it.text.isNotBlank() && !it.done })
        }
    }

    @Test
    fun `every listed recording opens`() {
        DemoMode.recordings(en).forEach { summary ->
            val meta = DemoMode.meta(summary.id, en)
            assertNotNull(meta)
            requireNotNull(meta)
            assertEquals(summary.id, meta.id)
            assertEquals(summary.title, meta.title)
            assertEquals(summary.durationMs, meta.durationMs, 0.0)
            // The summary's counts have to be the truth about the meta, or a
            // future card that renders them would be lying in a screenshot.
            assertEquals(
                summary.findingsCount ?: 0,
                RecordingDetailViewModel.readFindings(meta).size,
            )
            assertEquals(
                summary.actionItemsCount ?: 0,
                RecordingDetailViewModel.readActionItems(meta).size,
            )
        }
    }

    @Test
    fun `the four-way call has four unnamed speakers and the user marked`() {
        listOf(en, zh).forEach { locale ->
            val meta = requireNotNull(DemoMode.meta(DemoMode.GROUP_ID, locale))
            assertEquals(4, meta.segments.map { meta.speakerKey(it) }.toSet().size)
            assertTrue(meta.speakerNames.isEmpty())
            assertEquals("mix-2", meta.selfSpeaker)
        }
    }

    @Test
    fun `an unknown id has no fixture`() {
        assertNull(DemoMode.meta("not-a-demo-recording", en))
    }

    @Test
    fun `the live script starts mid-conversation and ends unfinished`() {
        listOf(en, zh).forEach { locale ->
            val script = DemoMode.liveScript(locale)
            assertEquals(6, script.size)
            assertTrue(script.all { it.isFinal && it.source == "mix" })
            // Ids are what the UI upserts on; duplicates would collapse rows.
            assertEquals(script.size, script.map { it.id }.toSet().size)

            val tail = DemoMode.liveTail(locale)
            assertFalse(tail.isFinal)
            assertTrue(tail.id.endsWith("-tail"))
            assertTrue(tail.startMs > script.last().startMs)
        }
    }

    @Test
    fun `the drafts fill both overview sections and a see-all, in both languages`() {
        val now = 1_786_498_800_000L
        val folderIds = DemoMode.folders(en).map { it.id }.toSet()
        val english = DemoMode.drafts(en, now)
        val chinese = DemoMode.drafts(zh, now)
        assertEquals(6, english.size)
        assertEquals(english.map { it.id }, chinese.map { it.id })
        english.zip(chinese).forEach { (a, b) ->
            assertTrue(a.title.isNotBlank())
            assertNotEquals(a.title, b.title)
            assertEquals(a.meetingContext.isBlank(), b.meetingContext.isBlank())
            a.meetingFolderId?.let { assertTrue(it in folderIds) }
        }
        val split = MeetingDraftSchedule.split(english, now)
        assertEquals(listOf(DemoMode.DRAFT_FULL_ID), split.startingSoon.map { it.id })
        // More than the drafts section shows, so See all is there; the untimed one last.
        assertTrue(split.later.size > LibraryRules.RECENT_COUNT)
        assertEquals("demo-draft-meridian", split.later.last().id)
        assertTrue(DemoMode.DRAFT_SHORT_ID in split.later.map { it.id })
        val short = english.first { it.id == DemoMode.DRAFT_SHORT_ID }
        assertTrue(short.meetingContext.isEmpty() && short.todos.isEmpty())
        assertNotNull(short.meetingAt)
        assertNotNull(short.meetingFolderId)
    }

    @Test
    fun `nothing points at a real person, company or address`() {
        val text = listOf(en, zh).flatMap { locale ->
            DemoMode.recordings(locale).flatMap { listOf(it.title, it.snippet.orEmpty()) } +
                DemoMode.recordings(locale).mapNotNull { DemoMode.meta(it.id, locale) }
                    .flatMap { meta -> meta.segments.map { it.text } } +
                listOf(DemoMode.user(locale).email)
        }.joinToString(" ")
        assertTrue(DemoMode.user(en).email.endsWith("@example.com"))
        assertFalse(text.contains("pathors", ignoreCase = true))
        assertFalse(text.contains("parley.tw", ignoreCase = true))
    }

    @Test
    fun `folders and the organization exist in both languages`() {
        val english = DemoMode.folders(en).map { it.name } + DemoMode.orgs(en).map { it.name } +
            DemoMode.orgFolders(DemoMode.ORG_ID, en).map { it.name }
        val chinese = DemoMode.folders(zh).map { it.name } + DemoMode.orgs(zh).map { it.name } +
            DemoMode.orgFolders(DemoMode.ORG_ID, zh).map { it.name }
        assertEquals(english.size, chinese.size)
        english.zip(chinese).forEach { (a, b) ->
            assertTrue(a.isNotBlank() && b.isNotBlank())
            assertNotEquals(a, b)
        }
    }

    @Test
    fun `the onboarding invitation is live and named in both languages`() {
        val english = DemoMode.invitations(en)
        val chinese = DemoMode.invitations(zh)
        assertEquals(1, english.size)
        assertEquals(english.map { it.id }, chinese.map { it.id })
        english.zip(chinese).forEach { (a, b) ->
            assertTrue(a.isLive())
            assertTrue(a.organizationName.orEmpty().isNotBlank())
            assertTrue(b.organizationName.orEmpty().isNotBlank())
            assertNotEquals(a.organizationName, b.organizationName)
        }
        // A different org from the one the demo account is already in, so
        // accepting it reads as joining something new.
        assertFalse(english.any { it.organizationId == DemoMode.ORG_ID })
    }

    /**
     * The library shows folder chips and a folder name on the cards, so the
     * fixtures must file some recordings and leave one at the root — every
     * page of the chip row has something on it.
     */
    @Test
    fun `the library has filed and unfiled recordings in live folders`() {
        // One folder is left empty, for the empty card and its empty page.
        assertTrue(DemoMode.recordings(en).none { it.folderId == DemoMode.EMPTY_FOLDER_ID })
        assertTrue(DemoMode.folders(en).any { it.id == DemoMode.EMPTY_FOLDER_ID })
        val folderIds = DemoMode.folders(en).map { it.id }.toSet()
        val filed = DemoMode.recordings(en).mapNotNull { it.folderId }
        assertTrue(filed.isNotEmpty())
        assertTrue(filed.all { it in folderIds })
        assertTrue(DemoMode.recordings(en).any { it.folderId == null })
        assertEquals(
            DemoMode.recordings(en).first { it.id == DemoMode.FEATURED_ID }.folderId,
            DemoMode.meta(DemoMode.FEATURED_ID, en)?.folderId,
        )
    }

    /** Enough folders that the picker scrolls, with the library's own among them. */
    @Test
    fun `the picker folders are many, distinct, and include the library's`() {
        listOf(en, zh).forEach { locale ->
            val picker = DemoMode.pickerFolders(locale)
            assertEquals(16, picker.size)
            assertEquals(picker.size, picker.map { it.id }.toSet().size)
            assertEquals(picker.size, picker.map { it.name }.toSet().size)
            assertTrue(picker.map { it.id }.containsAll(DemoMode.folders(locale).map { it.id }))
        }
    }

    @Test
    fun `the org library is filed into the org's own folders`() {
        val orgFolderIds = DemoMode.orgFolders(DemoMode.ORG_ID, en).map { it.id }.toSet()
        val shared = DemoMode.orgRecordings(DemoMode.ORG_ID, en)
        assertTrue(shared.isNotEmpty())
        assertTrue(shared.mapNotNull { it.folderId }.all { it in orgFolderIds })
        assertTrue(DemoMode.orgRecordings("someone-else", en).isEmpty())
        // Its own set, not the personal one shared in: switching scope has to
        // change the page.
        assertTrue(shared.none { org -> DemoMode.recordings(en).any { it.id == org.id } })
        assertTrue(shared.all { DemoMode.meta(it.id, en) != null })
        assertEquals(DemoMode.ORG_ID, DemoMode.saveDestination().orgId)
        assertTrue(DemoMode.saveDestination().folderId in orgFolderIds)
    }

    /**
     * The `settled` and `adjust` frames: an offer worth capturing — a real name,
     * an existing folder first (so the one-tap accept files somewhere the user
     * knows) and a runner-up that is one too — the shared prompt offers a new
     * folder only when none fits — over the clock name it replaces, in both
     * languages.
     */
    @Test
    fun `the filing suggestion files into a folder the picker knows`() {
        listOf(en, zh).forEach { locale ->
            val suggestion = DemoMode.filingSuggestion(locale)
            val pickerIds = DemoMode.pickerFolders(locale).map { it.id }
            assertTrue(suggestion.title.isNotBlank())
            assertTrue(suggestion.folders.first().folderId in pickerIds)
            assertTrue("every chip a folder the picker knows", suggestion.folders.all { it.folderId in pickerIds })
            assertTrue(suggestion.folders.all { it.reason.isNotBlank() })
            assertNotEquals(suggestion.title, DemoMode.settledTitle(locale))
        }
        assertNotEquals(DemoMode.filingSuggestion(en), DemoMode.filingSuggestion(zh))
        assertNotEquals(DemoMode.settledTitle(en), DemoMode.settledTitle(zh))
    }

    @Test
    fun `the filing scenarios are settled meetings with their own routes`() {
        assertTrue(DemoMode.MeetingScenario.SETTLED.isSettled)
        assertTrue(DemoMode.MeetingScenario.ADJUST.isSettled)
        assertFalse(DemoMode.MeetingScenario.LIVE.isSettled)
        assertFalse(DemoMode.MeetingScenario.INTERRUPTED.isSettled)
        assertEquals(DemoMode.MeetingScenario.ADJUST, DemoMode.MeetingScenario.fromRoute("adjust"))
        assertEquals(DemoMode.MeetingScenario.SETTLED, DemoMode.MeetingScenario.fromRoute("settled"))
    }

    @Test
    fun `the coach tab's cards are a turn, a lull's three directions, and the line on screen, in both languages`() {
        val english = DemoMode.coachCards(en)
        val chinese = DemoMode.coachCards(zh)
        assertEquals(listOf(1, 3, 1), LiveSuggest.shownGroups(english).map { it.items.size })
        assertEquals(english.map { it.id }, chinese.map { it.id })
        english.zip(chinese).forEach { (e, c) -> assertNotEquals(e.text, c.text) }
    }

    private fun assertNotEquals(a: Any?, b: Any?) {
        assertFalse("expected $a and $b to differ", a == b)
    }
}
