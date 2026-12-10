package com.pathors.parley.onboarding

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.pathors.parley.feedback.Log
import android.content.res.AssetManager
import com.pathors.parley.kit.AnnouncementGate
import com.pathors.parley.kit.AnnouncementState
import com.pathors.parley.kit.FeatureGuideEntry
import com.pathors.parley.kit.ReleaseNotesBundle
import com.pathors.parley.kit.ReleaseNotesCatalog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json

private const val TAG = "Announcements"

/**
 * The Preferences DataStore behind the What's New sheet: which announcements
 * this phone is done with. Its own file, like `parley_onboarding`: it is about
 * this install, not the account, so signing out (which clears `parley_auth`)
 * must not bring an old sheet back.
 */
internal val Context.parleyAnnouncementsStore: DataStore<Preferences> by
    preferencesDataStore(name = "parley_announcements")

/**
 * Which announcements this phone is done with, persisted — iOS
 * `AnnouncementStore`.
 *
 * A thin shell over [AnnouncementGate] (parleykit, where the rules are
 * unit-tested). The announcements themselves are the repository's
 * `announcements/` folder — release notes and the feature guide — bundled into
 * the APK's assets at build time (`copyAnnouncementAssets` in
 * `app/build.gradle.kts`) and read once. The pop-up reads the notes; Settings ›
 * What's New reads both ([releaseNotes]), and the getting-started checklist
 * reads the features ([features]).
 *
 * ## Who never sees one
 *
 * A fresh install. The first launch of a build with no stored state asks
 * whether a session token is *already* stored: if so, the user signed in under
 * an earlier build and is updating; if not, every bundled announcement is marked
 * seen and the moment is kept as the install date, which decides the tab
 * Settings › What's New opens on. The store is built with the [com.pathors.parley.AppContainer], before
 * anybody could finish a browser sign-in — the same trick, for the same reason,
 * as [GettingStartedStore] — so a new user's first sign-in is never mistaken
 * for an old one.
 *
 * Unlike the checklist there is no library-based second check: a desktop user
 * signing in on a new phone is new *to this app*, and "what's new in 1.17" is a
 * sentence about the phone app they have never seen.
 *
 * ## No collector
 *
 * Nothing here holds a `store.data` collector open. The sheet asks at most
 * once per foreground, so every read is a one-shot `first()`, taken only after
 * the first-launch write has landed, and serialised with the writes by one
 * mutex: no read can start while a write is in flight, which is the window
 * DataStore 1.1.x loses updates in (see [GettingStartedStore]'s `preferences`).
 */
