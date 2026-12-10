package com.pathors.parley.kit

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import kotlinx.serialization.json.jsonObject
import org.junit.Test

/**
 * The repository's `announcements/` folder, as the app will read it — iOS
 * `AnnouncementCatalogTests`, over the same files.
 *
 * Read from the working tree rather than a copy, for the same reason
 * `SampleManifestTest` reads `public/sample`: the file under test is the one
 * that ships (`copyAnnouncementAssets` bundles this folder into the APK).
 */
class AnnouncementCatalogTest {

    /** Unit tests run with the module directory (`android/parleykit`) as the working directory. */
    private val folder = File("../../announcements")

    /** Every file the loaders read, walked recursively, keyed by its path relative to the folder. */
    private fun entryFiles(): Map<String, File> {
        assertTrue("not found from ${File("").absolutePath}: $folder", folder.isDirectory)
        return folder.walkTopDown()
            .filter { it.isFile }
            .associateBy { it.relativeTo(folder).invariantSeparatorsPath }
            .filterKeys(ReleaseNotesCatalog::isEntryPath)
            .toSortedMap()
    }

    private fun typed(type: ReleaseNotesCatalog.EntryType): List<File> =
        entryFiles().values.filter {
            ReleaseNotesCatalog.typeOf(ReleaseNotesCatalog.json.parseToJsonElement(it.readText()).jsonObject) == type
        }

    /** The notes, as before features existed. */
    private fun files(): List<File> = typed(ReleaseNotesCatalog.EntryType.NOTE)

    private fun featureFiles(): List<File> = typed(ReleaseNotesCatalog.EntryType.FEATURE)

    private fun allContents(): ReleaseNotesCatalog.Contents =
        ReleaseNotesCatalog.load(entryFiles().mapValues { it.value.readText() })

    @Test
    fun `the folder is there and not empty`() {
        assertFalse("no announcements found at ${folder.absolutePath}", files().isEmpty())
    }

    /**
     * Decoded one by one, so a broken file is named — [AnnouncementCatalog.load]
     * skips what it cannot read, which is right on a phone and wrong here.
     */
    @Test
    fun `every file decodes and carries both languages in full`() {
        val ids = mutableSetOf<String>()
        for (file in files()) {
            val name = file.name
            val item = try {
                AnnouncementCatalog.decode(file.readText())
            } catch (e: Exception) {
                fail("$name: does not decode: ${e.message}")
                return
            }

            assertFalse("$name: empty id", item.id.isEmpty())
            assertTrue("$name: duplicate id ${item.id}", ids.add(item.id))
            assertEquals("$name: the file should be named after its id", "${item.id}.json", name)

            listOfNotNull(item.ships.ios, item.ships.android, item.ships.desktop).forEach { version ->
                assertNotNull("$name: unreadable version $version", AppVersion.parse(version))
            }
            item.audience?.let { audience ->
                assertNotEquals(
                    "$name: audience ${audience.rawValue} is not one the apps know",
                    AnnouncementAudience.Unknown(audience.rawValue),
                    audience,
                )
            }

            for (locale in listOf(Announcement.TRADITIONAL_CHINESE, Announcement.ENGLISH)) {
                val copy = item.copy[locale]
                if (copy == null) {
                    fail("$name: no $locale copy")
                    return
                }
                copy.fields.forEach { field ->
                    assertFalse("$name: an empty $locale field", field.isBlank())
                }
            }
        }
        assertEquals(
            "the loader skipped a file the checks above accepted",
            files().size,
            AnnouncementCatalog.load(entryFiles().mapValues { it.value.readText() }).size,
        )
    }

    @Test
    fun `every file has a type this build knows`() {
        for ((path, file) in entryFiles()) {
            val element = ReleaseNotesCatalog.json.parseToJsonElement(file.readText()).jsonObject
            assertNotNull("$path: unknown type ${element["type"]}", ReleaseNotesCatalog.typeOf(element))
        }
    }

