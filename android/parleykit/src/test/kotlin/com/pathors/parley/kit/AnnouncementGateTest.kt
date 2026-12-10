package com.pathors.parley.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * iOS `AnnouncementGateTests`, case for case, with Android's version
 * (`ships.android`) and Android's audiences (the keyboard once it has been used).
 */
class AnnouncementGateTest {

    private fun item(
        id: String,
        android: String?,
        ios: String? = null,
        desktop: String? = null,
        audience: AnnouncementAudience? = null,
        kind: AnnouncementKind? = null,
    ): Announcement {
        val copy = Announcement.Copy(badge = "b", title = "t", body = "x", also = "a", button = "ok")
        return Announcement(
            id = id,
            ships = Announcement.Ships(ios = ios, android = android, desktop = desktop),
            audience = audience,
            kind = kind,
            copy = mapOf(Announcement.ENGLISH to copy, Announcement.TRADITIONAL_CHINESE to copy),
        )
    }

    private fun decide(
        announcements: List<Announcement>,
        state: AnnouncementState = AnnouncementState(),
        appVersion: String,
        keyboardUsed: Boolean = false,
    ) = AnnouncementGate.decide(announcements, state, appVersion, keyboardUsed)

    // first launch

    @Test
    fun `a new install sees nothing and has everything marked seen`() {
        val bundled = listOf(item("a", android = "1.16"), item("b", android = "1.30"))

        val state = AnnouncementGate.initial(bundled, hadStoredSession = false, now = NOW)

        assertEquals(setOf("a", "b"), state.seen)
        assertEquals("a fresh install records when it was installed", NOW, state.installedAt)
        assertEquals(AnnouncementGate.Decision.NOTHING, decide(bundled, state, "1.16"))
    }

    @Test
    fun `an existing user upgrading is shown it`() {
        val bundled = listOf(item("a", android = "1.16"))

        val state = AnnouncementGate.initial(bundled, hadStoredSession = true, now = NOW)
        val decision = decide(bundled, state, "1.16")

        assertEquals(emptySet<String>(), state.seen)
        assertNull("an update's install date is unknown", state.installedAt)
        assertEquals("a", decision.show?.id)
        assertEquals(setOf("a"), decision.retire)
    }

    // versions

    @Test
    fun `an announcement for a later version waits`() {
        assertEquals(
            AnnouncementGate.Decision.NOTHING,
            decide(listOf(item("a", android = "1.17")), appVersion = "1.16"),
        )
    }

    @Test
    fun `an earlier version still shows to someone who skipped it`() {
        assertEquals("a", decide(listOf(item("a", android = "1.9")), appVersion = "1.10").show?.id)
    }

    @Test
    fun `other platforms' versions are irrelevant on Android`() {
        val androidToo = item("a", android = "1.16")
        val iosOnly = item("b", android = null, ios = "1.24", desktop = "0.9")

        val decision = decide(listOf(androidToo, iosOnly), appVersion = "9.0")

        assertEquals("a", decision.show?.id)
        assertEquals("an iOS-only entry is not ours to retire", setOf("a"), decision.retire)
        assertEquals(AnnouncementGate.Decision.NOTHING, decide(listOf(iosOnly), appVersion = "9.0"))
    }

    @Test
    fun `an unreadable app version shows nothing`() {
        assertEquals(
            AnnouncementGate.Decision.NOTHING,
            decide(listOf(item("a", android = "1.0")), appVersion = ""),
        )
    }

    // several at once

    @Test
    fun `only the newest shows and the older ones are retired with it`() {
        val bundled = listOf(
            item(OLD, android = "1.14"),
            item(NEW, android = "1.16"),
            item(MID, android = "1.15"),
            item(FUTURE, android = "1.18"),
        )

        val decision = decide(bundled, appVersion = "1.16.1")

        assertEquals(NEW, decision.show?.id)
        assertEquals(setOf(OLD, MID, NEW), decision.retire)
    }

    @Test
    fun `two in the same version break the tie on the later id`() {
        val decision = decide(
            listOf(item(SAME_VERSION_LATER, android = "1.16"), item(SAME_VERSION_EARLIER, android = "1.16")),
            appVersion = "1.16",
        )

        assertEquals(SAME_VERSION_LATER, decision.show?.id)
        assertEquals(setOf(SAME_VERSION_EARLIER, SAME_VERSION_LATER), decision.retire)
    }

    // audience

    @Test
    fun `a keyboard announcement waits while the keyboard has not been used`() {
        val bundled = listOf(item("kb", android = "1.16", audience = AnnouncementAudience.Keyboard))

        assertEquals(AnnouncementGate.Decision.NOTHING, decide(bundled, appVersion = "1.16"))
    }

    @Test
    fun `a keyboard announcement shows once the keyboard has been used`() {
        val bundled = listOf(item("kb", android = "1.16", audience = AnnouncementAudience.Keyboard))

        val decision = decide(bundled, appVersion = "1.16", keyboardUsed = true)

        assertEquals("kb", decision.show?.id)
        assertEquals(setOf("kb"), decision.retire)
    }