class AnnouncementStore(
    private val store: DataStore<Preferences>,
    scope: CoroutineScope,
    /** Everything the APK carries, notes and features. Read once, off the main thread. */
    bundled: suspend () -> ReleaseNotesCatalog.Contents,
    /** Whether a session token is stored right now. Asked once, at first launch. */
    hadStoredSession: suspend () -> Boolean,
    /** The running build's `versionName`. */
    private val appVersion: String,
    /**
     * Whether the Parley keyboard has been used on this phone
     * (`ime/VoiceTypingSettings.keyboardUsed`). Asked on every [decide], so a
     * keyboard announcement waiting for it shows on the first foreground after
     * the keyboard is picked up.
     */
    private val keyboardUsed: suspend () -> Boolean = { false },
    /** Epoch ms; the install date a fresh install records. */
    private val clock: () -> Long = System::currentTimeMillis,
) {

    private val mutex = Mutex()

    private val contents: Deferred<ReleaseNotesCatalog.Contents> = scope.async {
        runCatching { bundled() }
            .onFailure { Log.w(TAG, "could not read the bundled announcements", it) }
            .getOrDefault(ReleaseNotesCatalog.Contents())
    }

    /**
     * The one-time migration, started as the store is built. Every read and
     * write waits for it.
     */
    private val initialized: Deferred<Unit> = scope.async {
        val all = contents.await().notes
        mutex.withLock {
            runCatching {
                store.edit { preferences ->
                    if (preferences[STATE_KEY] == null) {
                        preferences[STATE_KEY] = encode(AnnouncementGate.initial(all, hadStoredSession(), clock()))
                    }
                }
            }.onFailure { Log.w(TAG, "could not initialise the announcement state", it) }
        }
    }

    /**
     * What to show right now, if anything. See [AnnouncementGate.decide].
     *
     * A state that cannot be read shows nothing: the sheet is the app talking
     * about itself, and the one safe answer to "have they seen this?" when the
     * record is gone is yes.
     */
    suspend fun decide(): AnnouncementGate.Decision {
        initialized.await()
        val state = mutex.withLock { read() } ?: return AnnouncementGate.Decision.NOTHING
        val usedKeyboard = runCatching { keyboardUsed() }
            .onFailure { if (it is CancellationException) throw it }
            .getOrDefault(false)
        return AnnouncementGate.decide(contents.await().notes, state, appVersion, usedKeyboard)
    }

    /** What Settings › What's New draws, and the tab it opens on. */
    data class ReleaseNotes(val bundle: ReleaseNotesBundle, val initialTab: ReleaseNotesBundle.Tab)

    /**
     * Every note this build has shipped and the feature guide, with the tab to
     * open on ([ReleaseNotesBundle.defaultTab]: the guide for two weeks after a
     * fresh install). A state that cannot be read opens on the list.
     */
    suspend fun releaseNotes(): ReleaseNotes {
        initialized.await()
        val all = contents.await()
        val installedAt = mutex.withLock { read() }?.installedAt
        return ReleaseNotes(
            bundle = ReleaseNotesBundle.make(all.notes, all.features, appVersion),
            initialTab = ReleaseNotesBundle.defaultTab(installedAt, clock()),
        )
    }

    /** The bundled guide features, unsorted — the checklist looks them up by id. */
    suspend fun features(): List<FeatureGuideEntry> = contents.await().features

    /** Never show [ids] on this phone again. */
    suspend fun markSeen(ids: Set<String>) {
        if (ids.isEmpty()) return
        initialized.await()
        mutex.withLock {
            try {
                store.edit { preferences ->
                    val current = decode(preferences[STATE_KEY]) ?: AnnouncementState()
                    if (!current.seen.containsAll(ids)) {
                        preferences[STATE_KEY] = encode(current.copy(seen = current.seen + ids))
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "could not save the announcement state", e)
            }
        }
    }

    private suspend fun read(): AnnouncementState? =
        try {
            decode(store.data.first()[STATE_KEY])
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "could not read the announcement state", e)
            null
        }

    companion object {
        private val STATE_KEY = stringPreferencesKey("announcements.v1")

        /** Where `copyAnnouncementAssets` puts the folder inside the APK. */
        const val ASSET_FOLDER = "announcements"

        private val json = Json { ignoreUnknownKeys = true }

        internal fun encode(state: AnnouncementState): String =
            json.encodeToString(AnnouncementState.serializer(), state)

        /** A value that no longer decodes is treated as absent rather than as a crash. */
        internal fun decode(value: String?): AnnouncementState? =
            value?.let { runCatching { json.decodeFromString(AnnouncementState.serializer(), it) }.getOrNull() }

        /**
         * The bundled `announcements/` folder, subfolders included. Empty if it
         * is missing, which is a build without announcements rather than an
         * error. Blocking I/O.
         */
        fun loadBundled(context: Context): ReleaseNotesCatalog.Contents {
            val files = mutableMapOf<String, String>()
            collect(context.assets, ASSET_FOLDER, "", files)
            return ReleaseNotesCatalog.load(files)
        }

        /**
         * Android lists assets one directory at a time, and a file lists as
         * empty — so a name with children is a folder to walk, and one without
         * is a file. Keys are relative to [ASSET_FOLDER], `/`-separated.
         */
        private fun collect(assets: AssetManager, root: String, relative: String, into: MutableMap<String, String>) {
            val dir = if (relative.isEmpty()) root else "$root/$relative"
            for (name in assets.list(dir).orEmpty()) {
                val path = if (relative.isEmpty()) name else "$relative/$name"
                if (assets.list("$root/$path").orEmpty().isNotEmpty()) {
                    collect(assets, root, path, into)
                } else if (ReleaseNotesCatalog.isEntryPath(path)) {
                    into[path] = assets.open("$root/$path").bufferedReader().use { it.readText() }
                }
            }
        }
    }
}
