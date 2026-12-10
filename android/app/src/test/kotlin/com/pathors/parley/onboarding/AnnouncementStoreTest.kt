package com.pathors.parley.onboarding

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import com.pathors.parley.kit.Announcement
import com.pathors.parley.kit.AnnouncementGate
import com.pathors.parley.kit.AnnouncementKind
import com.pathors.parley.kit.ReleaseNotesBundle
import com.pathors.parley.kit.ReleaseNotesCatalog
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * The announcement state's persistence: who starts with everything seen, and
 * that "seen" survives a relaunch. The rules themselves are parleykit's
 * `AnnouncementGateTest`; this is the shell.
 */
class AnnouncementStoreTest {

    @get:Rule
    val temporary = TemporaryFolder()

    private val scopes = mutableListOf<CoroutineScope>()

    @After
    fun tearDown() {
        scopes.forEach { it.cancel() }
    }

    private val bundled = listOf(announcement(OLD, "1.15"), announcement(NEW, "1.16"))

    private var now = INSTALLED_AT

    private fun announcement(id: String, android: String, kind: AnnouncementKind? = null): Announcement {
        val copy = Announcement.Copy(badge = "b", title = "t", body = "x", also = "a", button = "ok")
        return Announcement(
            id = id,
            ships = Announcement.Ships(android = android),
            kind = kind,
            copy = mapOf(Announcement.ENGLISH to copy, Announcement.TRADITIONAL_CHINESE to copy),
        )
    }

    private fun file() = File(temporary.root, "announcements.preferences_pb")

    private fun store(
        file: File,
        hadSession: Boolean,
        version: String = "1.16",
        onSessionAsked: () -> Unit = {},
        notes: List<Announcement> = bundled,
    ): AnnouncementStore {
        val scope = CoroutineScope(Dispatchers.IO + SupervisorJob()).also { scopes += it }
        return AnnouncementStore(
            store = PreferenceDataStoreFactory.create(scope = scope, produceFile = { file }),
            scope = scope,
            bundled = { ReleaseNotesCatalog.Contents(notes, emptyList()) },
            hadStoredSession = {
                onSessionAsked()
                hadSession
            },
            appVersion = version,
            clock = { now },
        )
    }

    /** A second store on the same file, after the first has let go of it. */
    private fun relaunch(file: File, hadSession: Boolean, onSessionAsked: () -> Unit = {}): AnnouncementStore {
        runBlocking { scopes.forEach { it.coroutineContext.job.cancelAndJoin() } }
        scopes.clear()
        return store(file, hadSession, onSessionAsked = onSessionAsked)
    }

    private fun <T> await(block: suspend () -> T): T = runBlocking { withTimeout(TIMEOUT_MS) { block() } }

    @Test
    fun `a fresh install is shown nothing`() {
        val store = store(file(), hadSession = false)

        assertEquals(AnnouncementGate.Decision.NOTHING, await { store.decide() })
    }

    @Test
    fun `a fresh install stays quiet after it signs in`() {
        val file = file()
        await { store(file, hadSession = false).decide() }

        // The next launch has a session now; the first launch already settled it.
        val relaunched = relaunch(file, hadSession = true)

        assertEquals(AnnouncementGate.Decision.NOTHING, await { relaunched.decide() })
    }

    @Test
    fun `an existing user updating is shown the newest, with the older one retired`() {
        val decision = await { store(file(), hadSession = true).decide() }

        assertEquals(NEW, decision.show?.id)
        assertEquals(setOf(OLD, NEW), decision.retire)
    }

    @Test
    fun `seen survives a relaunch, and the session is asked about only once`() {
        val file = file()
        var asked = 0
        val first = store(file, hadSession = true, onSessionAsked = { asked++ })
        val decision = await { first.decide() }
        await { first.markSeen(decision.retire) }

        val relaunched = relaunch(file, hadSession = true, onSessionAsked = { asked++ })

        assertEquals(AnnouncementGate.Decision.NOTHING, await { relaunched.decide() })
        assertEquals(1, asked)
    }

    @Test
    fun `a newer build shows what it ships to someone who read the last one`() {
        val file = file()
        val first = store(file, hadSession = true, version = "1.15")
        val old = await { first.decide() }
        assertEquals(OLD, old.show?.id)
        await { first.markSeen(old.retire) }

        runBlocking { scopes.forEach { it.coroutineContext.job.cancelAndJoin() } }
        scopes.clear()
        val updated = store(file, hadSession = true, version = "1.16")

        assertEquals(NEW, await { updated.decide() }.show?.id)
    }

    @Test
    fun `a fresh install opens What's New on the guide for two weeks, and seen keeps the date`() {
        val file = file()
        val store = store(file, hadSession = false)
        assertEquals(ReleaseNotesBundle.Tab.GUIDE, await { store.releaseNotes() }.initialTab)

        await { store.markSeen(setOf("something-else")) }
        now = INSTALLED_AT + 15 * DAY_MS
        val relaunched = relaunch(file, hadSession = true)

        assertEquals(ReleaseNotesBundle.Tab.UPDATES, await { relaunched.releaseNotes() }.initialTab)
        now = INSTALLED_AT + DAY_MS
        assertEquals(
            "markSeen must not drop the install date",
            ReleaseNotesBundle.Tab.GUIDE,
            await { relaunched.releaseNotes() }.initialTab,
        )
    }

    @Test
    fun `someone who updated opens What's New on the list, newest first`() {
        val notes = await { store(file(), hadSession = true).releaseNotes() }

        assertEquals(ReleaseNotesBundle.Tab.UPDATES, notes.initialTab)
        assertEquals(listOf(NEW, OLD), notes.bundle.updates.map { it.note.id })
    }

    @Test
    fun `a fix is listed but never pops up`() {
        val store = store(file(), hadSession = true, notes = listOf(announcement(FIX, "1.16", AnnouncementKind.Fixed)))

        assertEquals(AnnouncementGate.Decision.NOTHING, await { store.decide() })
        assertEquals(listOf(FIX), await { store.releaseNotes() }.bundle.updates.map { it.note.id })
    }

    private companion object {
        const val INSTALLED_AT = 1_765_000_000_000L
        const val DAY_MS = 86_400_000L
        const val FIX = "2026-10-fix"
        const val TIMEOUT_MS = 20_000L
        const val OLD = "2026-09-old"
        const val NEW = "2026-10-new"
    }
}