    @Test
    fun `a keyboard announcement left waiting is still there when the keyboard is picked up`() {
        val bundled = listOf(
            item(OLDER_FOR_ALL, android = "1.15"),
            item(NEWER_KEYBOARD, android = "1.16", audience = AnnouncementAudience.Keyboard),
        )
        // Before the keyboard: the older one shows and is retired on its own.
        val before = decide(bundled, appVersion = "1.16")
        assertEquals(OLDER_FOR_ALL, before.show?.id)

        val after = decide(bundled, AnnouncementState(before.retire), "1.16", keyboardUsed = true)

        assertEquals(NEWER_KEYBOARD, after.show?.id)
    }

    @Test
    fun `an unknown audience stays unmet even with the keyboard used`() {
        assertFalse(
            AnnouncementGate.audienceMet(AnnouncementAudience.Unknown("watch"), keyboardUsed = true),
        )
        assertTrue(AnnouncementGate.audienceMet(AnnouncementAudience.All, keyboardUsed = false))
    }

    @Test
    fun `an unmet audience falls back to the newest one that is met`() {
        val bundled = listOf(
            item(OLDER_FOR_ALL, android = "1.15"),
            item(NEWER_KEYBOARD, android = "1.16", audience = AnnouncementAudience.Keyboard),
        )

        val decision = decide(bundled, appVersion = "1.16")

        assertEquals(OLDER_FOR_ALL, decision.show?.id)
        assertEquals("the newer keyboard one is left alone", setOf(OLDER_FOR_ALL), decision.retire)
    }

    @Test
    fun `a newer announcement retires an older one whose audience is unmet`() {
        val bundled = listOf(
            item(OLDER_KEYBOARD, android = "1.15", audience = AnnouncementAudience.Keyboard),
            item(NEWER_FOR_ALL, android = "1.16", audience = AnnouncementAudience.All),
        )

        val decision = decide(bundled, appVersion = "1.16")

        assertEquals(NEWER_FOR_ALL, decision.show?.id)
        assertEquals(setOf(OLDER_KEYBOARD, NEWER_FOR_ALL), decision.retire)
    }

    @Test
    fun `an audience this build does not know is unmet`() {
        val decoded = AnnouncementCatalog.decode(
            """{"id":"x","ships":{"android":"1.0"},"audience":"watch","copy":{}}""",
        )

        assertEquals(AnnouncementAudience.Unknown("watch"), decoded.audience)
        assertEquals(AnnouncementGate.Decision.NOTHING, decide(listOf(decoded), appVersion = "1.0"))
    }

    // kind

    @Test
    fun `a fix never pops up`() {
        assertEquals(
            AnnouncementGate.Decision.NOTHING,
            decide(listOf(item("fix", android = "1.16", kind = AnnouncementKind.Fixed)), appVersion = "1.16"),
        )
    }

    @Test
    fun `an improvement pops up like something new`() {
        val decision = decide(listOf(item("better", android = "1.16", kind = AnnouncementKind.Improved)), appVersion = "1.16")

        assertEquals("better", decision.show?.id)
    }

    @Test
    fun `a newer fix does not hide the newest note that may pop up`() {
        val bundled = listOf(
            item(OLDER_FOR_ALL, android = "1.15"),
            item(NEWER_FIX, android = "1.16", kind = AnnouncementKind.Fixed),
        )

        val decision = decide(bundled, appVersion = "1.16")

        assertEquals(OLDER_FOR_ALL, decision.show?.id)
        assertEquals("the newer fix is not retired by an older note", setOf(OLDER_FOR_ALL), decision.retire)
    }

    @Test
    fun `an older fix is retired when something newer shows`() {
        val bundled = listOf(
            item(OLDER_FIX, android = "1.15", kind = AnnouncementKind.Fixed),
            item(NEWER_FOR_ALL, android = "1.16"),
        )

        val decision = decide(bundled, appVersion = "1.16")

        assertEquals(NEWER_FOR_ALL, decision.show?.id)
        assertEquals(setOf(OLDER_FIX, NEWER_FOR_ALL), decision.retire)
    }

    @Test
    fun `a kind this build does not know decodes and does not pop up`() {
        val decoded = AnnouncementCatalog.decode(
            """{"id":"x","ships":{"android":"1.0"},"kind":"deprecated","copy":{}}""",
        )

        assertEquals(AnnouncementKind.Unknown("deprecated"), decoded.kind)
        assertEquals(AnnouncementGate.Decision.NOTHING, decide(listOf(decoded), appVersion = "1.0"))
    }

    @Test
    fun `an absent kind is new`() {
        val decoded = AnnouncementCatalog.decode("""{"id":"x","ships":{"android":"1.0"},"copy":{}}""")

        assertNull(decoded.kind)
        assertEquals(AnnouncementKind.New, decoded.resolvedKind)
        assertEquals("x", decide(listOf(decoded), appVersion = "1.0").show?.id)
    }