    @Test
    fun `config json is not an entry`() {
        assertTrue("config.json should be there", File(folder, ReleaseNotesCatalog.CONFIG_FILE).isFile)
        assertFalse(ReleaseNotesCatalog.CONFIG_FILE in entryFiles().keys)
        assertFalse(ReleaseNotesCatalog.isEntryPath("config.json"))
        assertFalse(ReleaseNotesCatalog.isEntryPath("features/_draft.json"))
        assertTrue(ReleaseNotesCatalog.isEntryPath("features/config.json"))
    }

    @Test
    fun `there are features, and every one carries both languages in full`() {
        assertFalse("no features found under ${folder.absolutePath}", featureFiles().isEmpty())
        for (file in featureFiles()) {
            val name = file.name
            val feature = try {
                ReleaseNotesCatalog.decodeFeature(file.readText())
            } catch (e: Exception) {
                fail("$name: does not decode: ${e.message}")
                return
            }
            assertEquals("$name: the file should be named after its id", "${feature.id}.json", name)
            val zh = feature.copy[Announcement.TRADITIONAL_CHINESE]
            val en = feature.copy[Announcement.ENGLISH]
            if (zh == null || en == null) {
                fail("$name: needs both zh-Hant and en copy")
                return
            }
            for ((locale, copy) in listOf("zh-Hant" to zh, "en" to en)) {
                assertFalse("$name [$locale]: empty title", copy.title.isBlank())
                assertFalse("$name [$locale]: empty body", copy.body.isBlank())
                assertTrue("$name [$locale]: 1–5 steps, got ${copy.steps.size}", copy.steps.size in 1..5)
                copy.steps.forEach { assertFalse("$name [$locale]: an empty step", it.isBlank()) }
            }
            assertEquals("$name: zh-Hant and en have different step counts", zh.steps.size, en.steps.size)
        }
        assertEquals(
            "the loader skipped a feature the checks above accepted",
            featureFiles().size,
            allContents().features.size,
        )
    }

    @Test
    fun `ids are unique across notes and features`() {
        val contents = allContents()
        val ids = contents.notes.map { it.id } + contents.features.map { it.id }
        assertEquals("duplicate ids: ${ids.groupBy { it }.filterValues { it.size > 1 }.keys}", ids.size, ids.toSet().size)
    }

    @Test
    fun `every feature a note links to exists`() {
        val contents = allContents()
        val features = contents.features.map { it.id }.toSet()
        for (note in contents.notes) {
            for (id in note.features.orEmpty()) {
                assertTrue("${note.id}: links to a feature \"$id\" that is not in the folder", id in features)
            }
        }
    }

    @Test
    fun `every getting-started step points at a feature`() {
        val features = allContents().features.map { it.id }.toSet()
        for (step in GettingStartedStep.entries) {
            assertTrue("$step: no feature \"${step.featureId}\"", step.featureId in features)
        }
    }

    /**
     * App Store Connect's What's New field rejects Bopomofo with a 409, and this
     * copy is kept in step with the release notes — so a 注音 character here is
     * a release-day failure waiting to happen.
     */
    @Test
    fun `no copy contains bopomofo`() {
        fun check(where: String, field: String) {
            val offending = bopomofoIn(field)
            assertTrue("$where: Bopomofo $offending in \"$field\"", offending.isEmpty())
        }
        for (file in files()) {
            val item = AnnouncementCatalog.decode(file.readText())
            for ((locale, copy) in item.copy) copy.fields.forEach { check("${file.name} [$locale]", it) }
        }
        for (file in featureFiles()) {
            val feature = ReleaseNotesCatalog.decodeFeature(file.readText())
            for ((locale, copy) in feature.copy) {
                (listOfNotNull(copy.title, copy.body, copy.area, copy.badge, copy.also, copy.button) + copy.steps)
                    .forEach { check("${file.name} [$locale]", it) }
            }
        }
    }

    /** The check above is only worth something if it can fail. */
    @Test
    fun `the bopomofo ranges catch zhuyin`() {
        assertEquals(4, bopomofoIn("ㄅㄆㄇ ㆠ").length)
    }

    private fun bopomofoIn(text: String): String {
        val ranges = listOf(0x3100..0x312F, 0x31A0..0x31BF)
        return text.codePoints().toArray()
            .filter { point -> ranges.any { point in it } }
            .joinToString("") { String(Character.toChars(it)) }
    }
}