    // stored state

    @Test
    fun `a state stored before the install date existed still decodes`() {
        val json = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }

        val old = json.decodeFromString(AnnouncementState.serializer(), """{"seen":["a","b"]}""")

        assertEquals(setOf("a", "b"), old.seen)
        assertNull(old.installedAt)
        val roundTrip = json.decodeFromString(
            AnnouncementState.serializer(),
            json.encodeToString(AnnouncementState.serializer(), AnnouncementState(setOf("a"), installedAt = NOW)),
        )
        assertEquals(NOW, roundTrip.installedAt)
    }

    // seen

    @Test
    fun `a seen announcement is never shown again`() {
        assertEquals(
            AnnouncementGate.Decision.NOTHING,
            decide(listOf(item("a", android = "1.16")), AnnouncementState(setOf("a")), "1.16"),
        )
    }

    // decoding

    @Test
    fun `optional fields and unknown keys decode`() {
        val decoded = AnnouncementCatalog.decode(
            """
            {"id":"x","ships":{"ios":"1.0","watchos":"2.0"},"future":true,
             "cta":{"ios":"parley://a","android":"parley://b","web":"https://c","node":"x"},
             "media":[{"image":"https://assets.pathors.com/updates/parley/x/a.png","alt":{"en":"a"},"future":1}],
             "features":["record-a-meeting"],"published":"2026-12-01","type":"note","product":"parley",
             "copy":{"en":{"badge":"b","title":"t","body":"x","also":"a","button":"ok"}}}
            """.trimIndent(),
        )

        assertNull(decoded.ships.android)
        assertNull(decoded.audience)
        assertNull(decoded.hero)
        assertEquals("parley://b", decoded.cta?.android)
        assertEquals("https://c", decoded.cta?.web)
        assertEquals("a", decoded.media?.single()?.alt?.get("en"))
        assertEquals(listOf("record-a-meeting"), decoded.features)
        assertEquals("2026-12-01", decoded.published)
    }

    @Test
    fun `a broken file is skipped rather than taking the rest down`() {
        val good = """{"id":"b","ships":{},"copy":{}}"""
        val loaded = AnnouncementCatalog.load(
            mapOf("b.json" to good, "a.json" to "{ not json", "README.md" to "# hi", "c.json" to good),
        )

        assertEquals(listOf("b", "b"), loaded.map { it.id })
    }

    // copy

    @Test
    fun `copy follows the UI language`() {
        val zh = Announcement.Copy(badge = "中", title = "中", body = "中", also = "中", button = "好")
        val en = Announcement.Copy(badge = "en", title = "en", body = "en", also = "en", button = "OK")
        val announcement = Announcement(
            id = "a",
            ships = Announcement.Ships(android = "1.0"),
            copy = mapOf(Announcement.TRADITIONAL_CHINESE to zh, Announcement.ENGLISH to en),
        )

        assertEquals(zh, announcement.copyFor(Announcement.TRADITIONAL_CHINESE))
        assertEquals(zh, announcement.copyFor("zh-TW"))
        assertEquals(zh, announcement.copyFor("zh"))
        assertEquals(en, announcement.copyFor(Announcement.ENGLISH))
        assertEquals(en, announcement.copyFor("ja"))

        val englishOnly = announcement.copy(copy = mapOf(Announcement.ENGLISH to en))
        assertEquals("a missing Chinese falls back to English", en, englishOnly.copyFor("zh-TW"))
    }

    // version comparison

    @Test
    fun `versions compare numerically by component`() {
        fun v(s: String) = AppVersion.parse(s)!!

        assertTrue(v("1.9") < v("1.10"))
        assertEquals(v("1.22"), v("1.22.0"))
        assertEquals("trailing zeros never count", v("1.22" + ".0".repeat(2)), v("1.22"))
        assertEquals(v("1.22").hashCode(), v("1.22.0").hashCode())
        assertTrue(v("1.22") < v("1.22.1"))
        assertTrue(v("1.99") < v("2"))
        assertTrue(v("10.0") > v("9.9.9"))
        assertEquals(v("1.22-beta"), v("1.22"))
        assertNull(AppVersion.parse(""))
        assertNull(AppVersion.parse("beta"))
    }

    private companion object {
        const val NOW = 1_765_000_000_000L
        const val OLDER_FIX = "2026-09-fix"
        const val NEWER_FIX = "2026-10-fix"
        const val NEW = "2026-10-new"
        const val SAME_VERSION_LATER = "2026-10-b"
        const val SAME_VERSION_EARLIER = "2026-10-a"
        const val OLDER_FOR_ALL = "2026-09-all"
        const val NEWER_FOR_ALL = "2026-10-all"
        const val OLDER_KEYBOARD = "2026-09-kb"
        const val NEWER_KEYBOARD = "2026-10-kb"
        const val OLD = "2026-08-old"
        const val MID = "2026-09-mid"
        const val FUTURE = "2026-12-future"
    }
}
